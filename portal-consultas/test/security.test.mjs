import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, demoConfig, openDatabase } from '../src/app.mjs';
import { demoCompanies, DEMO_PASSWORD } from '../src/demo.mjs';
import { createAcesys, encodeId } from '../src/acesys.mjs';
import { createVault, totp } from '../src/security.mjs';
import { backup, restore, migrate } from '../src/backup.mjs';
import { productionCheck } from '../src/production.mjs';
import { sign } from '../src/util.mjs';

const secret = 'segredo-exclusivo-para-testes-automatizados-123';
const password = 'SenhaDeTeste123';

async function start(options) {
  const app = createApp({ legacyIntegration: true,  delayMs: 0, erpSecret: secret, background: false, ...options });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  function client() {
    let cookie = '';
    return async function (path, body, headers = {}) {
      const res = await fetch(base + '/api/v1' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json', 'x-portal-request': '1' }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
      return { status: res.status, data: await res.json() };
    };
  }
  async function login(email, senha = password) {
    const c = client();
    const r = await c('/auth/login', { email: email.includes('@') ? email : `${email}@demo.local`, senha });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return c;
  }
  async function erp(company, event) {
    const raw = JSON.stringify({ evento_id: randomUUID(), erp_cliente_id: company.erp_cliente_id, ...event });
    const ts = new Date().toISOString();
    const res = await fetch(base + '/api/v1/interno/erp/eventos', {
      method: 'POST', headers: { 'x-integracao-timestamp': ts, 'x-integracao-assinatura': sign(secret, ts, raw) }, body: raw,
    });
    return { status: res.status, data: await res.json() };
  }
  return { app, client, login, erp };
}

async function consult(f, c, id, produtos = ['receita_cnpj']) {
  const q = await c('/orcamentos', { cadastro_id: id, produtos, modo: 'atualizar', finalidade: 'analise_credito' });
  if (q.status !== 201) return q;
  const r = await c('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': randomUUID() });
  if (r.status !== 202) return r;
  await f.app.idle();
  return c(`/consultas/${r.data.consulta_id}`);
}

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'portal-security-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('convites, limites por usuário, cadastro restrito e isolamento entre empresas', async (t) => {
  const f = await start({ demo: true });
  t.after(() => f.app.close());
  const admin = await f.login('admin', DEMO_PASSWORD);
  const full = await f.login('alfa', DEMO_PASSWORD);
  const beta = await f.login('beta', DEMO_PASSWORD);
  assert.equal((await full('/usuarios')).status, 403);
  assert.equal((await full('/auditoria')).status, 403);
  const companies = demoCompanies();
  const first = encodeId(companies[0].fonte.registros[0]);
  const second = encodeId(companies[0].fonte.registros[2]);
  const foreign = encodeId(companies[1].fonte.registros[1]);
  assert.equal((await admin('/usuarios/convites', { email: 'x@example.com', nome: 'X', cadastro_restrito: foreign })).status, 404);

  const inv = await admin('/usuarios/convites', {
    email: 'restrito@example.com', nome: 'Restrito', perfil: 'completo',
    limite_diario_centavos: 60, cadastro_restrito: first,
  });
  assert.equal(inv.status, 200, JSON.stringify(inv.data));
  const stored = JSON.stringify(f.app.db.prepare('SELECT * FROM convites').all());
  assert.equal(stored.includes(inv.data.token), false);
  assert.equal(stored.includes('restrito@example.com'), false);

  const anonymous = f.client();
  assert.equal((await anonymous('/auth/convite', { token: inv.data.token, senha: password })).status, 200);
  assert.equal((await anonymous('/auth/convite', { token: inv.data.token, senha: password })).status, 400);
  const u = await f.login('restrito@example.com');
  const found = await u('/cadastros/busca', { tipo: 'numero_cadastro', valor: '1532' });
  assert.deepEqual(found.data.resultados.map((r) => r.cadastro_id), [first]);
  assert.equal((await u('/cadastros/busca', { tipo: 'numero_cadastro', valor: '1533' })).data.resultados.length, 0);
  assert.equal((await consult(f, u, second)).status, 404);
  const result = await consult(f, u, first, ['serasa']);
  assert.equal(result.status, 402);
  assert.equal(result.data.erro.codigo, 'LIMITE_USUARIO');
  const ok = await consult(f, u, first);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await consult(f, u, first)).status, 402);
  assert.equal((await u('/faturamento')).status, 403);
  assert.equal((await u('/carteira/recargas', { valor_centavos: 1000 })).status, 403);
  const q = await u('/orcamentos', { cadastro_id: first, produtos: ['receita_cnpj'], finalidade: 'analise_credito' });
  assert.equal(Object.hasOwn(q.data, 'saldo_disponivel_centavos'), false);

  const other = await consult(f, admin, second, ['receita_cpf']);
  assert.equal((await u(`/consultas/${other.data.id}`)).status, 404);
  assert.deepEqual((await u('/consultas')).data.consultas.map((c) => c.id), [ok.data.id]);

  const users = (await admin('/usuarios')).data.usuarios;
  const target = users.find((x) => x.email === 'restrito@example.com');
  const adminUser = users.find((x) => x.perfil === 'administrador');
  const betaAdminId = f.app.createUser({ email: 'beta-admin@example.com', nome: 'Beta Admin', senha: password, empresa_id: 'beta', perfil: 'administrador' });
  assert.ok(betaAdminId);
  assert.equal((await admin(`/usuarios/${betaAdminId}`, { ativo: false })).status, 404);
  assert.equal((await beta('/usuarios')).status, 403);
  assert.equal((await admin(`/usuarios/${adminUser.id}`, { ativo: false })).data.erro.codigo, 'ULTIMO_ADMINISTRADOR');
  assert.equal((await admin(`/usuarios/${target.id}`, { ativo: false })).status, 200);
  assert.equal((await u('/me')).status, 401);

  const revoked = await admin('/usuarios/convites', { email: 'revogado@example.com', nome: 'Revogado' });
  assert.equal((await admin(`/usuarios/convites/${revoked.data.id}/revogar`, {})).status, 200);
  assert.equal((await anonymous('/auth/convite', { token: revoked.data.token, senha: password })).status, 400);
  const audit = (await admin('/auditoria')).data.auditoria;
  assert.ok(audit.some((a) => a.acao === 'usuario.convite_aceito'));
});

