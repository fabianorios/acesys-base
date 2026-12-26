import { createHash, createHmac, timingSafeEqual, randomBytes, scryptSync } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, codigo, mensagem) {
    super(mensagem);
    this.status = status;
    this.codigo = codigo;
  }
}

export function fail(status, codigo, mensagem) {
  throw new HttpError(status, codigo, mensagem);
}

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
export const now = () => new Date().toISOString();

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const actual = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

export function sign(secret, timestamp, body) {
  return createHmac('sha256', secret).update(timestamp).update('.').update(body).digest('hex');
}

export function verifySignature(secret, timestamp, body, signature) {
  if (!secret || typeof timestamp !== 'string' || typeof signature !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp)) return false;
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time) || Math.abs(Date.now() - time) > 5 * 60 * 1000) return false;
  const received = signature.replace(/^sha256=/, '');
  if (!/^[a-f0-9]{64}$/i.test(received)) return false;
  return timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(sign(secret, timestamp, body), 'hex'));
}

export function normalizeDocument(value) {
  return String(value ?? '').trim().toUpperCase().replace(/[.\/\-\s]/g, '');
}

function cnpjDigits(base) {
  const calc = (s) => {
    let sum = 0;
    let weight = 2;
    for (let i = s.length - 1; i >= 0; i--) {
      sum += (s.charCodeAt(i) - 48) * weight;
      weight = weight === 9 ? 2 : weight + 1;
    }
    const r = sum % 11;
    return r < 2 ? '0' : String(11 - r);
  };
  const first = calc(base);
  return first + calc(base + first);
}

export function documentType(value) {
  const d = normalizeDocument(value);
  if (/^\d{11}$/.test(d)) {
    if (/^(\d)\1+$/.test(d)) return null;
    for (let n = 9; n <= 10; n++) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += Number(d[i]) * (n + 1 - i);
      const digit = ((sum * 10) % 11) % 10;
      if (digit !== Number(d[n])) return null;
    }
    return 'cpf';
  }
  if (/^[A-Z0-9]{12}\d{2}$/.test(d)) {
    if (/^(.)\1+$/.test(d)) return null;
    return cnpjDigits(d.slice(0, 12)) === d.slice(12) ? 'cnpj' : null;
  }
  return null;
}

export function makeCnpj(base) {
  return base + cnpjDigits(base);
}

export function makeCpf(base) {
  let s = base;
  for (let n = 9; n <= 10; n++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += Number(s[i]) * (n + 1 - i);
    s += String(((sum * 10) % 11) % 10);
  }
  return s;
}

export function formatDocument(value) {
  const d = normalizeDocument(value);
  if (d.length === 11) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
  if (d.length === 14) return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
  return d;
}

export function displayDocument(value) {
  const d = normalizeDocument(value);
  if (d.length === 11) return `***.${d.slice(3, 6)}.${d.slice(6, 9)}-**`;
  return formatDocument(d);
}

export function monthStart(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year').value;
  const month = parts.find((p) => p.type === 'month').value;
  return new Date(`${year}-${month}-01T00:00:00-03:00`).toISOString();
}

export const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const isMoney = (v) => Number.isSafeInteger(v) && v >= 0 && v <= 1_000_000_000;
