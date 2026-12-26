import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { createRequire } from 'node:module';

export function translateSql(sql) {
  let out = '';
  let n = 0;
  let quoted = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'") {
      out += c;
      if (quoted && sql[i + 1] === "'") { out += "'"; i++; }
      else quoted = !quoted;
    } else if (c === '?' && !quoted) out += `$${++n}`;
    else out += c;
  }
  if (/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i.test(out)) {
    out = out.replace(/INSERT\s+OR\s+IGNORE\s+INTO/i, 'INSERT INTO') + ' ON CONFLICT DO NOTHING';
  }
  return out;
}

export function postgresSchema(sqlite) {
  const rows = sqlite.prepare("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid").all();
  // Create referenced tables first.
  const tables = rows.filter((r) => r.type === 'table');
  const ordered = [];
  const seen = new Set();
  function visit(t) {
    if (seen.has(t.name)) return;
    seen.add(t.name);
    for (const m of t.sql.matchAll(/REFERENCES\s+(\w+)/gi)) {
      const dep = tables.find((x) => x.name === m[1]);
      if (dep) visit(dep);
    }
    ordered.push(t);
  }
  tables.forEach(visit);
  const result = ordered.map((t) => t.sql
    .replace(/^CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS)/i, 'CREATE TABLE IF NOT EXISTS ')
    .replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, 'BIGSERIAL PRIMARY KEY')
    .replace(/\bINTEGER\b/gi, 'BIGINT')
    .replace(/\bREAL\b/gi, 'DOUBLE PRECISION'));
  result.push('ALTER TABLE consultas ADD COLUMN IF NOT EXISTS rowid BIGSERIAL');
  result.push(...rows.filter((r) => r.type === 'index').map((r) =>
    r.sql.replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS)/i, 'CREATE $1INDEX IF NOT EXISTS ')));
  return { sql: result, tables: ordered.map((t) => t.name) };
}

export class PostgresDatabase {
  constructor(url, { lock = true } = {}) {
    try {
      createRequire(import.meta.url).resolve('pg');
    } catch {
      throw new Error('Instale a dependência pg para usar PostgreSQL.');
    }
    this.postgres = true;
    this.flag = new Int32Array(new SharedArrayBuffer(4));
    const channel = new MessageChannel();
    this.responses = channel.port1;
    this.responses.unref();
    this.worker = new Worker(new URL('./postgres-worker.mjs', import.meta.url), {
      workerData: { url, flag: this.flag.buffer, lock, responses: channel.port2 },
      transferList: [channel.port2],
    });
    this.worker.unref();
    this.closed = false;
    this.depth = 0;
  }

  call(message) {
    if (this.closed) throw new Error('Banco PostgreSQL fechado.');
    Atomics.store(this.flag, 0, 0);
    this.worker.postMessage(message);
    const waited = Atomics.wait(this.flag, 0, 0, 30000);
    if (waited === 'timed-out') {
      this.closed = true;
      void this.worker.terminate();
      throw new Error('Tempo esgotado na comunicação com o PostgreSQL.');
    }
    const received = receiveMessageOnPortFrom(this.responses);
    if (!received.ok) {
      const err = new Error(received.error.message);
      err.code = received.error.code;
      throw err;
    }
    return received;
  }

  prepare(sql) {
    const translated = translateSql(sql);
    return {
      get: (...params) => this.call({ op: 'query', sql: translated, params }).rows[0],
      all: (...params) => this.call({ op: 'query', sql: translated, params }).rows,
      run: (...params) => ({ changes: this.call({ op: 'query', sql: translated, params }).changes }),
    };
  }

  exec(sql) {
    const s = sql.trim();
    if (/^PRAGMA\b/i.test(s)) return;
    if (/^BEGIN IMMEDIATE$/i.test(s)) {
      this.call({ op: 'query', sql: 'BEGIN; SELECT pg_advisory_xact_lock(73190422);' });
      return;
    }
    this.call({ op: 'query', sql: s });
  }

  close() {
    if (this.closed) return;
    try { this.call({ op: 'close' }); }
    finally {
      this.closed = true;
      void this.worker.terminate();
    }
  }
}

function receiveMessageOnPortFrom(worker) {
  const m = receiveMessageOnPort(worker);
  if (!m) throw new Error('Resposta ausente do PostgreSQL.');
  return m.message;
}

export function initializePostgres(db, openDatabase) {
  const sqlite = openDatabase(':memory:');
  try {
    const schema = postgresSchema(sqlite);
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const sql of schema.sql) db.exec(sql);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return schema;
  } finally {
    sqlite.close();
  }
}
