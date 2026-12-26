import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, demoConfig } from '../src/app.mjs';
import { demoCompanies, DEMO_PASSWORD } from '../src/demo.mjs';
import { sign, formatDocument, documentType, makeCnpj } from '../src/util.mjs';

const secret = 'segredo-exclusivo-para-testes-automatizados-123';

async function fixture(t, options = {}) {
  const app = createApp({ legacyIntegration: true,  demo: true, delayMs: 0, erpSecret: secret, ...options });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); });

  function client() {
    let cookie = '';
    return async (path, body, headers = {}) => {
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
      return { status: res.status, data: await res.json(), headers: res.headers };
    };
  }
  async function login(name = 'alfa') {
    const c = client();
    const r = await c('/auth/login', { email: `${name}@demo.local`, senha: DEMO_PASSWORD });
    assert.equal(r.status, 200);
    return c;
  }
  async function erp(event, overrides = {}) {
    const raw = JSON.stringify(event);
    const timestamp = overrides.timestamp ?? new Date().toISOString();
    const res = await fetch(base + '/api/v1/interno/erp/eventos', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-integracao-timestamp': timestamp,
        'x-integracao-assinatura': overrides.signature ?? sign(secret, timestamp, raw),
      },
      body: raw,
    });
    return { status: res.status, data: await res.json() };
  }
  return { app, client, login, erp };
}

async function find(c, valor = '1532', tipo = 'numero_cadastro') {
  const r = await c('/cadastros/busca', { tipo, valor });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.resultados;
}

async function quote(c, cadastro_id, produtos = ['receita_cnpj'], modo = 'usar_cache') {
  return c('/orcamentos', { cadastro_id, produtos, modo, finalidade: 'analise_credito' });
}

async function consult(f, c, cadastro_id, produtos, modo) {
  const q = await quote(c, cadastro_id, produtos, modo);
  assert.equal(q.status, 201, JSON.stringify(q.data));
  const r = await c('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': randomUUID() });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  await f.app.idle();
  return (await c(`/consultas/${r.data.consulta_id}`)).data;
}

function config(company = 0, changes = {}) {
  return {
    ...demoConfig(demoCompanies()[company]),
    evento_id: randomUUID(),
    versao: 2,
    vigente_desde: new Date().toISOString(),
    ...changes,
  };
}

test('login, sessão, CSRF e logout', async (t) => {
  const f = await fixture(t);
  const c = f.client();
  assert.equal((await c('/me')).status, 401);
  assert.equal((await c('/auth/login', { email: 'alfa@demo.local', senha: 'errada' })).status, 401);
  const login = await c('/auth/login', { email: 'alfa@demo.local', senha: DEMO_PASSWORD });
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie'), /HttpOnly/);
  assert.match(login.headers.get('set-cookie'), /SameSite=Strict/);
  assert.equal((await c('/me')).data.empresa.id, 'alfa');
  assert.equal((await c('/cadastros/busca', { tipo: 'numero_cadastro', valor: '1532' }, { 'x-portal-request': '' })).status, 403);
  assert.equal((await c('/cadastros/busca', { tipo: 'numero_cadastro', valor: '1532' }, { origin: 'https://outro.example' })).status, 403);
  assert.equal((await c('/me', undefined, { 'x-portal-empresa': 'beta' })).status, 409);
  await c('/auth/logout', {});
  assert.equal((await c('/me')).status, 401);
});

