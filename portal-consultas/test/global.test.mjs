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

test('configuração global vale para todas as empresas e desativa serviços incompletos', async (t) => {
  const f = await fixture(t);
  const a = await f.login('alfa');
  const b = await f.login('beta');
  let me = await a('/me');
  assert.equal(me.data.configuracao, null);
  assert.ok(me.data.produtos.every((p) => !p.liberado));

  const first = configuration(f);
  assert.deepEqual((await f.erp(first)).data, { status: 'aplicado', versao: 1 });
  assert.deepEqual((await f.erp(first)).data, { status: 'aplicado', versao: 1, duplicado: true });
  assert.equal((await f.erp({ ...first, ativo: false })).status, 409);

  for (const c of [a, b]) {
    me = await c('/me');
    assert.equal(me.data.produtos.find((p) => p.id === 'serasa').preco_centavos, 1382);
    assert.equal(me.data.produtos.find((p) => p.id === 'boa_vista').liberado, false);
    assert.equal(JSON.stringify(me.data.configuracao).includes('custo_centavos'), false);
  }
  const id = await record(a);
  assert.equal((await quote(a, id, ['boa_vista'])).status, 403);
  const oldQuote = await quote(a, id);
  assert.equal(oldQuote.status, 201, JSON.stringify(oldQuote.data));
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM demo_acesys_versoes').get().n, 1);

  const future = configuration(f, 2, (c) => {
    c.vigente_desde = new Date(Date.parse(f.now()) + 3600_000).toISOString();
    c.ativo = false;
  });
  assert.equal((await f.erp(future)).data.status, 'agendado');

  const third = configuration(f, 3, (c) => {
    c.produtos.find((p) => p.produto === 'serasa').preco_centavos = 1500;
    c.produtos.push({ produto: 'novo_servico', ativo: true, fornecedor: 'getbyte', custo_centavos: 1, preco_centavos: 10, participacao_acesys_percentual: 20 });
  });
  assert.equal((await f.erp(third)).status, 200);
  const conflict = await a('/consultas', { orcamento_id: oldQuote.data.orcamento_id }, { 'Idempotency-Key': randomUUID() });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.erro.codigo, 'CONFIGURACAO_ALTERADA');

  const legacy = await f.erp({
    evento_id: randomUUID(), tipo: 'cliente.configuracao_alterada',
    erp_cliente_id: f.app.db.prepare("SELECT erp_cliente_id FROM empresas WHERE id='alfa'").get().erp_cliente_id,
  });
  assert.equal(legacy.data.status, 'ignorado');
  assert.equal((await b('/me')).data.produtos.find((p) => p.id === 'serasa').preco_centavos, 1500);

  f.setTime(Date.parse(future.vigente_desde));
  assert.equal((await a('/me')).data.configuracao.versao, 2);
  assert.equal((await quote(a, id)).status, 403);
});