test('produção exige MFA, impede repetição e aceita código de recuperação uma vez', async (t) => {
  let time = Date.now();
  const companies = demoCompanies().map((c) => ({ ...c, fonte: { ...c.fonte, tipo: 'firebird' } }));
  const demo = demoCompanies();
  const acesys = createAcesys();
  const mock = {
    search: (_c, body, user) => acesys.search(demo.find((c) => c.id === _c.id), body, user),
    get: (_c, id, user) => acesys.get(demo.find((c) => c.id === _c.id), id, user),
  };
  const env = { PORTAL_ENV: 'production', PORTAL_ENCRYPTION_KEY: randomBytes(32).toString('hex') };
  assert.throws(() => createApp({ legacyIntegration: true,  demo: false, companies, env: { PORTAL_ENV: 'production' } }), /PORTAL_ENCRYPTION_KEY/);
  const f = await start({ demo: false, companies, acesys: mock, env, clock: () => time });
  t.after(() => f.app.close());
  for (const [email, perfil] of [['admin', 'administrador'], ['credito', 'completo'], ['cadastro', 'cadastral']]) {
    f.app.createUser({ email: `${email}@example.com`, nome: email, senha: password, empresa_id: 'alfa', perfil });
  }
  const config = demoConfig(companies[0]);
  assert.equal((await f.erp(companies[0], config)).status, 200);

  const cadastral = await f.login('cadastro@example.com');
  assert.equal((await cadastral('/me')).status, 200);
  const credit = await f.login('credito@example.com');
  assert.equal((await credit('/me')).data.erro.codigo, 'MFA_NECESSARIO');

  const admin = await f.login('admin@example.com');
  assert.equal((await admin('/faturamento')).status, 403);
  assert.equal((await admin('/auth/mfa/iniciar', { senha: 'errada' })).status, 403);
  const enrollment = await admin('/auth/mfa/iniciar', { senha: password });
  assert.equal(enrollment.status, 200);
  const key = enrollment.data.segredo;
  const stored = f.app.db.prepare('SELECT segredo FROM mfa').get().segredo;
  assert.match(stored, /^enc:v1:/);
  assert.equal(stored.includes(key), false);
  const code = totp(key, time);
  const confirmed = await admin('/auth/mfa/confirmar', { codigo: code });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.codigos_recuperacao.length, 10);
  assert.equal((await admin('/me')).status, 200);

  const id = encodeId(demo[0].fonte.registros[0]);
  const unavailable = await admin('/orcamentos', { cadastro_id: id, produtos: ['receita_cnpj'], finalidade: 'analise_credito' });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.data.erro.codigo, 'FORNECEDOR_INDISPONIVEL');

  const again = await f.login('admin@example.com');
  assert.equal((await again('/auth/mfa/verificar', { codigo: code })).status, 403);
  time += 30000;
  assert.equal((await again('/auth/mfa/verificar', { codigo: totp(key, time) })).status, 200);
  assert.equal((await again('/me')).status, 200);

  const recovery = confirmed.data.codigos_recuperacao[0];
  const third = await f.login('admin@example.com');
  assert.equal((await third('/auth/mfa/verificar', { codigo: recovery })).status, 200);
  const fourth = await f.login('admin@example.com');
  assert.equal((await fourth('/auth/mfa/verificar', { codigo: recovery })).status, 403);
  time += 30000;
  assert.equal((await third('/auth/mfa/desativar', { senha: password, codigo: totp(key, time) })).data.erro.codigo, 'MFA_OBRIGATORIO');
});

