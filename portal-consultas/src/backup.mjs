import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync, openSync, closeSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './app.mjs';
import { vaultFromEnv } from './security.mjs';

const magic = Buffer.from('ACESYS-PORTAL-BACKUP-1\n');

export function isPostgres(value) {
  return /^postgres(?:ql)?:\/\//.test(String(value ?? ''));
}

export async function connect(target, { create = false, initialize = false } = {}) {
  if (isPostgres(target)) {
    const { PostgresDatabase, initializePostgres } = await import('./postgres.mjs');
    const db = new PostgresDatabase(target, { lock: false });
    try {
      if (initialize) initializePostgres(db, openDatabase);
      return db;
    } catch (err) {
      db.close();
      throw err;
    }
  }
  const path = resolve(target);
  if (!create && !existsSync(path)) throw new Error(`Banco não encontrado: ${path}`);
  if (create) return openDatabase(path);
  return new DatabaseSync(path);
}

function tableNames(db) {
  if (db.postgres) {
    return db.prepare("SELECT table_name AS name FROM information_schema.tables WHERE table_schema=current_schema() AND table_type='BASE TABLE'").all().map((r) => r.name);
  }
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
}

function columns(db, table) {
  return db.postgres
      ? db.prepare("SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=? ORDER BY ordinal_position").all(table).map((r) => r.name)
      : db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
}

export function copyDatabase(source, destination) {
  const reference = openDatabase(':memory:');
  let order;
  try {
    // Determine dependency order from the canonical schema.
    const schema = reference.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    order = [];
    const seen = new Set();
    const visit = (name) => {
      if (seen.has(name)) return;
      seen.add(name);
      const t = schema.find((x) => x.name === name);
      for (const m of t.sql.matchAll(/REFERENCES\s+(\w+)/gi)) visit(m[1]);
      order.push(name);
    };
    schema.forEach((t) => visit(t.name));
  } finally {
    reference.close();
  }

  const sourceTables = new Set(tableNames(source));
  const destTables = new Set(tableNames(destination));
  destination.exec('BEGIN IMMEDIATE');
  try {
    for (const t of order) {
      if (!destTables.has(t)) throw new Error(`Tabela ausente no destino: ${t}.`);
      const count = destination.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
      if (Number(count) > 0) throw new Error('O banco de destino não está vazio. Use um banco novo.');
    }
    const counts = {};
    for (const t of order) {
      counts[t] = 0;
      if (!sourceTables.has(t)) continue;
      const destColumns = columns(destination, t);
      const cols = columns(source, t).filter((c) => destColumns.includes(c));
      const rows = source.prepare(`SELECT ${cols.join(',')} FROM ${t}`).all();
      const stmt = destination.prepare(`INSERT INTO ${t}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`);
      for (const row of rows) {
        stmt.run(...cols.map((c) => row[c]));
        counts[t]++;
      }
    }
    if (destination.postgres) {
      destination.exec(`SELECT setval(pg_get_serial_sequence('lancamentos','id'), COALESCE(MAX(id),1), MAX(id) IS NOT NULL) FROM lancamentos`);
    }
    destination.exec('COMMIT');
    return counts;
  } catch (err) {
    destination.exec('ROLLBACK');
    throw err;
  }
}

function requireVault(env) {
  const vault = vaultFromEnv(env);
  if (!vault.enabled) throw new Error('Defina PORTAL_ENCRYPTION_KEY para criar ou restaurar backups criptografados.');
  return vault;
}

export async function backup(source, file, env = process.env) {
  const vault = requireVault(env);
  const dir = mkdtempSync(join(tmpdir(), 'portal-backup-'));
  let db;
  try {
    const snapshot = join(dir, 'snapshot.sqlite');
    db = await connect(source);
    if (db.postgres) {
      // Copy from a consistent PostgreSQL snapshot.
      const dest = openDatabase(snapshot);
      try {
        db.exec('BEGIN ISOLATION LEVEL REPEATABLE READ');
        try {
          copyDatabase(db, dest);
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      } finally { dest.close(); }
    } else {
      db.prepare('VACUUM INTO ?').run(snapshot);
    }
    const p = vault.encryptBuffer(readFileSync(snapshot), 'backup');
    const header = Buffer.from(JSON.stringify({
      id: p.id, iv: p.iv.toString('base64'), tag: p.tag.toString('base64'),
    }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    writeFileSync(resolve(file), Buffer.concat([magic, length, header, p.encrypted]), { mode: 0o600, flag: 'wx' });
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function restore(file, target, env = process.env) {
  const vault = requireVault(env);
  const data = readFileSync(resolve(file));
  if (!data.subarray(0, magic.length).equals(magic)) throw new Error('Arquivo de backup inválido.');
  const offset = magic.length;
  const length = data.readUInt32BE(offset);
  const header = JSON.parse(data.subarray(offset + 4, offset + 4 + length).toString('utf8'));
  const plain = vault.decryptBuffer({
    id: header.id, iv: Buffer.from(header.iv, 'base64'), tag: Buffer.from(header.tag, 'base64'),
    encrypted: data.subarray(offset + 4 + length),
  }, 'backup');

  const dir = mkdtempSync(join(tmpdir(), 'portal-restore-'));
  try {
    const snapshot = join(dir, 'snapshot.sqlite');
    writeFileSync(snapshot, plain, { mode: 0o600 });
    const check = new DatabaseSync(snapshot);
    try {
      const integrity = check.prepare('PRAGMA integrity_check').get();
      if (Object.values(integrity)[0] !== 'ok') throw new Error('Backup com falha de integridade.');
      // Sessions are invalidated on restore.
      check.exec('DELETE FROM sessoes');
      if (check.prepare("SELECT name FROM sqlite_master WHERE name='sessoes_mfa'").get()) check.exec('DELETE FROM sessoes_mfa');
    } finally { check.close(); }

    if (isPostgres(target)) {
      return await migrate(snapshot, target);
    }
    const path = resolve(target);
    if (existsSync(path)) throw new Error('O arquivo de destino já existe. Restaure em um caminho novo.');
    const fd = openSync(path, 'wx', 0o600);
    closeSync(fd);
    writeFileSync(path, readFileSync(snapshot));
    chmodSync(path, 0o600);
    return { restaurado: path };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function migrate(source, target) {
  let src;
  let dest;
  try {
    src = await connect(source);
    dest = await connect(target, { create: !isPostgres(target), initialize: true });
    src.exec(src.postgres ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
    try {
      const result = copyDatabase(src, dest);
      src.exec('COMMIT');
      return result;
    } catch (err) {
      src.exec('ROLLBACK');
      throw err;
    }
  } finally {
    src?.close();
    dest?.close();
  }
}