test('resultados e consumo ficam no Acesys; falhas são reenviadas sem duplicar', async (t) => {
  const f = await fixture(t);
  await f.erp(configuration(f));
  const a = await f.login('alfa');
  const admin = await f.login('admin');

  const first = await consult(f, a, ['serasa', 'protestos', 'receita_cnpj']);
  assert.equal(first.status, 'concluida');
  assert.equal(first.armazenamento.status, 'gravado');
  assert.equal(first.itens.serasa.dados.score, 720);
  assert.equal(first.itens.serasa.fornecedor_id, 'getbyte');
  assert.equal(first.itens.serasa.comercial, undefined);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM demo_acesys_resultados').get().n, 3);
  const raw = f.app.db.prepare('SELECT dados FROM consultas WHERE id=?').get(first.id).dados;
  assert.ok(raw.startsWith('enc:v1:'));

  const cached = await consult(f, a, ['serasa']);
  assert.equal(cached.itens.serasa.cache, true);
  assert.equal(cached.cobranca.cobrado_centavos, 0);
  assert.equal(cached.itens.serasa.dados.score, 720);

  // Fail writes after the quote was accepted.
  const q = await quote(a, await record(a), ['quod']);
  f.app.storage.setDemoFailure('alfa', true);
  const pending = await a('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': randomUUID() });
  assert.equal(pending.status, 202);
  await f.app.idle();
  let detail = (await a(`/consultas/${pending.data.consulta_id}`)).data;
  assert.equal(detail.armazenamento.status, 'falhou');
  assert.equal(detail.itens.quod.status, 'sucesso');
  const balance = (await a('/carteira')).data.saldo_pre_pago_centavos;

  f.app.storage.setDemoFailure('alfa', false);
  assert.equal((await a('/armazenamento/reenviar', {})).status, 403);
  const retry = await admin('/armazenamento/reenviar', {});
  assert.equal(retry.status, 200, JSON.stringify(retry.data));
  assert.equal(retry.data.pendentes, 0);
  detail = (await a(`/consultas/${pending.data.consulta_id}`)).data;
  assert.equal(detail.armazenamento.status, 'gravado');
  assert.equal((await a('/carteira')).data.saldo_pre_pago_centavos, balance);

  const failure = await consult(f, a, ['sintegra'], 'usar_cache', '1535');
  assert.equal(failure.status, 'falhou');
  assert.equal(failure.cobranca.cobrado_centavos, 0);

  const month = localMonth(f.now());
  const stored = await a(`/armazenamento?mes=${month}`);
  assert.equal(stored.status, 200);
  const serasa = stored.data.itens.find((i) => i.produto === 'serasa');
  assert.equal(serasa.quantidade, 1);
  assert.equal(serasa.cache, 1);
  assert.equal(serasa.custo_centavos, undefined);
  assert.equal(stored.data.itens.find((i) => i.produto === 'quod').quantidade, 1);
  assert.equal(stored.data.itens.find((i) => i.produto === 'sintegra').falhas, 1);

  const lateQuote = await quote(a, await record(a), ['receita_cnpj'], 'atualizar');
  f.app.storage.setDemoFailure('alfa', true);
  const late = await a('/consultas', { orcamento_id: lateQuote.data.orcamento_id }, { 'Idempotency-Key': randomUUID() });
  assert.equal(late.status, 202);
  await f.app.idle();

  f.setTime(Date.parse(f.now()) + 91 * 24 * 3600_000);
  f.app.retention();
  await f.app.storage.flush(null, { force: true });
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM demo_acesys_resultados').get().n, 4);
  assert.equal(f.app.db.prepare("SELECT status FROM fila_acesys WHERE id=?").get(`resultado:alfa:${late.data.consulta_id}`).status, 'pendente');

  f.app.storage.setDemoFailure('alfa', false);
  await f.app.storage.flush(null, { force: true });
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM demo_acesys_resultados').get().n, 5);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM demo_acesys_versoes').get().n, 10);
  assert.equal(f.app.storage.status('alfa').pendentes, 0);
  f.app.retention();

  const returning = await f.login('alfa');
  const historical = await returning(`/consultas/${first.id}`);
  assert.equal(historical.status, 200, JSON.stringify(historical.data));
  assert.equal(historical.data.itens.serasa.dados.score, 720);
  assert.equal(historical.data.cadastro.nome, 'MERCADO HORIZONTE LTDA');
  const other = await f.login('beta');
  assert.equal((await other(`/consultas/${first.id}`)).status, 404);
});