test('busca por documento e número e isolamento entre empresas', async (t) => {
  const f = await fixture(t);
  const a = await f.login('alfa');
  const b = await f.login('beta');
  const companies = demoCompanies();
  const doc = companies[0].fonte.registros[0].documento;
  const cpf = companies[0].fonte.registros[2].documento;

  assert.equal((await find(a)).length, 2);
  assert.equal((await find(a, formatDocument(doc), 'documento')).length, 2);
  const people = await find(a, cpf, 'documento');
  assert.equal(people.length, 1);
  assert.match(people[0].documento, /^\*\*\*/);
  assert.equal((await find(a, makeCnpj('12ABC34501DE'), 'documento'))[0].numero, '1534');
  assert.equal((await find(b, doc, 'documento')).length, 0);
  assert.equal((await find(b))[0].nome, 'OFICINA VALE VERDE LTDA');
  assert.equal((await a('/cadastros/busca', { tipo: 'documento', valor: '11111111111' })).status, 400);

  const betaOnly = (await find(b, '2040'))[0];
  assert.equal((await quote(a, betaOnly.cadastro_id, ['receita_cpf'])).status, 404);

  const record = (await find(a))[0];
  const q = await quote(a, record.cadastro_id);
  assert.equal((await b('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': randomUUID() })).status, 404);
  const result = await consult(f, a, record.cadastro_id);
  assert.equal((await b(`/consultas/${result.id}`)).status, 404);
  assert.equal((await b('/consultas')).data.consultas.length, 0);
  assert.equal((await b('/carteira/lancamentos')).data.lancamentos.length, 0);

  // The same CPF exists in both companies, but cached results remain separate.
  await consult(f, a, people[0].cadastro_id, ['receita_cpf']);
  const bq = await quote(b, betaOnly.cadastro_id, ['receita_cpf']);
  assert.equal(bq.data.itens[0].origem_prevista, 'nova');

  const restricted = await f.login('cadastral');
  const rr = (await find(restricted))[0];
  assert.equal(Object.hasOwn(rr, 'referencias_bancarias'), false);
  assert.equal((await quote(restricted, rr.cadastro_id, ['serasa'])).status, 403);
  const credit = await consult(f, a, record.cadastro_id, ['serasa']);
  assert.equal((await restricted(`/consultas/${credit.id}`)).status, 404);
});

test('orçamento, cobrança, idempotência, cache e protestos incluídos', async (t) => {
  const f = await fixture(t);
  const a = await f.login();
  const r = (await find(a))[0];
  const products = ['receita_cnpj', 'serasa', 'protestos'];
  const q = await quote(a, r.cadastro_id, products);
  assert.equal(q.data.total_maximo_centavos, 1700);
  assert.equal((await a('/carteira')).data.disponivel_centavos, 20000);

  const key = randomUUID();
  const body = { orcamento_id: q.data.orcamento_id };
  const [one, two] = await Promise.all([
    a('/consultas', body, { 'Idempotency-Key': key }),
    a('/consultas', body, { 'Idempotency-Key': key }),
  ]);
  assert.equal(one.status, 202);
  assert.equal(two.status, 202);
  assert.equal(one.data.consulta_id, two.data.consulta_id);
  await f.app.idle();

  const result = (await a(`/consultas/${one.data.consulta_id}`)).data;
  assert.equal(result.status, 'concluida');
  assert.equal(result.cobranca.cobrado_centavos, 1250);
  assert.equal(result.cobranca.liberado_centavos, 450);
  assert.equal(result.itens.protestos.incluido_no_serasa, true);
  assert.equal((await a('/carteira')).data.disponivel_centavos, 18750);

  const other = await quote(a, r.cadastro_id, ['sintegra']);
  assert.equal((await a('/consultas', { orcamento_id: other.data.orcamento_id }, { 'Idempotency-Key': key })).status, 409);

  const cached = await consult(f, a, r.cadastro_id, ['receita_cnpj']);
  assert.equal(cached.itens.receita_cnpj.cache, true);
  assert.equal(cached.cobranca.cobrado_centavos, 0);

  const separate = (await find(a, '1534'))[0];
  const p = await consult(f, a, separate.cadastro_id, ['serasa', 'protestos']);
  assert.equal(p.itens.protestos.fornecedor, 'Direct Data');
  assert.equal(p.cobranca.cobrado_centavos, 1650);
});

test('falha parcial libera o saldo e consultas concorrentes não deixam saldo negativo', async (t) => {
  const f = await fixture(t, { delayMs: 20 });
  const a = await f.login();
  const r = (await find(a, '1535'))[0];
  const result = await consult(f, a, r.cadastro_id, ['receita_cnpj', 'sintegra']);
  assert.equal(result.status, 'parcial');
  assert.equal(result.itens.sintegra.status, 'falhou');
  assert.equal(result.cobranca.cobrado_centavos, 50);
  assert.equal(result.cobranca.liberado_centavos, 50);
  assert.deepEqual(
    [(await a('/carteira')).data.disponivel_centavos, (await a('/carteira')).data.reservado_centavos],
    [19950, 0],
  );

  f.app.db.prepare('UPDATE empresas SET saldo=1200 WHERE id=?').run('alfa');
  const q1 = await quote(a, r.cadastro_id, ['serasa']);
  const q2 = await quote(a, r.cadastro_id, ['serasa'], 'atualizar');
  const responses = await Promise.all([q1, q2].map((q) =>
    a('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': randomUUID() })));
  assert.deepEqual(responses.map((x) => x.status).sort(), [202, 402]);
  await f.app.idle();
  assert.equal((await a('/carteira')).data.disponivel_centavos, 0);
});

