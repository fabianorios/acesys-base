import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Firebird from 'node-firebird';
import { createApp } from '../src/app.mjs';
import { demoGlobal } from '../src/global.mjs';
import { makeCnpj, sign } from '../src/util.mjs';
import { addMonths, localMonth, monthRange } from '../src/time.mjs';

test('Firebird real: instalação, permissões restritas, gravação, leitura e fechamento', {
  skip: process.env.PORTAL_TEST_FIREBIRD !== '1',
}, async (t) => {
  const host = process.env.PORTAL_TEST_FB_HOST ?? '::1';
  const database = `/tmp/fbtest/storage-${randomUUID().slice(0, 8)}.fdb`;
  const admin = { host, port: 3050, database, user: 'SYSDBA', password: process.env.PORTAL_TEST_FB_ADMIN ?? 'localadmin', encoding: 'UTF8' };
  const dir = mkdtempSync(join(tmpdir(), 'portal-fb-'));
  let app;
  let db;

  async function as(user, password, work) {
    const conn = await Firebird.attachAsync({ ...admin, user, password, blobAsText: true });
    try { return await work(conn); } finally { await conn.detachAsync(); }
  }

  t.after(async () => {
    if (app) await app.close();
    try {
      db = await Firebird.attachAsync(admin);
      await db.dropAsync();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });

  db = await Firebird.createAsync({ ...admin, pageSize: 8192 });
  await db.detachAsync();
  db = null;

  const isql = (sql) => {
    const file = join(dir, 'script.sql');
    writeFileSync(file, sql, { mode: 0o600 });
    return execFileSync('isql-fb', [
      '-b', '-user', admin.user, '-password', admin.password, '-ch', 'UTF8',
      `[${host}]/${admin.port}:${database}`, '-i', file,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };
  const doc = makeCnpj('112223330001');
  isql(`
    CREATE TABLE PORTAL_INSTALACAO (EMPRESA_ID VARCHAR(80) NOT NULL);
    CREATE TABLE CLIENTES (COD VARCHAR(20), DOC VARCHAR(20), NOME VARCHAR(100));
    COMMIT;
    INSERT INTO PORTAL_INSTALACAO VALUES ('empresa-teste');
    INSERT INTO CLIENTES VALUES ('1532', '${doc}', 'CLIENTE TESTE');
    GRANT SELECT ON PORTAL_INSTALACAO TO PORTAL_RO;
    GRANT SELECT ON CLIENTES TO PORTAL_RO;
    COMMIT;
  `);

  let script = readFileSync(new URL('../sql/acesys-consultas-firebird.sql', import.meta.url), 'utf8');
  // The local test users already exist in the Firebird server's user database.
  script = script.replace("EMPRESA        = 'TROQUE_PELO_ID_DA_EMPRESA'", "EMPRESA        = 'empresa-teste'");
  isql(script);

  let time = Date.now();
  const secret = 'segredo-exclusivo-teste-firebird-123456';
  const sent = [];
  const company = {
    id: 'empresa-teste', nome: 'Empresa Teste',
    cobranca_local: { modalidade: 'pos_pago', meio: 'pix', limite_credito_centavos: 100000 },
    fonte: {
      tipo: 'firebird',
      conexao: { host, port: 3050, database, usuario_env: 'RO_USER', senha_env: 'RO_PASS', encoding: 'UTF8' },
      armazenamento: { usuario_env: 'RW_USER', senha_env: 'RW_PASS' },
      mapeamento: {
        versao: 1,
        identidade: { tabela: 'PORTAL_INSTALACAO', coluna: 'EMPRESA_ID', valor: 'empresa-teste' },
        fontes: [{
          id: 'clientes', cadastro: 'cliente', tabela: 'CLIENTES',
          campos: { numero: 'COD', documento: 'DOC', nome: 'NOME' },
        }],
      },
    },
  };
  app = createApp({
    companies: [company], erpSecret: secret, encryptionKey: randomBytes(32).toString('hex'),
    delayMs: 0, clock: () => time,
    env: {
      RO_USER: 'PORTAL_RO', RO_PASS: 'localtest123',
      RW_USER: 'PORTAL_RW', RW_PASS: 'localwrite123',
      PORTAL_ERP_URL: 'http://127.0.0.1:9',
      PORTAL_ACESYS_OPERADORES: 'operador@teste.local',
    },
    erpFetch: async (_url, init) => {
      const e = JSON.parse(init.body);
      sent.push(e);
      return Response.json({ ok: true, mes: e.mes, revisao: e.revisao, referencia: `global-${e.mes}` });
    },
  });
  app.createUser({ email: 'operador@teste.local', empresa_id: company.id, senha: 'SenhaTeste123', perfil: 'administrador' });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`;
  let cookie = '';
  async function call(path, body, headers = {}) {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json', 'x-portal-request': '1' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return { status: res.status, data: await res.json() };
  }
  const cfg = demoGlobal();
  cfg.vigente_desde = new Date(time).toISOString();
  cfg.produtos.find((p) => p.produto === 'serasa').custo_centavos = 790.1234;
  const raw = JSON.stringify(cfg);
  const ts = new Date().toISOString();
  const event = await fetch(base + '/interno/erp/eventos', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-integracao-timestamp': ts, 'x-integracao-assinatura': sign(secret, ts, raw) },
    body: raw,
  });
  assert.equal(event.status, 200, await event.text());

  assert.equal((await call('/auth/login', { email: 'operador@teste.local', senha: 'SenhaTeste123' })).status, 200);
  const search = await call('/cadastros/busca', { tipo: 'numero_cadastro', valor: '1532' });
  assert.equal(search.status, 200, JSON.stringify(search.data));
  const id = search.data.resultados[0].cadastro_id;

  async function consult(modo) {
    const q = await call('/orcamentos', { cadastro_id: id, produtos: ['serasa'], modo, finalidade: 'analise_credito' });
    assert.equal(q.status, 201, JSON.stringify(q.data));
    const c = await call('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': randomUUID() });
    assert.equal(c.status, 202, JSON.stringify(c.data));
    await app.idle();
    const d = await call(`/consultas/${c.data.consulta_id}`);
    assert.equal(d.status, 200, JSON.stringify(d.data));
    return d.data;
  }

  const first = await consult('usar_cache');
  assert.equal(first.armazenamento.status, 'gravado', JSON.stringify(first));
  assert.equal(first.itens.serasa.dados.score, 720);
  const second = await consult('atualizar');
  assert.equal(second.armazenamento.status, 'gravado');
  const cached = await consult('usar_cache');
  assert.equal(cached.itens.serasa.cache, true);
  assert.equal(cached.itens.serasa.dados.score, 720);

  await as('PORTAL_RO', 'localtest123', async (conn) => {
    const rows = await conn.queryAsync('SELECT * FROM PORTAL_RESULTADOS');
    assert.equal(rows.length, 2);
    for (const r of rows) {
      const v = Object.fromEntries(Object.entries(r).map(([k, x]) => [k.toUpperCase(), x]));
      assert.equal(JSON.parse(String(v.RESULTADO)).dados.score, 720);
      assert.equal(String(v.DOCUMENTO).trim(), doc);
      assert.equal(String(v.NOME).trim(), 'CLIENTE TESTE');
      assert.equal(v.EXPIRA_EM, undefined);
      assert.equal(Number(v.VERSAO_CONFIG), 1);
    }
    const versions = await conn.queryAsync('SELECT TIPO, DADOS FROM PORTAL_VERSOES');
    assert.equal(versions.length, 6);
    for (const row of versions) {
      const v = Object.fromEntries(Object.entries(row).map(([k, x]) => [k.toUpperCase(), x]));
      const data = JSON.parse(String(v.DADOS));
      if (String(v.TIPO).trim() === 'consulta') assert.equal(data.cadastro.documento, doc);
    }
    const month = await conn.queryAsync('SELECT QUANTIDADE, QTD_CACHE, CUSTO_FORNECEDOR FROM PORTAL_CONSUMO_MENSAL');
    const m = Object.fromEntries(Object.entries(month[0]).map(([k, x]) => [k.toUpperCase(), x]));
    assert.equal(Number(m.QUANTIDADE), 2);
    assert.equal(Number(m.QTD_CACHE), 1);
    assert.equal(Number(m.CUSTO_FORNECEDOR), 1580.2468);
    await assert.rejects(conn.queryAsync("DELETE FROM PORTAL_RESULTADOS"));
  });
  await as('PORTAL_RW', 'localwrite123', async (conn) => {
    await assert.rejects(conn.queryAsync("UPDATE CLIENTES SET NOME = 'X'"));
    await assert.rejects(conn.queryAsync('DELETE FROM PORTAL_CONSUMO_MENSAL'));
    await assert.rejects(conn.queryAsync('DELETE FROM PORTAL_RESULTADOS'));
    await assert.rejects(conn.queryAsync('DELETE FROM PORTAL_VERSOES'));
    await assert.rejects(conn.queryAsync('DELETE FROM PORTAL_CONSUMO_DETALHADO'));
  });

  await app.refundConsultation(company.id, first.id, 'Conferência de estorno');
  await app.storage.flush(null, { force: true });
  await as('PORTAL_RO', 'localtest123', async (conn) => {
    const rows = await conn.queryAsync("SELECT DADOS FROM PORTAL_VERSOES WHERE TIPO = 'estorno'");
    assert.equal(rows.length, 1);
    const value = rows[0].DADOS ?? rows[0].dados;
    assert.equal(JSON.parse(String(value)).motivo, 'Conferência de estorno');
    const details = (await conn.queryAsync('SELECT * FROM PORTAL_CONSUMO_DETALHADO'))
      .map((row) => Object.fromEntries(Object.entries(row).map(([k, x]) => [k.toUpperCase(), x])));
    assert.equal(details.length, 4);
    assert.equal(details.reduce((n, d) => n + Number(d.QUANTIDADE), 0), 2);
    assert.equal(details.reduce((n, d) => n + Number(d.QTD_CACHE), 0), 1);
    assert.equal(details.reduce((n, d) => n + Number(d.QTD_ESTORNADA), 0), 1);
    await assert.rejects(conn.queryAsync('DELETE FROM PORTAL_CONSUMO_DETALHADO'));
  });
  assert.equal(Number(app.db.prepare('SELECT COUNT(*) AS n FROM consumo_acesys').get().n), 0);
  const local = app.db.prepare('SELECT quantidade,estornada,cache FROM consumo_agregado').all();
  assert.equal(local.length, 1);
  assert.equal(Number(local[0].quantidade), 2);
  assert.equal(Number(local[0].estornada), 1);
  await app.refundConsultation(company.id, first.id, 'Repetição');
  await app.storage.flush(null, { force: true });

  const month = localMonth(new Date(time).toISOString());
  time = Date.parse(monthRange(addMonths(month, 1))[0]);
  await app.global.tick();
  assert.equal(app.global.monthRecord(month).status, 'enviado');
  assert.equal(sent.at(-1).itens[0].quantidade, 2);

  // An excessive grant disables new consultations before any charge.
  isql('GRANT INSERT ON CLIENTES TO PORTAL_RW; COMMIT;');
  const denied = await call('/orcamentos', { cadastro_id: id, produtos: ['serasa'], modo: 'atualizar', finalidade: 'analise_credito' });
  assert.equal(denied.status, 503);
  isql('REVOKE INSERT ON CLIENTES FROM PORTAL_RW; COMMIT;');

  time += 91 * 24 * 3600_000;
  app.retention();
  await app.storage.flush(null, { force: true });
  await as('PORTAL_RO', 'localtest123', async (conn) => {
    const rows = await conn.queryAsync('SELECT ID, RESULTADO FROM PORTAL_RESULTADOS');
    assert.equal(rows.length, 2);
    assert.equal(JSON.parse(String(rows[0].RESULTADO ?? rows[0].resultado)).dados.score, 720);
    assert.equal((await conn.queryAsync('SELECT ID FROM PORTAL_VERSOES')).length, 7);
    assert.equal((await conn.queryAsync('SELECT MES FROM PORTAL_CONSUMO_MENSAL')).length, 1);
  });
  assert.equal((await call('/auth/login', { email: 'operador@teste.local', senha: 'SenhaTeste123' })).status, 200);
  const historical = await call(`/consultas/${first.id}`);
  assert.equal(historical.status, 200, JSON.stringify(historical.data));
  assert.equal(historical.data.itens.serasa.dados.score, 720);
  assert.equal(historical.data.cadastro.nome, 'CLIENTE TESTE');
});