test('TOTP corresponde ao vetor da RFC 6238 e criptografia detecta adulteração', () => {
  // RFC 6238 SHA-1 secret: ASCII "12345678901234567890".
  assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000), '287082');
  const a = createVault(randomBytes(32));
  const encrypted = a.encrypt('dado pessoal', 'consultas');
  assert.equal(a.decrypt(encrypted, 'consultas'), 'dado pessoal');
  assert.throws(() => a.decrypt(encrypted, 'cache'));
  const parts = encrypted.split(':');
  const tag = Buffer.from(parts[4], 'base64');
  tag[0] ^= 1;
  parts[4] = tag.toString('base64');
  assert.throws(() => a.decrypt(parts.join(':'), 'consultas'));
});

test('migração de dados antigos, rotação de chave, retenção, backup e restauração', async (t) => {
  const dir = temp(t);
  const dbPath = join(dir, 'portal.sqlite');
  const oldKey = randomBytes(32).toString('hex');
  const newKey = randomBytes(32).toString('hex');
  let time = Date.now();

  // Create legacy plaintext data, as stored by the previous version.
  let f = await start({ demo: true, dbPath, clock: () => time });
  let c = await f.login('alfa', DEMO_PASSWORD);
  const id = encodeId(demoCompanies()[0].fonte.registros[0]);
  const result = await consult(f, c, id);
  assert.equal(result.status, 200);
  await f.app.close();

  const demoKey = readFileSync(`${dbPath}.demo-key`, 'utf8').trim();
  const demoVault = createVault(demoKey);
  let db = openDatabase(dbPath);
  for (const table of ['consultas', 'orcamentos', 'cache']) {
    for (const row of db.prepare(`SELECT rowid AS r,dados FROM ${table}`).all()) {
      db.prepare(`UPDATE ${table} SET dados=? WHERE rowid=?`).run(demoVault.decrypt(row.dados, table), row.r);
    }
  }
  db.prepare("DELETE FROM meta WHERE chave='criptografia'").run();
  db.close();

  f = await start({ demo: true, dbPath, clock: () => time, env: { PORTAL_ENCRYPTION_KEY: oldKey } });
  f.app.setSecret('PORTAL_GETBYTE_API_KEY', 'segredo-do-fornecedor');
  for (const table of ['consultas', 'orcamentos', 'cache', 'segredos']) {
    const rows = f.app.db.prepare(`SELECT dados FROM ${table}`).all();
    assert.ok(rows.length > 0);
    for (const row of rows) assert.match(row.dados, /^enc:v1:/);
  }
  await f.app.close();
  assert.throws(() => createApp({ legacyIntegration: true,  demo: true, dbPath, env: { PORTAL_ENCRYPTION_KEY: newKey } }));

  const env = { PORTAL_ENCRYPTION_KEY: newKey, PORTAL_ENCRYPTION_KEYS_PREVIOUS: oldKey };
  f = await start({ demo: true, dbPath, clock: () => time, env });
  const newVault = createVault(newKey);
  assert.equal(newVault.decrypt(f.app.db.prepare('SELECT dados FROM segredos').get().dados, 'segredos:PORTAL_GETBYTE_API_KEY'), 'segredo-do-fornecedor');
  assert.deepEqual((await f.client()('/health')).data, { status: 'ok' });

  time += 91 * 24 * 3600_000;
  assert.equal(f.app.retention().consultas_excluidas, 1);
  const retained = newVault.unpack(f.app.db.prepare('SELECT dados FROM consultas').get().dados, 'consultas');
  assert.equal(retained.dados_excluidos, true);
  assert.equal(retained.cobranca.cobrado_centavos, 50);
  assert.equal(JSON.stringify(retained).includes('MERCADO HORIZONTE'), false);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM cache').get().n, 0);
  assert.ok(f.app.db.prepare('SELECT COUNT(*) AS n FROM auditoria').get().n > 0);
  time += 280 * 24 * 3600_000;
  f.app.retention();
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM auditoria').get().n, 0);

  const file = join(dir, 'backup.enc');
  const backupEnv = { PORTAL_ENCRYPTION_KEY: newKey };
  await backup(dbPath, file, backupEnv);
  assert.equal(readFileSync(file).includes(Buffer.from('alfa@demo.local')), false);
  await f.app.close();

  const restored = join(dir, 'restored.sqlite');
  await restore(file, restored, backupEnv);
  await assert.rejects(restore(file, restored, backupEnv), /já existe/);
  await assert.rejects(restore(file, join(dir, 'wrong.sqlite'), { PORTAL_ENCRYPTION_KEY: oldKey }));
  f = await start({ demo: true, dbPath: restored, clock: () => time, env: backupEnv });
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM sessoes').get().n, 0);
  c = await f.login('alfa', DEMO_PASSWORD);
  assert.equal((await c('/carteira')).data.saldo_pre_pago_centavos, 19950);
  await f.app.close();

  const corrupted = Buffer.from(readFileSync(file));
  corrupted[corrupted.length - 1] ^= 1;
  writeFileSync(join(dir, 'corrupted.enc'), corrupted);
  await assert.rejects(restore(join(dir, 'corrupted.enc'), join(dir, 'bad.sqlite'), backupEnv));
});

