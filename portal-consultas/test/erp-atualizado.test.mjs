import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRealProviders } from '../src/real-providers.mjs';
import { createVault } from '../src/security.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app.mjs';
import { demoCompanies, DEMO_PASSWORD } from '../src/demo.mjs';
import { demoGlobal } from '../src/global.mjs';
import { sign, verifySignature } from '../src/util.mjs';
import { addMonths, localMonth, monthRange } from '../src/time.mjs';

const secret = 'segredo-exclusivo-para-testes-globais-12345';
const outbound = 'segredo-exclusivo-saida-testes-globais-123';

async function fixture(t, options = {}) {
  let time = Date.now();
  const sent = [];
  const state = { failErp: false, remote: null };
  const companies = demoCompanies();
  for (const c of companies) delete c.erp_cliente_id;
  const app = createApp({
    demo: true, delayMs: 0, erpSecret: secret, companies, demoGlobal: false,
    clock: () => time,
    env: {
      PORTAL_ERP_URL: 'http://127.0.0.1:9', PORTAL_TO_ERP_SECRET: outbound,
      PORTAL_ACESYS_OPERADORES: 'admin@demo.local',
    },
    erpFetch: async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:9/api/integracoes/portal/eventos');
      assert.ok(verifySignature(outbound, init.headers['X-Integracao-Timestamp'], init.body, init.headers['X-Integracao-Assinatura']));
      const e = JSON.parse(init.body);
      sent.push(e);
      if (state.failErp) return new Response('{}', { status: 503 });
      if (e.tipo === 'configuracao.consultar') {
        return Response.json({ ok: true, configuracao: state.remote, agendadas: [] });
      }
      return Response.json({
        ok: true, mes: e.mes, revisao: e.revisao,
        referencia: e.fechado ? `global-${e.mes}` : null,
        valor_bruto_centavos: 1000, retencoes_centavos: 0, valor_liquido_centavos: 1000,
      });
    },
    ...options,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  let closed = false;
  t.after(async () => { if (!closed) await app.close(); });

  async function login(name = 'alfa') {
    let cookie = '';
    const call = async (path, body, headers = {}) => {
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
    const r = await call('/auth/login', { email: `${name}@demo.local`, senha: DEMO_PASSWORD });
    assert.equal(r.status, 200);
    return call;
  }
  async function erp(event) {
    const raw = JSON.stringify(event);
    const timestamp = new Date().toISOString();
    const res = await fetch(base + '/api/v1/interno/erp/eventos', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-integracao-timestamp': timestamp,
        'x-integracao-assinatura': sign(secret, timestamp, raw),
      },
      body: raw,
    });
    return { status: res.status, data: await res.json() };
  }
  return {
    app, login, erp, sent, state, companies,
    now: () => new Date(time).toISOString(),
    setTime: (v) => { time = typeof v === 'number' ? v : Date.parse(v); },
  };
}

function configuration(f, version = 1, change = () => {}) {
  const c = demoGlobal();
  c.evento_id = randomUUID();
  c.versao = version;
  c.vigente_desde = f.now();
  change(c);
  for (const p of c.produtos) {
    delete p.valor_acesys_centavos;
    delete p.valor_ahr_centavos;
  }
  return c;
}
async function record(c, numero = '1532') {
  const r = await c('/cadastros/busca', { tipo: 'numero_cadastro', valor: numero });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.resultados[0].cadastro_id;
}
const quote = (c, id, produtos = ['serasa'], modo = 'usar_cache') =>
  c('/orcamentos', { cadastro_id: id, produtos, modo, finalidade: 'analise_credito' });

