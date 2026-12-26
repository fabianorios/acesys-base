import { parentPort, workerData } from 'node:worker_threads';
import pg from 'pg';

const flag = new Int32Array(workerData.flag);
const types = {
  getTypeParser(oid, format) {
    if (oid === 20 || oid === 1700) return (v) => v === null ? null : Number(v);
    return pg.types.getTypeParser(oid, format);
  },
};
const client = new pg.Client({ connectionString: workerData.url, types });
let failure = null;
client.on('error', (err) => { failure = err; });

const ready = client.connect().then(async () => {
  // A single portal process owns the database, matching the SQLite deployment model.
  if (workerData.lock) {
    const r = await client.query('SELECT pg_try_advisory_lock(73190421) AS locked');
    if (!r.rows[0].locked) throw new Error('Outro processo do portal já está usando este banco PostgreSQL.');
  }
});

function reply(message) {
  workerData.responses.postMessage(message);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
}

parentPort.on('message', async (m) => {
  try {
    await ready;
    if (failure) throw failure;
    if (m.op === 'close') {
      await client.end();
      reply({ ok: true });
      parentPort.close();
      return;
    }
    const result = await client.query(m.sql, m.params ?? []);
    const last = Array.isArray(result) ? result.at(-1) : result;
    reply({ ok: true, rows: last?.rows ?? [], changes: last?.rowCount ?? 0 });
  } catch (err) {
    reply({ ok: false, error: { message: err.message, code: err.code, name: err.name } });
  }
});