test('ERP autenticado, versões, vigência, suspensão e pagamentos', async (t) => {
  const f = await fixture(t);
  const a = await f.login();
  const r = (await find(a))[0];
  const oldQuote = await quote(a, r.cadastro_id);
  const e = config(0, {
    produtos: [{ produto: 'receita_cnpj', preco_centavos: 80 }],
    limite_mensal_centavos: 100,
  });

  assert.equal((await f.erp(e, { signature: '0'.repeat(64) })).status, 401);
  assert.equal((await f.erp(e, { timestamp: new Date(Date.now() - 6 * 60_000).toISOString() })).status, 401);
  assert.equal((await a('/interno/erp/eventos', e)).status, 401);
  assert.equal((await f.erp(e)).data.status, 'aplicado');
  assert.equal((await f.erp(e)).data.duplicado, true);
  assert.equal((await f.erp({ ...e, ativo: false })).status, 409);
  assert.equal((await f.erp({ ...e, evento_id: randomUUID(), versao: 1 })).data.status, 'ignorado');

  assert.equal((await a('/consultas', { orcamento_id: oldQuote.data.orcamento_id }, { 'Idempotency-Key': randomUUID() })).status, 409);
  const result = await consult(f, a, r.cadastro_id);
  assert.equal(result.cobranca.cobrado_centavos, 80);
  assert.equal(result.versao_configuracao, 2);
  const limited = await quote(a, r.cadastro_id, ['receita_cnpj'], 'atualizar');
  assert.equal((await a('/consultas', { orcamento_id: limited.data.orcamento_id }, { 'Idempotency-Key': randomUUID() })).status, 402);

  const future = config(0, { versao: 3, vigente_desde: new Date(Date.now() + 3600_000).toISOString() });
  assert.equal((await f.erp(future)).data.status, 'agendado');
  assert.equal((await a('/me')).data.configuracao.versao, 2);

  const payment = {
    evento_id: randomUUID(), tipo: 'pagamento.confirmado', erp_cliente_id: e.erp_cliente_id,
    pagamento_id: 'pag-1', valor_pago_centavos: 1000, modalidade: 'pre_pago',
  };
  assert.equal((await f.erp(payment)).status, 200);
  assert.equal((await f.erp({ ...payment, evento_id: randomUUID() })).data.status, 'duplicado');
  assert.equal((await a('/carteira')).data.disponivel_centavos, 20920);

  assert.equal((await f.erp(config(0, { versao: 4, ativo: false }))).status, 200);
  assert.equal((await a('/cadastros/busca', { tipo: 'numero_cadastro', valor: '1532' })).status, 403);
  assert.equal((await a(`/consultas/${result.id}`)).status, 200);
  assert.equal((await f.erp(config(0, { versao: 5, produtos: [{ produto: 'x', preco_centavos: 1 }] }))).status, 400);
});

test('pós-pago respeita crédito e recebe pagamento', async (t) => {
  const f = await fixture(t);
  const b = await f.login('beta');
  const r = (await find(b))[0];
  assert.equal((await quote(b, r.cadastro_id, ['protestos'])).status, 403);
  const result = await consult(f, b, r.cadastro_id, ['serasa']);
  assert.equal(result.cobranca.cobrado_centavos, 1000);
  let w = (await b('/carteira')).data;
  assert.equal(w.pospago_usado_centavos, 1000);
  assert.equal(w.disponivel_centavos, 49000);

  const e = config(1);
  e.faturamento.limite_credito_centavos = 1000;
  assert.equal((await f.erp(e)).status, 200);
  const q = await quote(b, r.cadastro_id, ['receita_cnpj']);
  assert.equal((await b('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': randomUUID() })).status, 402);

  assert.equal((await f.erp({
    evento_id: randomUUID(), tipo: 'pagamento.confirmado', erp_cliente_id: e.erp_cliente_id,
    pagamento_id: 'beta-1', valor_pago_centavos: 1000, modalidade: 'pos_pago',
  })).status, 200);
  w = (await b('/carteira')).data;
  assert.equal(w.pospago_usado_centavos, 0);
});

