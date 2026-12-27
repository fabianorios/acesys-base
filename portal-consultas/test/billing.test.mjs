import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApp, demoConfig } from '../src/app.mjs';
import { demoCompanies, DEMO_PASSWORD } from '../src/demo.mjs';
import { sign, makeCnpj } from '../src/util.mjs';

const secret = 'segredo-exclusivo-para-testes-automatizados-123';
const outbound = 'segredo-separado-portal-para-erp-123456789';

async function fixture(t, extra = {}) {
  let time = Date.parse('2026-12-26T15:00:00.000Z');
  const sent = [];
  let failDelivery = false;
  const app = createApp({ legacyIntegration: true,
    demo: true, delayMs: 0, erpSecret: secret, background: false,
    clock: () => time,
    env: { PORTAL_ERP_URL: 'http://127.0.0.1:1', PORTAL_TO_ERP_SECRET: outbound },
    erpFetch: async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:1/api/integracoes/portal/eventos');
      assert.equal(init.headers['X-Integracao-Assinatura'], sign(outbound, init.headers['X-Integracao-Timestamp'], init.body));
      if (failDelivery) return new Response('{}', { status: 503 });
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    ...extra,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(() => app.close());

  async function login(name = 'alfa') {
    let cookie = '';
    const c = async (path, body, headers = {}) => {
      const res = await fetch(base + '/api/v1' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json', 'x-portal-request': '1' }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
      return { status: res.status, data: await res.json() };
    };
    assert.equal((await c('/auth/login', { email: `${name}@demo.local`, senha: DEMO_PASSWORD })).status, 200);
    return c;
  }
  const companies = demoCompanies();
  async function erp(company, tipo, data = {}) {
    const event = { evento_id: randomUUID(), tipo, erp_cliente_id: companies[company].erp_cliente_id, ...data };
    const raw = JSON.stringify(event);
    const ts = new Date().toISOString();
    const res = await fetch(base + '/api/v1/interno/erp/eventos', {
      method: 'POST',
      headers: { 'x-integracao-timestamp': ts, 'x-integracao-assinatura': sign(secret, ts, raw) },
      body: raw,
    });
    return { status: res.status, data: await res.json(), event };
  }
  let version = 1;
  const versions = [1, 1];
  async function configure(company, changes = {}, billing = {}) {
    versions[company] = Math.max(versions[company] + 1, ++version);
    const d = demoConfig(companies[company]);
    const { evento_id, tipo, erp_cliente_id, ...rest } = d;
    const r = await erp(company, tipo, {
      ...rest, versao: versions[company], vigente_desde: new Date(time).toISOString(),
      ...changes, faturamento: { ...d.faturamento, ...billing },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r;
  }
  async function consult(c, products = ['receita_cnpj'], number = '1532') {
    const found = await c('/cadastros/busca', { tipo: 'numero_cadastro', valor: number });
    assert.equal(found.status, 200, JSON.stringify(found.data));
    const q = await c('/orcamentos', {
      cadastro_id: found.data.resultados[0].cadastro_id, produtos: products,
      modo: 'atualizar', finalidade: 'analise_credito',
    });
    if (q.status !== 201) return q;
    const r = await c('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': randomUUID() });
    if (r.status !== 202) return r;
    await app.idle();
    return c(`/consultas/${r.data.consulta_id}`);
  }
  return {
    app, login, erp, configure, consult, sent,
    setTime(v) { time = Date.parse(v); },
    fail(v) { failDelivery = v; },
  };
}

test('recarga, entrega com repetição, emissão, pagamento, estorno e conciliação', async (t) => {
  const f = await fixture(t);
  const a = await f.login();
  const restricted = await f.login('cadastral');
  assert.equal((await restricted('/carteira/recargas', { valor_centavos: 1000 })).status, 403);
  assert.equal((await restricted('/faturamento')).status, 403);
  assert.equal((await restricted('/carteira/lancamentos')).status, 403);
  assert.equal((await restricted('/me')).data.carteira.restrita, true);
  assert.equal((await a('/carteira/recargas', { valor_centavos: 499 })).status, 400);

  const key = { 'Idempotency-Key': randomUUID() };
  const top = await a('/carteira/recargas', { valor_centavos: 20000, meio: 'pix' }, key);
  assert.equal(top.status, 201, JSON.stringify(top.data));
  const id = top.data.id;
  assert.equal((await a('/carteira/recargas', { valor_centavos: 20000, meio: 'pix' }, key)).data.id, id);
  assert.equal((await a('/carteira/recargas', { valor_centavos: 10000, meio: 'pix' }, key)).status, 409);

  f.fail(true);
  await f.app.billing.flush();
  let row = f.app.db.prepare('SELECT * FROM saida_erp').get();
  assert.equal(row.status, 'pendente');
  assert.equal(row.tentativas, 1);
  f.fail(false);
  await f.app.billing.flush();
  assert.equal(f.sent.length, 0, 'aguarda o intervalo antes de repetir');
  f.setTime('2026-12-26T15:01:00.000Z');
  await f.app.billing.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].tipo, 'recarga.solicitada');
  assert.equal(f.sent[0].recarga_id, id);
  assert.equal(f.sent[0].versao_configuracao, 1);

  const issued = await f.erp(0, 'cobranca.emitida', {
    referencia: id, erp_titulo_id: 'titulo-1', meio: 'pix', vencimento: '2027-01-01',
    pix_emv: 'pix-teste', linha_digitavel: null, pdf_url: 'https://example.com/pix.pdf',
  });
  assert.equal(issued.data.status, 'aplicado');
  assert.equal((await a(`/carteira/recargas/${id}`)).data.emissao.pix_emv, 'pix-teste');
  const b = await f.login('beta');
  assert.equal((await b(`/carteira/recargas/${id}`)).status, 404);

  assert.equal((await f.erp(0, 'pagamento.confirmado', {
    pagamento_id: 'p-errado', valor_pago_centavos: 100, modalidade: 'pre_pago', referencia: id,
  })).status, 409);
  const payment = { pagamento_id: 'p1', valor_pago_centavos: 20000, modalidade: 'pre_pago', referencia: id };
  const paid = await f.erp(0, 'pagamento.confirmado', payment);
  assert.equal(paid.data.status, 'aplicado');
  assert.equal((await a('/carteira')).data.saldo_pre_pago_centavos, 40000);
  assert.equal((await f.erp(0, 'cobranca.cancelada', { referencia: id, motivo: 'teste' })).status, 409);

  const invoice = await f.erp(0, 'nfse.emitida', { referencia: id, numero: '123', valor_centavos: 20000 });
  assert.equal(invoice.status, 200);
  assert.equal((await a('/faturamento')).data.notas_fiscais[0].numero, '123');

  f.app.db.prepare('UPDATE empresas SET saldo=5000 WHERE id=?').run('alfa');
  const refund = await f.erp(0, 'pagamento.estornado', {
    estorno_id: 'e1', pagamento_id: 'p1', referencia: id, valor_centavos: 20000, motivo: 'Devolução',
  });
  assert.equal(refund.data.status, 'aplicado', JSON.stringify(refund.data));
  let w = (await a('/carteira')).data;
  assert.equal(w.saldo_pre_pago_centavos, 0);
  assert.equal(w.divida_estorno_centavos, 15000);
  assert.equal(w.bloqueado, true);
  assert.equal((await f.consult(a)).data.erro.codigo, 'CARTEIRA_BLOQUEADA');

  assert.equal((await f.erp(0, 'divida.regularizada', { regularizacao_id: 'r1', valor_centavos: 15000, motivo: 'Regularizado' })).status, 200);
  w = (await a('/carteira')).data;
  assert.equal(w.bloqueado, false);

  const before = f.app.db.prepare('SELECT COUNT(*) AS n FROM eventos').get().n;
  const rec = await f.erp(0, 'conciliacao.consultar', { mes: '2026-12' });
  assert.equal(rec.data.status, 'ok');
  assert.deepEqual(rec.data.cobrancas, [{
    referencia: id, tipo: 'recarga', valor_centavos: 20000, status: 'estornada',
    pago_centavos: 20000, estornado_centavos: 20000,
  }]);
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM eventos').get().n, before);
  assert.equal(JSON.stringify(rec.data).includes('MERCADO HORIZONTE'), false);
});

test('franquias, limites diários, alertas e documentos não cadastrados', async (t) => {
  const f = await fixture(t);
  const a = await f.login();
  await f.configure(0, {
    franquias: { receita_cnpj: 1 }, limite_diario_centavos: 100,
    alerta_saldo_centavos: 20000, permitir_nao_cadastrados: false,
  });
  const first = await f.consult(a);
  assert.equal(first.data.cobranca.cobrado_centavos, 0);
  assert.equal(first.data.itens.receita_cnpj.franquia_utilizada, true);
  const second = await f.consult(a, ['receita_cnpj', 'sintegra']);
  assert.equal(second.data.cobranca.cobrado_centavos, 100);
  const third = await f.consult(a, ['receita_cnpj']);
  assert.equal(third.status, 402);
  assert.equal(third.data.erro.codigo, 'LIMITE_DIARIO');
  assert.equal((await a('/carteira')).data.alertas[0].tipo, 'saldo_baixo');

  const doc = makeCnpj('998887770001');
  assert.equal((await a('/cadastros/busca', { tipo: 'documento', valor: doc })).data.resultados.length, 0);
  await f.configure(0, { permitir_nao_cadastrados: true });
  const found = await a('/cadastros/busca', { tipo: 'documento', valor: doc, uf: 'SP' });
  assert.equal(found.data.resultados[0].nao_cadastrado, true);
  const id = found.data.resultados[0].cadastro_id;
  const q = await a('/orcamentos', { cadastro_id: id, produtos: ['spc', 'boa_vista', 'quod'], finalidade: 'analise_credito' });
  assert.equal(q.status, 201, JSON.stringify(q.data));
  await f.configure(0, { permitir_nao_cadastrados: false });
  assert.equal((await a('/consultas', { orcamento_id: q.data.orcamento_id }, { 'Idempotency-Key': randomUUID() })).status, 403);

  f.setTime('2026-12-27T03:00:01.000Z');
  assert.equal((await f.consult(a)).data.cobranca.cobrado_centavos, 50);
});

test('fechamento pós-pago automático, pagamento, estornos e resumo mensal', async (t) => {
  const f = await fixture(t);
  await f.configure(1, { mensalidade_centavos: 1000 }, { dia_fechamento: 31, dia_vencimento: 10, nfse: 'consumo' });
  let b = await f.login('beta');
  assert.equal((await b('/carteira/recargas', { valor_centavos: 1000 })).status, 409);
  const c1 = (await f.consult(b, ['serasa'])).data;
  const c2 = (await f.consult(b, ['receita_cnpj'])).data;
  const c3 = (await f.consult(b, ['sintegra'])).data;

  assert.equal((await f.erp(1, 'consulta.estornada', { consulta_id: c3.id, motivo: 'Teste' })).data.status, 'aplicado');
  assert.equal((await f.erp(1, 'consulta.estornada', { consulta_id: c3.id, motivo: 'Teste' })).data.status, 'duplicado');
  assert.equal((await b('/faturamento/fechamentos', { periodo: '2026-12-31' })).status, 409);

  f.setTime('2027-01-01T03:00:00.000Z');
  f.app.billing.tick();
  f.app.billing.tick();
  await f.app.billing.flush();
  const closings = f.sent.filter((e) => e.tipo === 'fechamento.criado');
  assert.equal(closings.length, 1);
  const closing = closings[0];
  assert.equal(closing.periodo, '2026-12-31');
  assert.equal(closing.inicio, '2026-12-01T03:00:00.000Z');
  assert.equal(closing.fim, '2027-01-01T03:00:00.000Z');
  assert.equal(closing.vencimento, '2027-01-10');
  assert.equal(closing.consumo_centavos, 1050);
  assert.equal(closing.mensalidade_centavos, 1000);
  assert.equal(closing.valor_centavos, 2050);
  const summaries = f.sent.filter((e) => e.tipo === 'consumo.resumo');
  assert.equal(summaries.length, 2);

  b = await f.login('beta');
  const duplicate = await b('/faturamento/fechamentos', { periodo: '2026-12-31' });
  assert.equal(duplicate.data.duplicado, true);

  const credit = await f.erp(1, 'consulta.estornada', { consulta_id: c2.id, motivo: 'Crédito' });
  assert.equal(credit.data.destino, 'proximo_fechamento');

  const pay = await f.erp(1, 'pagamento.confirmado', {
    pagamento_id: 'post-1', valor_pago_centavos: 2050, modalidade: 'pos_pago', referencia: closing.fechamento_id,
  });
  assert.equal(pay.data.status, 'aplicado', JSON.stringify(pay.data));
  assert.equal((await b('/carteira')).data.pospago_usado_centavos, 0);

  const refund = await f.erp(1, 'pagamento.estornado', {
    estorno_id: 'post-e1', pagamento_id: 'post-1', referencia: closing.fechamento_id,
    valor_centavos: 2050, motivo: 'Devolução',
  });
  assert.equal(refund.data.status, 'aplicado');
  assert.equal((await b('/carteira')).data.pospago_usado_centavos, 2050);

  // A paid consultation refund returns prepaid credit.
  const c4 = (await f.consult(b, ['receita_cnpj'])).data;
  f.setTime('2027-02-01T03:00:00.000Z');
  b = await f.login('beta');
  const jan = await b('/faturamento/fechamentos', { periodo: '2027-01-31' });
  assert.equal(jan.status, 200, JSON.stringify(jan.data));
  assert.equal(jan.data.fechamento.credito_centavos, 50);
  assert.equal(jan.data.fechamento.valor_centavos, 1000);
  assert.equal((await f.erp(1, 'pagamento.confirmado', {
    pagamento_id: 'post-2', valor_pago_centavos: 1000, modalidade: 'pos_pago', referencia: jan.data.fechamento.id,
  })).status, 200);
  const paidRefund = await f.erp(1, 'consulta.estornada', { consulta_id: c4.id, motivo: 'Pago' });
  assert.equal(paidRefund.data.destino, 'saldo_pre_pago');
  assert.equal((await b('/carteira')).data.saldo_pre_pago_centavos, 50);
  assert.ok(c1.id);

  const rec = await f.erp(1, 'conciliacao.consultar', { mes: '2027-01' });
  assert.equal(rec.data.cobrancas.length, 1);
  assert.equal(rec.data.consultas.length, 1);
  const manual = await b('/faturamento/resumo', { mes: '2026-12' });
  assert.equal(manual.status, 200);
  assert.equal(manual.data.resumo.consumido_centavos, 1100);
});

test('mensalidade pré-paga não credita saldo e cancelamento preserva dívida pós-paga', async (t) => {
  const f = await fixture(t);
  await f.configure(0, { mensalidade_centavos: 700 });
  let a = await f.login();
  let b = await f.login('beta');
  await f.consult(b, ['serasa']);
  f.setTime('2027-01-02T12:00:00.000Z');
  f.app.billing.tick();
  a = await f.login();
  b = await f.login('beta');
  const fee = (await a('/faturamento')).data.cobrancas[0];
  assert.equal(fee.valor_centavos, 700);
  assert.equal(fee.consumo_centavos, 0);
  const before = (await a('/carteira')).data.saldo_pre_pago_centavos;
  assert.equal((await f.erp(0, 'pagamento.confirmado', {
    pagamento_id: 'fee', valor_pago_centavos: 700, modalidade: 'pre_pago', referencia: fee.id,
  })).status, 200);
  assert.equal((await a('/carteira')).data.saldo_pre_pago_centavos, before);
  await f.erp(0, 'pagamento.estornado', {
    estorno_id: 'fee-e', pagamento_id: 'fee', referencia: fee.id, valor_centavos: 700, motivo: 'Devolução',
  });
  assert.equal((await a('/carteira')).data.bloqueado, true);

  const post = (await b('/faturamento')).data.cobrancas[0];
  assert.equal((await f.erp(1, 'cobranca.cancelada', { referencia: post.id, motivo: 'Cancelado' })).status, 200);
  assert.equal((await b('/carteira')).data.pospago_usado_centavos, 1000);
});

test('preço padrão e meio de pagamento definidos pelo ERP', async (t) => {
  const f = await fixture(t);
  const a = await f.login();
  await f.configure(0, { produtos: [{ produto: 'quod', preco_centavos: 350, usar_preco_padrao: true }] });
  const q = await f.consult(a, ['quod']);
  assert.equal(q.data.cobranca.cobrado_centavos, 350);

  const wrong = await a('/carteira/recargas', { valor_centavos: 1000, meio: 'boleto' });
  assert.equal(wrong.status, 409);
  assert.equal((await a('/faturamento')).data.cobrancas.length, 0);
  const top = await a('/carteira/recargas', { valor_centavos: 1000 });
  assert.equal(top.status, 201);
  assert.equal(top.data.meio, 'pix');
  assert.equal((await a('/demo/cobranca', { acao: 'pagar', referencia: top.data.id })).status, 409);
  assert.equal((await a('/demo/erp', { acao: 'creditar' })).status, 409);
  assert.equal((await a('/demo/documentos', { permitir: true })).status, 409);

  assert.equal((await f.erp(0, 'nfse.emitida', { referencia: top.data.id, numero: '900', valor_centavos: 1000 })).status, 200);
  assert.equal((await f.erp(0, 'nfse.cancelada', { referencia: top.data.id, numero: '900' })).status, 200);
  const rec = await f.erp(0, 'conciliacao.consultar', { mes: '2026-12' });
  assert.equal(rec.data.resumo.consumido_pre_pago_centavos, 350);
  assert.equal(rec.data.carteira.divida_estorno_centavos, 0);
});

test('resumo líquido pré-pago, dívida de estorno e cancelamento de NFS-e', async (t) => {
  const f = await fixture(t);
  const a = await f.login();
  const b = await f.login('beta');
  const c1 = (await f.consult(a, ['receita_cnpj'])).data;
  await f.consult(a, ['sintegra']);
  await f.consult(b, ['serasa']);
  let rec = await f.erp(0, 'conciliacao.consultar', { mes: '2026-12' });
  assert.equal(rec.data.resumo.consumido_pre_pago_centavos, 100);
  assert.equal(rec.data.carteira.divida_estorno_centavos, 0);

  await f.erp(0, 'consulta.estornada', { consulta_id: c1.id, motivo: 'Teste' });
  const manual = await a('/faturamento/resumo', { mes: '2026-12' });
  assert.equal(manual.data.resumo.consumido_pre_pago_centavos, 50);
  await f.app.billing.flush();
  assert.equal(f.sent.find((e) => e.tipo === 'consumo.resumo').consumido_pre_pago_centavos, 50);
  rec = await f.erp(0, 'conciliacao.consultar', { mes: '2026-12' });
  assert.equal(rec.data.resumo.consumido_pre_pago_centavos, 50);
  assert.equal((await f.erp(1, 'conciliacao.consultar', { mes: '2026-12' })).data.resumo.consumido_pre_pago_centavos, 0);

  const invoice = { referencia: 'resumo-2026-12', numero: '900', valor_centavos: 50 };
  assert.equal((await f.erp(0, 'nfse.emitida', invoice)).status, 200);
  const cancel = { referencia: invoice.referencia, numero: invoice.numero };
  assert.equal((await f.erp(1, 'nfse.cancelada', cancel)).status, 404);
  const cancelled = await f.erp(0, 'nfse.cancelada', cancel);
  assert.equal(cancelled.data.status, 'aplicado');
  assert.equal((await a('/faturamento')).data.notas_fiscais[0].status, 'cancelada');
});