test('fechamento mensal agrega empresas, reenvia falhas e registra somente a fatura da Acesys', async (t) => {
  const f = await fixture(t);
  const cfg = configuration(f, 1, (c) => {
    c.produtos.find((p) => p.produto === 'receita_cnpj').franquia_mensal = 1;
    c.faturamento.mensalidade_centavos = 100;
  });
  f.state.remote = cfg;
  assert.equal((await f.app.global.sync()).status, 'ok');
  const a = await f.login('alfa');
  const b = await f.login('beta');
  const admin = await f.login('admin');
  const month = localMonth(f.now());

  const one = await consult(f, a, ['serasa', 'receita_cnpj']);
  assert.equal(one.itens.receita_cnpj.franquia_utilizada, true);
  const two = await consult(f, b, ['serasa']);

  assert.equal((await a('/acesys/painel')).status, 403);
  const partial = await admin('/acesys/faturamento', { mes: month });
  assert.equal(partial.status, 200, JSON.stringify(partial.data));
  assert.equal(f.sent.at(-1).fechado, false);

  const next = addMonths(month, 1);
  f.setTime(monthRange(next)[0]);
  // Refund in the following month.
  const refund = await admin('/acesys/estornos', { empresa_id: 'beta', consulta_id: two.id, motivo: 'Teste de estorno' });
  assert.equal(refund.status, 200, JSON.stringify(refund.data));
  assert.equal((await admin('/acesys/estornos', { empresa_id: 'beta', consulta_id: two.id, motivo: 'Teste' })).data.status, 'duplicado');

  f.state.failErp = true;
  await f.app.global.tick();
  assert.equal(f.app.global.monthRecord(month).status, 'pendente');
  const failed = structuredClone(f.sent.at(-1));
  f.state.failErp = false;
  await f.app.global.flush({ force: true });
  const closed = f.sent.at(-1);
  assert.deepEqual(closed, failed);
  assert.equal(closed.evento_id, `acesys-${month}-r2`);
  assert.equal(closed.fechado, true);
  assert.equal(closed.erp_cliente_id, cfg.erp_cliente_id);
  assert.deepEqual(Object.keys(closed).sort(), ['contrato', 'erp_cliente_id', 'evento_id', 'fechado', 'itens', 'mes', 'revisao', 'tipo']);
  const serasa = closed.itens.find((i) => i.produto === 'serasa');
  assert.deepEqual(serasa, {
    produto: 'serasa', versao_configuracao: 1, fornecedor: 'getbyte',
    quantidade: 2, franquia: 0, quantidade_estornada: 0, custo_centavos: 1580,
  });
  assert.equal(closed.itens.find((i) => i.produto === 'receita_cnpj').franquia, 1);
  const serialized = JSON.stringify(closed);
  for (const privateValue of ['alfa', 'beta', one.id, two.id, 'MERCADO HORIZONTE', f.companies[0].fonte.registros[0].documento]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
  assert.equal(f.app.global.localItems(next).find((i) => i.produto === 'serasa').quantidade_estornada, 1);
  assert.equal(f.app.global.monthRecord(month).dados.calculo.valor_bruto_centavos,
    2764 - Math.round(2764 * 0.15) + 100);

  const before = (await a('/carteira')).data;
  const base = () => ({ contrato: 2, evento_id: randomUUID(), erp_cliente_id: cfg.erp_cliente_id, mes: month, referencia: `global-${month}` });
  const issued = {
    ...base(), tipo: 'cobranca.emitida', erp_titulo_id: 'titulo-1', meio: 'pix',
    vencimento: `${next}-10`, pix_emv: 'pix', linha_digitavel: null, pdf_url: null,
    valor_bruto_centavos: 1000, retencoes: { irrf: 0, csll: 0, pis: 0, cofins: 0, iss: 0, inss: 0 },
    valor_liquido_centavos: 1000,
  };
  assert.equal((await f.erp(issued)).status, 200);
  const paid = {
    ...base(), tipo: 'pagamento.confirmado', pagamento_id: 'pag-1', valor_pago_centavos: 1000,
    modalidade: 'pos_pago', valor_bruto_centavos: 1000, retencoes_centavos: 0, split_payment_centavos: 0,
  };
  assert.equal((await f.erp(paid)).status, 200);
  assert.equal((await f.erp(paid)).data.duplicado, true);
  assert.deepEqual((await a('/carteira')).data.saldo_pre_pago_centavos, before.saldo_pre_pago_centavos);
  const reconciliation = await f.erp({
    contrato: 2, evento_id: randomUUID(), tipo: 'conciliacao.consultar',
    erp_cliente_id: cfg.erp_cliente_id, mes: month,
  });
  assert.deepEqual(reconciliation.data.cobrancas, [{ referencia: `global-${month}`, valor_centavos: 1000, status: 'paga' }]);
  assert.equal(reconciliation.data.consultas, undefined);
  assert.equal((await f.erp({ ...paid, evento_id: randomUUID(), erp_cliente_id: 'outro' })).status, 403);
});

test('Acesys administra recargas dos clientes finais sem enviar dados ao ERP', async (t) => {
  const f = await fixture(t);
  await f.erp(configuration(f));
  const a = await f.login('alfa');
  const admin = await f.login('admin');
  const topup = await a('/carteira/recargas', { valor_centavos: 3000 }, { 'Idempotency-Key': randomUUID() });
  assert.equal(topup.status, 201, JSON.stringify(topup.data));
  assert.equal(topup.data.local, true);
  assert.equal(f.sent.length, 0);
  assert.equal((await a('/faturamento/resumo', { mes: localMonth(f.now()) })).status, 410);

  const payment = { empresa_id: 'alfa', referencia: topup.data.id, pagamento_id: 'recebimento-1' };
  assert.equal((await a('/acesys/pagamentos', payment)).status, 403);
  assert.equal((await admin('/acesys/pagamentos', payment)).status, 200);
  assert.equal((await admin('/acesys/pagamentos', payment)).data.status, 'duplicado');
  assert.equal((await a('/carteira')).data.saldo_pre_pago_centavos, 23000);
});