test('alteração ou indisponibilidade do Acesys impede cobrança', async (t) => {
  const companies = demoCompanies();
  const f = await fixture(t, { companies });
  const a = await f.login();
  const r = (await find(a))[0];
  const q = await quote(a, r.cadastro_id);
  companies[0].fonte.registros[0].documento = companies[0].fonte.registros[4].documento;
  const changed = await a('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': randomUUID() });
  assert.equal(changed.status, 409);
  assert.equal(changed.data.erro.codigo, 'CADASTRO_ALTERADO');

  const { HttpError } = await import('../src/util.mjs');
  const { createAcesys } = await import('../src/acesys.mjs');
  const real = createAcesys();
  let down = false;
  const f2 = await fixture(t, {
    acesys: {
      search: (...args) => real.search(...args),
      get: (...args) => {
        if (down) throw new HttpError(503, 'ACESYS_INDISPONIVEL', 'Indisponível');
        return real.get(...args);
      },
    },
  });
  const a2 = await f2.login();
  const r2 = (await find(a2))[0];
  const q2 = await quote(a2, r2.cadastro_id);
  down = true;
  assert.equal((await a2('/consultas', { orcamento_id: q2.data.orcamento_id }, { 'Idempotency-Key': randomUUID() })).status, 503);
  assert.equal((await a2('/carteira')).data.disponivel_centavos, 20000);
});

test('reinicialização libera reservas interrompidas e separa bancos de demonstração', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-'));
  const dbPath = join(dir, 'portal.sqlite');
  let app;
  try {
    // Create a completed consultation through the HTTP fixture is unnecessary here:
    // persist a synthetic interrupted consultation to exercise recovery.
    app = createApp({ legacyIntegration: true,  demo: true, dbPath, delayMs: 0 });
    const user = app.db.prepare("SELECT id FROM usuarios WHERE empresa_id='alfa' LIMIT 1").get();
    const c = {
      id: 'c1', empresa_id: 'alfa', status: 'em_processamento', modalidade: 'pre_pago',
      itens: { receita_cnpj: { produto: 'receita_cnpj', status: 'pendente', preco_centavos: 50 } },
      cobranca: { reservado_centavos: 50, cobrado_centavos: 0, liberado_centavos: 0 },
    };
    app.db.prepare('INSERT INTO orcamentos VALUES (?,?,?,?)').run('o1', 'alfa', user.id, '{}');
    app.db.prepare('INSERT INTO consultas VALUES (?,?,?,?,?,?,?)').run('c1', 'alfa', user.id, 'o1', 'k1', new Date().toISOString(), JSON.stringify(c));
    app.db.prepare("UPDATE empresas SET saldo=saldo-50, reservado=50 WHERE id='alfa'").run();
    await app.close();
    app = createApp({ legacyIntegration: true,  demo: true, dbPath });
    const w = app.db.prepare("SELECT saldo,reservado FROM empresas WHERE id='alfa'").get();
    assert.equal(w.saldo, 20000);
    assert.equal(w.reservado, 0);
    const { createVault } = await import('../src/security.mjs');
    const { readFileSync } = await import('node:fs');
    const vault = createVault(readFileSync(`${dbPath}.demo-key`, 'utf8').trim());
    assert.equal(vault.unpack(app.db.prepare("SELECT dados FROM consultas WHERE id='c1'").get().dados, 'consultas').status, 'falhou');
    await app.close();
    app = null;
    assert.throws(() => createApp({ legacyIntegration: true,  dbPath, companies: [] }), /outro modo/);
  } finally {
    if (app) await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validação de documentos', () => {
  assert.equal(documentType('11.222.333/0001-81'), 'cnpj');
  assert.equal(documentType('12.ABC.345/01DE-35'), 'cnpj');
  assert.equal(documentType('12.ABC.345/01DE-36'), null);
});