async function consult(f, c, produtos = ['serasa'], modo = 'usar_cache', numero = '1532') {
  const id = await record(c, numero);
  const q = await quote(c, id, produtos, modo);
  assert.equal(q.status, 201, JSON.stringify(q.data));
  const key = randomUUID();
  const r = await c('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': key });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  await f.app.idle();
  const again = await c('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': key });
  assert.equal(again.data.consulta_id, r.data.consulta_id);
  const detail = await c(`/consultas/${r.data.consulta_id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  return detail.data;
}


const periods = [
  { inicio: '2026-01-01', regime_ahr: 'lucro_presumido', regime_acesys: 'lucro_presumido', cbs_efetivo: false, cbs_percentual: 0.9, ibs_percentual: 0.1 },
  { inicio: '2027-01-01', regime_ahr: 'lucro_presumido', regime_acesys: 'lucro_presumido', cbs_efetivo: true, cbs_percentual: 10, ibs_percentual: 2 },
  { inicio: '2027-02-01', regime_ahr: 'lucro_presumido', regime_acesys: 'lucro_presumido', cbs_efetivo: true, cbs_percentual: 20, ibs_percentual: 4 },
];

function mappingFile(t, mapping) {
  const dir = mkdtempSync(join(tmpdir(), 'portal-novos-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fornecedores.json');
  writeFileSync(file, JSON.stringify(mapping));
  return file;
}

const customQuery = {
  url: 'https://fornecedor.example/empresas/${documento}',
  atualidade: 'consulta_atual',
  resposta: {
    sucesso: { caminho: 'ok', valores: [true] },
    campos: { atividade_principal: 'atividade' },
  },
};

test('portal aceita vigências fiscais e registra a tributação da data da consulta', async (t) => {
  const f = await fixture(t);
  f.setTime('2026-12-31T12:00:00.000Z');
  const cfg = configuration(f, 1, (c) => {
    c.vigencias_fiscais = structuredClone(periods);
    for (const p of c.produtos) p.custo_alternativo_centavos = null;
    const p = c.produtos.find((x) => x.produto === 'serasa');
    Object.assign(p.fiscal, {
      cbs_percentual: 0.45, ibs_percentual: 0.05, cbs_efetivo: false,
      credito_acesys_estimado_centavos: 0, credito_cliente_final_estimado_centavos: 0,
    });
    const protestos = c.produtos.find((x) => x.produto === 'protestos');
    Object.assign(protestos, { fornecedor_alternativo: 'getbyte', custo_alternativo_centavos: 420.5 });
  });
  const received = await f.erp(cfg);
  assert.equal(received.status, 200, JSON.stringify(received.data));

  let a = await f.login('alfa');
  let admin = await f.login('admin');
  const before = await consult(f, a, ['serasa'], 'atualizar');
  const storedBefore = await admin(`/consultas/${before.id}`);
  assert.equal(storedBefore.data.itens.serasa.comercial.fiscal.cbs_efetivo, false);
  assert.equal(storedBefore.data.itens.serasa.comercial.fiscal.vigencia_inicio, '2026-01-01');

  // 03:00 UTC is midnight in São Paulo.
  f.setTime('2027-01-01T02:59:59.000Z');
  const id = await record(a);
  const q = await quote(a, id, ['protestos'], 'atualizar');
  assert.equal(q.status, 201);
  assert.equal((await admin('/acesys/painel')).data.configuracao.vigencia_fiscal.inicio, '2026-01-01');
  f.setTime('2027-01-01T03:00:00.000Z');
  const confirmed = await a('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': randomUUID() });
  assert.equal(confirmed.status, 202, JSON.stringify(confirmed.data));
  await f.app.idle();
  const changed = (await admin(`/consultas/${confirmed.data.consulta_id}`)).data.itens.protestos.comercial;
  assert.equal(changed.custo_alternativo_centavos, 420.5);
  assert.equal(changed.fiscal.vigencia_inicio, '2027-01-01');
  assert.equal(changed.fiscal.cbs_efetivo, true);
  assert.equal(changed.fiscal.cbs_percentual, 10);

  const after = await consult(f, a, ['serasa'], 'atualizar');
  const fiscal = (await admin(`/consultas/${after.id}`)).data.itens.serasa.comercial.fiscal;
  assert.equal(fiscal.cbs_percentual, 5);
  assert.equal(fiscal.ibs_percentual, 1);
  assert.equal(fiscal.cbs_efetivo, true);
  // The previous period had no effective credit from which to derive ISS.
  assert.equal(fiscal.credito_cliente_final_estimado_centavos, null);

  f.setTime('2027-02-01T03:00:00.000Z');
  a = await f.login('alfa');
  admin = await f.login('admin');
  const me = (await a('/me')).data;
  const serasa = me.configuracao.produtos.find((p) => p.produto === 'serasa');
  assert.equal(serasa.fiscal.cbs_percentual, 10);
  assert.equal(serasa.fiscal.ibs_percentual, 2);
  assert.equal(serasa.fiscal.credito_acesys_estimado_centavos, undefined);
  assert.equal(JSON.stringify(me.configuracao).includes('custo_alternativo_centavos'), false);
  assert.equal(me.configuracao.versao, 1);

  const historical = (await admin(`/consultas/${before.id}`)).data.itens.serasa.comercial.fiscal;
  assert.equal(historical.vigencia_inicio, '2026-01-01');
  assert.equal(historical.cbs_efetivo, false);

  for (const change of [
    (c) => { c.vigencias_fiscais[0].inicio = '2026-02-30'; },
    (c) => { c.vigencias_fiscais.reverse(); },
    (c) => { c.vigencias_fiscais[0].cbs_percentual = 101; },
    (c) => { c.vigencias_fiscais[0].regime_ahr = 'desconhecido'; },
    (c) => { c.produtos[0].custo_alternativo_centavos = -1; },
    (c) => { c.campo_desconhecido = true; },
  ]) {
    const bad = configuration(f, 2, (c) => { c.vigencias_fiscais = structuredClone(periods); change(c); });
    assert.equal((await f.erp(bad)).status, 400);
  }
});

test('todos os clientes finais usam pós-pago mensal, com limites globais e histórico preservado', async (t) => {
  const companies = demoCompanies();
  for (const c of companies) delete c.erp_cliente_id;
  companies[0].cobranca_local = { modalidade: 'pre_pago', meio: 'pix' };
  const encryptionKey = '22'.repeat(32);
  const vault = createVault(encryptionKey);
  const f = await fixture(t, { companies, encryptionKey });
  const db = f.app.db;
  db.prepare("UPDATE empresas SET saldo=0 WHERE id='alfa'").run();
  await f.erp(configuration(f, 1, (c) => {
    c.limite_mensal_centavos = 3000;
    c.limite_diario_centavos = 2800;
    c.produtos.find((p) => p.produto === 'serasa').limite_mensal_centavos = 2764;
  }));
  const a = await f.login('alfa');
  const b = await f.login('beta');
  const admin = await f.login('admin');
  for (const c of [a, b]) {
    const me = (await c('/me')).data;
    assert.equal(me.configuracao.faturamento.modalidade, 'pos_pago');
    assert.equal(me.configuracao.faturamento.periodicidade, 'mensal');
    assert.deepEqual(me.carteira.alertas, []);
  }
  assert.equal((await a('/carteira')).data.disponivel_centavos, null);

  const first = await consult(f, a, ['serasa'], 'atualizar');
  const second = await consult(f, a, ['serasa'], 'atualizar');
  assert.equal(first.modalidade, 'pos_pago');
  let wallet = (await a('/carteira')).data;
  assert.equal(wallet.saldo_pre_pago_centavos, 0);
  assert.equal(wallet.pospago_usado_centavos, 2764);

  const id = await record(a);
  const attempt = async (products) => {
    const q = await quote(a, id, products, 'atualizar');
    assert.equal(q.status, 201, JSON.stringify(q.data));
    return a('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': randomUUID() });
  };
  assert.equal((await attempt(['receita_cnpj'])).data.erro.codigo, 'LIMITE_DIARIO');

  await f.erp(configuration(f, 2, (c) => {
    c.limite_mensal_centavos = 10000;
    c.limite_diario_centavos = null;
    c.produtos.find((p) => p.produto === 'serasa').limite_mensal_centavos = 2764;
  }));
  let blocked = await attempt(['serasa']);
  assert.equal(blocked.data.erro.codigo, 'LIMITE_MENSAL');
  assert.match(blocked.data.erro.mensagem, /Serasa/);
  await f.erp(configuration(f, 3, (c) => {
    c.limite_mensal_centavos = 3000;
    c.limite_diario_centavos = null;
  }));
  blocked = await attempt(['protestos']);
  assert.equal(blocked.data.erro.codigo, 'LIMITE_MENSAL');
  assert.match(blocked.data.erro.mensagem, /empresa/);

  // Represent the first consultation as a historical prepaid consultation.
  const old = vault.unpack(db.prepare('SELECT dados FROM consultas WHERE id=?').get(first.id).dados, 'consultas');
  old.modalidade = 'pre_pago';
  db.prepare('UPDATE consultas SET dados=? WHERE id=?').run(vault.pack(old, 'consultas'), first.id);
  db.prepare("UPDATE lancamentos SET modalidade='pre_pago' WHERE consulta_id=?").run(first.id);
  db.prepare("UPDATE empresas SET pospago_usado=pospago_usado-1382, saldo=500 WHERE id='alfa'").run();

  const refund = await admin('/acesys/estornos', { empresa_id: 'alfa', consulta_id: second.id, motivo: 'Teste' });
  assert.equal(refund.status, 200, JSON.stringify(refund.data));
  wallet = (await a('/carteira')).data;
  assert.equal(wallet.pospago_usado_centavos, 0);
  assert.equal(wallet.saldo_pre_pago_centavos, 500);

  await f.erp(configuration(f, 4, (c) => {
    c.limite_mensal_centavos = null;
    c.limite_diario_centavos = null;
  }));
  const big = await consult(f, a, ['spc', 'serasa', 'protestos'], 'atualizar');
  assert.equal(big.modalidade, 'pos_pago');
  const beta = await consult(f, b, ['serasa']);
  assert.equal(beta.modalidade, 'pos_pago');
  assert.equal((await a('/carteira')).data.saldo_pre_pago_centavos, 500);

  const oldRefund = await admin('/acesys/estornos', { empresa_id: 'alfa', consulta_id: first.id, motivo: 'Estorno histórico' });
  assert.equal(oldRefund.status, 200, JSON.stringify(oldRefund.data));
  assert.equal((await a('/carteira')).data.saldo_pre_pago_centavos, 500 + 1382);
  const ledger = (await a('/carteira/lancamentos')).data.lancamentos;
  assert.ok(ledger.some((l) => l.consulta_id === first.id && l.modalidade === 'pre_pago'));
  assert.equal((await a(`/consultas/${first.id}`)).data.modalidade, 'pre_pago');
});

test('novos serviços do ERP exigem integração compatível e respeitam permissões', async (t) => {
  const file = mappingFile(t, {
    novos_produtos: {
      cnpj_adicional: { base: 'receita_cnpj' },
      serasa_adicional: { base: 'serasa' },
    },
    fornecedores: {
      empresarial: { nome: 'Fornecedor empresarial', consultas: { atividade_empresarial: customQuery } },
    },
  });
  const f = await fixture(t, { env: { PORTAL_PROVIDERS_CONFIG: file } });
  const cfg = configuration(f, 1, (c) => {
    const template = c.produtos.find((p) => p.produto === 'receita_cnpj');
    for (const [produto, nome, fornecedor] of [
      ['cnpj_adicional', 'CNPJ adicional', 'bigdatacorp'],
      ['serasa_adicional', 'Serasa adicional', 'getbyte'],
      ['atividade_empresarial', 'Atividade empresarial', 'empresarial'],
      ['sem_integracao', 'Serviço sem integração', 'getbyte'],
      ['cnpj_incompativel', 'Fornecedor incompatível', 'getbyte'],
    ]) {
      c.produtos.push({
        ...structuredClone(template), produto, nome, fornecedor,
        fornecedor_alternativo: null, custo_alternativo_centavos: null,
      });
    }
  });

  const received = await f.erp(cfg);
  assert.equal(received.status, 200, JSON.stringify(received.data));
  assert.deepEqual(received.data.produtos_indisponiveis.map((p) => p.produto), ['sem_integracao', 'cnpj_incompativel']);

  const a = await f.login('alfa');
  const cadastral = await f.login('cadastral');
  const me = (await a('/me')).data;
  for (const id of ['cnpj_adicional', 'serasa_adicional', 'atividade_empresarial']) {
    assert.equal(me.produtos.find((p) => p.id === id).liberado, true, id);
  }
  assert.equal(me.produtos.find((p) => p.id === 'atividade_empresarial').nome, 'Atividade empresarial');
  assert.equal(me.produtos.some((p) => p.id === 'sem_integracao'), false);

  const result = await consult(f, a, ['cnpj_adicional', 'serasa_adicional', 'atividade_empresarial']);
  assert.equal(result.status, 'concluida', JSON.stringify(result));
  assert.equal(result.itens.cnpj_adicional.dados.situacao, 'ATIVA');
  assert.equal(result.itens.serasa_adicional.dados.score, 720);

  const cid = await record(a);
  assert.equal((await quote(a, cid, ['sem_integracao'])).status, 403);
  const person = await record(a, '1533');
  assert.equal((await quote(a, person, ['cnpj_adicional'])).status, 400);
  const restricted = await record(cadastral);
  assert.equal((await quote(cadastral, restricted, ['atividade_empresarial'])).status, 403);
  assert.equal((await cadastral(`/consultas/${result.id}`)).status, 404);
  const allowed = await consult(f, cadastral, ['cnpj_adicional'], 'atualizar');
  assert.equal((await cadastral(`/consultas/${allowed.id}`)).status, 200);

  const admin = await f.login('admin');
  const panel = (await admin('/acesys/painel')).data;
  assert.equal(panel.configuracao.produtos.find((p) => p.produto === 'sem_integracao').suportado, false);
  assert.ok(panel.resumo.itens.some((i) => i.produto === 'atividade_empresarial' && i.quantidade === 1));
});

test('fornecedores reais usam o custo alternativo do ERP e executam novos serviços', async (t) => {
  const file = mappingFile(t, {
    novos_produtos: { protestos_adicionais: { base: 'protestos' } },
    fornecedores: {
      empresarial: {
        nome: 'Fornecedor empresarial',
        custos_centavos: { protestos: 999 },
        consultas: { protestos: {
          url: 'https://fornecedor.example/protestos',
          atualidade: 'consulta_atual',
          resposta: {
            sucesso: { caminho: 'ok', valores: [true] },
            campos: { quantidade: 'quantidade', titulos: 'titulos' },
          },
        }, atividade_empresarial: customQuery },
      },
    },
  });
  const attempts = [];
  const calls = [];
  const p = createRealProviders({
    env: {
      PORTAL_PROVIDERS_CONFIG: file, PORTAL_PROVIDERS: 'directdata,empresarial',
      PORTAL_DIRECTDATA_TOKEN: 'direct',
    },
    fetch: async (url) => {
      calls.push(String(url));
      if (String(url).includes('directd')) return new Response('{}', { status: 401 });
      if (String(url).includes('/empresas/')) return Response.json({ ok: true, atividade: 'Comércio' });
      return Response.json({ ok: true, quantidade: 0, titulos: [] });
    },
    recordAttempt: (a) => attempts.push({ ...a }),
    finishAttempt: (a) => Object.assign(attempts.find((x) => x.id === a.id), a),
  });
  const company = demoCompanies()[0].fonte.registros[0];
  const commercial = {
    fornecedor: 'directdata', fornecedor_alternativo: 'empresarial',
    custo_centavos: 350, custo_alternativo_centavos: 420.5,
  };
  for (const product of ['protestos', 'protestos_adicionais']) {
    const result = await p.consultar(product, company, { empresa_id: 'alfa', consulta_id: 'c1', comercial: commercial });
    assert.equal(result.fornecedor_id, 'empresarial');
    assert.equal(attempts.at(-1).custo, 420.5);
    assert.equal(attempts.at(-1).produto, product);
  }

  const custom = await p.consultar('atividade_empresarial', company, {
    empresa_id: 'alfa', consulta_id: 'c2',
    comercial: { fornecedor: 'empresarial', custo_centavos: 100 },
  });
  assert.equal(custom.dados.atividade_principal, 'Comércio');
  assert.equal(attempts.at(-1).custo, 100);

  // An explicit null does not fall back to a local cost.
  await assert.rejects(p.consultar('protestos', company, {
    empresa_id: 'alfa', consulta_id: 'c3',
    comercial: { ...commercial, custo_alternativo_centavos: null },
  }));
  assert.equal(attempts.at(-1).fornecedor, 'Direct Data');

  // Older configurations without the field retain the local alternative cost.
  const { custo_alternativo_centavos, ...old } = commercial;
  const limited = await p.consultar('protestos', company, {
    empresa_id: 'alfa', consulta_id: 'c4',
    comercial: { ...old, custo_centavos: 1000 },
  });
  assert.equal(limited.fornecedor_id, 'empresarial');
  assert.equal(attempts.at(-1).custo, 999);
});