test('verificação de produção', () => {
  assert.equal(productionCheck({}, []).ok, false);
  const env = {
    PORTAL_ENV: 'production', PORTAL_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    PORTAL_SECURE_COOKIES: 'true', PORTAL_ERP_SECRET: secret,
  };
  const companies = demoCompanies();
  assert.equal(productionCheck(env, companies).ok, true);
  assert.equal(productionCheck(env, companies, { demo: true }).ok, false);
  assert.equal(productionCheck({ ...env, PORTAL_PROVIDER_MODE: 'simulado' }, companies).ok, false);
  assert.equal(productionCheck({ ...env, PORTAL_ERP_URL: 'http://erp.example.com' }, companies).ok, false);
});

const pgUrl = process.env.PORTAL_TEST_POSTGRES_URL;
test('PostgreSQL executa o portal e migra dados nos dois sentidos', { skip: !pgUrl }, async (t) => {
  const dir = temp(t);
  const { default: pg } = await import('pg');
  const { PostgresDatabase, initializePostgres } = await import('../src/postgres.mjs');
  const admin = new pg.Client({ connectionString: pgUrl });
  await admin.connect();
  const name = `portal_test_${randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(pgUrl);
  url.pathname = `/${name}`;
  let f;
  t.after(async () => {
    if (f) await f.app.close().catch(() => {});
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  });

  const env = { PORTAL_ENCRYPTION_KEY: randomBytes(32).toString('hex') };
  let time = Date.parse('2026-12-26T15:00:00Z');
  const database = new PostgresDatabase(url.toString());
  initializePostgres(database, openDatabase);
  f = await start({ demo: true, database, env, clock: () => time });
  const c = await f.login('alfa', DEMO_PASSWORD);
  const id = encodeId(demoCompanies()[0].fonte.registros[0]);
  const result = await consult(f, c, id);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  const top = await c('/carteira/recargas', { valor_centavos: 1000, meio: 'pix' });
  assert.equal(top.status, 201, JSON.stringify(top.data));
  assert.equal((await c('/demo/cobranca', { referencia: top.data.id, acao: 'pagar' })).status, 200);
  const beta = await f.login('beta', DEMO_PASSWORD);
  assert.equal((await consult(f, beta, encodeId(demoCompanies()[1].fonte.registros[0]), ['serasa'])).status, 200);
  time = Date.parse('2027-01-01T15:00:00Z');
  f.app.billing.tick();
  assert.equal((await beta('/faturamento')).data.cobrancas.length, 1);
  assert.equal((await c('/consultas')).data.consultas.length, 1);
  f.app.retention();

  const file = join(dir, 'pg.enc');
  await backup(url.toString(), file, env);
  const sqlite = join(dir, 'from-pg.sqlite');
  await restore(file, sqlite, env);
  await f.app.close();
  f = null;

  // Restore into a fresh database to verify the reverse migration.
  const secondName = `${name}_b`;
  await admin.query(`CREATE DATABASE ${secondName}`);
  const secondUrl = new URL(pgUrl);
  secondUrl.pathname = `/${secondName}`;
  try {
    await migrate(sqlite, secondUrl.toString());
    await assert.rejects(migrate(sqlite, secondUrl.toString()), /não está vazio/);
    const db = new PostgresDatabase(secondUrl.toString());
    initializePostgres(db, openDatabase);
    f = await start({ demo: true, database: db, env, clock: () => time });
    const restored = await f.login('alfa', DEMO_PASSWORD);
    assert.equal((await restored('/carteira')).data.saldo_pre_pago_centavos, 20950);
    assert.equal((await restored('/carteira/recargas', { valor_centavos: 500 })).status, 201);
    assert.equal((await consult(f, restored, id)).status, 200);
    await f.app.close();
    f = null;
  } finally {
    await admin.query(`DROP DATABASE ${secondName} WITH (FORCE)`);
  }
});
