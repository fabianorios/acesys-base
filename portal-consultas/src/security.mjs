import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const fullAccess = (user) => ['completo', 'administrador'].includes(user?.perfil);
export const financialAccess = (user) => fullAccess(user) && !user?.cadastro_restrito;
export const PROFILES = ['administrador', 'completo', 'cadastral'];

function parseKey(value) {
  if (Buffer.isBuffer(value) && value.length === 32) return value;
  if (typeof value !== 'string') throw new Error('PORTAL_ENCRYPTION_KEY deve conter 32 bytes em hexadecimal ou base64.');
  let key;
  if (/^[a-fA-F0-9]{64}$/.test(value)) key = Buffer.from(value, 'hex');
  else if (/^[A-Za-z0-9+/]{43}=?$/.test(value)) key = Buffer.from(value, 'base64');
  if (!key || key.length !== 32) throw new Error('PORTAL_ENCRYPTION_KEY deve conter 32 bytes em hexadecimal ou base64.');
  return key;
}

const keyId = (key) => createHash('sha256').update(key).digest('hex').slice(0, 16);

export function createVault(keyValue, previous = []) {
  const key = keyValue ? parseKey(keyValue) : null;
  const keys = new Map();
  if (key) keys.set(keyId(key), key);
  for (const p of previous.filter(Boolean)) {
    const k = parseKey(p);
    keys.set(keyId(k), k);
  }

  function encryptBuffer(data, context = 'dados') {
    if (!key) throw new Error('Configure PORTAL_ENCRYPTION_KEY para criptografar os dados.');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(context));
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    return { id: keyId(key), iv, tag: cipher.getAuthTag(), encrypted };
  }

  function decryptBuffer(parts, context = 'dados') {
    const k = keys.get(parts.id);
    if (!k) throw new Error('Chave de criptografia ausente ou incorreta.');
    const decipher = createDecipheriv('aes-256-gcm', k, parts.iv);
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(parts.tag);
    return Buffer.concat([decipher.update(parts.encrypted), decipher.final()]);
  }

  const isEncrypted = (v) => typeof v === 'string' && v.startsWith('enc:v1:');

  function encrypt(value, context) {
    const p = encryptBuffer(Buffer.from(String(value), 'utf8'), context);
    return ['enc:v1', p.id, p.iv.toString('base64'), p.tag.toString('base64'), p.encrypted.toString('base64')].join(':');
  }

  function decrypt(value, context) {
    if (!isEncrypted(value)) return value;
    const parts = value.split(':');
    if (parts.length !== 6) throw new Error('Dado criptografado inválido.');
    return decryptBuffer({
      id: parts[2], iv: Buffer.from(parts[3], 'base64'),
      tag: Buffer.from(parts[4], 'base64'), encrypted: Buffer.from(parts[5], 'base64'),
    }, context).toString('utf8');
  }

  return {
    enabled: Boolean(key),
    id: key ? keyId(key) : null,
    isEncrypted, encrypt, decrypt, encryptBuffer, decryptBuffer,
    pack(value, context) {
      const s = JSON.stringify(value);
      return key ? encrypt(s, context) : s;
    },
    unpack(value, context) {
      return JSON.parse(decrypt(value, context));
    },
    fingerprint(value) {
      if (!key) return createHash('sha256').update(value).digest('hex');
      return createHmac('sha256', key).update(value).digest('hex');
    },
  };
}

export function vaultFromEnv(env = process.env, key = env.PORTAL_ENCRYPTION_KEY) {
  return createVault(key || null, String(env.PORTAL_ENCRYPTION_KEYS_PREVIOUS ?? '').split(',').map((s) => s.trim()).filter(Boolean));
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(s) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const c of s.replace(/=+$/, '').toUpperCase()) {
    const n = alphabet.indexOf(c);
    if (n < 0) throw new Error('Segredo TOTP inválido.');
    value = (value << 5) | n;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totp(secret, time = Date.now(), step = Math.floor(time / 30000)) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = h[h.length - 1] & 15;
  const code = (h.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, '0');
}

export function matchTotp(secret, code, time = Date.now(), lastStep = -1) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
  const current = Math.floor(time / 30000);
  for (const step of [current, current - 1, current + 1]) {
    if (step <= lastStep) continue;
    const expected = totp(secret, time, step);
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(code))) return step;
  }
  return null;
}

export function isProduction(env = process.env) {
  return env.PORTAL_ENV === 'production' || env.NODE_ENV === 'production';
}
