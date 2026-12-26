import { readFileSync } from 'node:fs';
import { sign } from '../src/util.mjs';

const file = process.argv[2];
const secret = process.env.PORTAL_ERP_SECRET;
if (!file || !secret) {
  console.error('Uso: PORTAL_ERP_SECRET=... node scripts/enviar-evento-erp.mjs evento.json');
  process.exit(1);
}
const body = readFileSync(file);
const timestamp = new Date().toISOString();
const base = process.env.PORTAL_URL ?? `http://127.0.0.1:${process.env.PORTAL_PORT ?? 3200}`;
const response = await fetch(`${base}/api/v1/interno/erp/eventos`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Integracao-Timestamp': timestamp,
    'X-Integracao-Assinatura': sign(secret, timestamp, body),
  },
  body,
});
console.log(response.status, await response.text());
if (!response.ok) process.exitCode = 1;
