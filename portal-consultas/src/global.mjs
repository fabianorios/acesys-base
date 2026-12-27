import { randomUUID } from 'node:crypto';
import { PRODUCTS } from './providers.mjs';
import { fail, isMoney, isObject, sha256, sign } from './util.mjs';
import { addMonths, localDay, localMonth, monthRange, validDay, validMonth } from './time.mjs';

const regimes = ['lucro_presumido', 'lucro_real', 'simples_iii', 'simples_v', 'simples_iii_hibrido', 'simples_v_hibrido'];
const unified = (r) => r === 'simples_iii' || r === 'simples_v';
const regular = (r) => ['lucro_presumido', 'lucro_real', 'simples_iii_hibrido', 'simples_v_hibrido'].includes(r);

const validString = (v, max = 200) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const productCode = (v) => typeof v === 'string' && /^[a-z][a-z0-9_]{0,49}$/.test(v);
const providerCode = (v) => typeof v === 'string' && /^[a-z][a-z0-9_]{0,49}$/.test(v);
const cost = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1_000_000_000 &&
  Math.abs(v * 10000 - Math.round(v * 10000)) < 0.0001;
const round4 = (v) => Math.round(Number(v) * 10000) / 10000;

function check(condition, message = 'Configuração global inválida.') {
  if (!condition) fail(400, 'ENTRADA_INVALIDA', message);
}
function keys(obj, allowed, label) {
  check(isObject(obj), `${label} inválido.`);
  const unknown = Object.keys(obj).filter((k) => !allowed.includes(k));
  check(!unknown.length, `${label}: campos não suportados: ${unknown.join(', ')}.`);
}
function date(value) {
  check(typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value)), 'Data inválida. Use ISO 8601 com fuso horário.');
  return new Date(value).toISOString();
}
const nullableMoney = (v) => v == null || isMoney(v);

export function productComplete(p) {
  return Boolean(p && p.ativo === true && providerCode(p.fornecedor) &&
    cost(p.custo_centavos) && isMoney(p.preco_centavos) &&
    typeof p.participacao_acesys_percentual === 'number' &&
    Number.isFinite(p.participacao_acesys_percentual) &&
    p.participacao_acesys_percentual >= 0 && p.participacao_acesys_percentual <= 100);
}

export function validateGlobal(e) {
  keys(e, [
    'evento_id', 'tipo', 'contrato', 'versao', 'vigente_desde', 'ativo', 'erp_cliente_id',
    'pagador', 'permitir_nao_cadastrados', 'limite_mensal_centavos',
    'limite_diario_centavos', 'alerta_saldo_centavos', 'produtos', 'faturamento', 'vigencias_fiscais',
  ], 'Configuração global');
  check(e.tipo === 'global.configuracao_alterada' && e.contrato === 2);
  check(validString(e.evento_id, 120) && validString(e.erp_cliente_id, 120));
  check(Number.isSafeInteger(e.versao) && e.versao >= 1 && typeof e.ativo === 'boolean');
  const vigente = date(e.vigente_desde);
  check(isObject(e.pagador) && e.pagador.erp_cliente_id === e.erp_cliente_id, 'Pagador da configuração global inválido.');
  check(e.permitir_nao_cadastrados === undefined || typeof e.permitir_nao_cadastrados === 'boolean');
  for (const k of ['limite_mensal_centavos', 'limite_diario_centavos', 'alerta_saldo_centavos']) {
    check(nullableMoney(e[k]), `${k} inválido.`);
  }
  check(Array.isArray(e.produtos) && e.produtos.length <= 500, 'Lista de produtos inválida.');
  const seen = new Set();
  const produtos = e.produtos.map((p) => {
    keys(p, [
      'produto', 'nome', 'ativo', 'fornecedor', 'fornecedor_alternativo',
      'custo_centavos', 'custo_alternativo_centavos', 'preco_centavos', 'participacao_acesys_percentual',
      'valor_acesys_centavos', 'valor_ahr_centavos', 'franquia_mensal',
      'limite_mensal_centavos', 'fiscal',
    ], 'Produto');
    check(productCode(p.produto) && !seen.has(p.produto), 'Produto inválido ou duplicado.');
    seen.add(p.produto);
    check(typeof p.ativo === 'boolean', 'Ativação do produto inválida.');
    check(nullableMoney(p.limite_mensal_centavos), 'Limite mensal do produto inválido.');
    check(p.franquia_mensal == null || (Number.isSafeInteger(p.franquia_mensal) && p.franquia_mensal >= 0 && p.franquia_mensal <= 1_000_000_000),
      'Franquia inválida.');
    check(p.fiscal == null || isObject(p.fiscal), 'Dados fiscais inválidos.');
    check(p.custo_alternativo_centavos == null || cost(p.custo_alternativo_centavos), 'Custo do fornecedor alternativo inválido.');
    check(!['__proto__', 'constructor', 'prototype'].includes(p.produto), 'Produto inválido.');
    if (p.fornecedor_alternativo != null) {
      check(providerCode(p.fornecedor_alternativo) && p.fornecedor_alternativo !== p.fornecedor,
        'Fornecedor alternativo inválido.');
    }
    // Incomplete services remain disabled; they never inherit local prices or providers.
    if (!productComplete(p)) return { ...p, ativo: false };
    const share = p.preco_centavos * p.participacao_acesys_percentual / 100;
    for (const [field, expected] of [['valor_acesys_centavos', share], ['valor_ahr_centavos', p.preco_centavos - share]]) {
      if (p[field] != null) {
        check(typeof p[field] === 'number' && Number.isFinite(p[field]) && Math.abs(p[field] - expected) <= 0.01,
          'Divisão de valores diferente da participação da Acesys.');
      }
    }
    return { ...p };
  });
  if (e.vigencias_fiscais !== undefined) {
    check(Array.isArray(e.vigencias_fiscais) && e.vigencias_fiscais.length <= 500, 'Vigências fiscais inválidas.');
    let previous = null;
    for (const v of e.vigencias_fiscais) {
      keys(v, ['inicio', 'regime_ahr', 'regime_acesys', 'cbs_efetivo', 'cbs_percentual', 'ibs_percentual'], 'Vigência fiscal');
      check(typeof v.inicio === 'string' && validDay(v.inicio) && (previous === null || v.inicio > previous),
        'As vigências fiscais devem ter datas válidas, únicas e em ordem crescente.');
      previous = v.inicio;
      for (const k of ['regime_ahr', 'regime_acesys']) {
        check(v[k] === null || regimes.includes(v[k]), `Vigência fiscal: ${k} inválido.`);
      }
      check(typeof v.cbs_efetivo === 'boolean', 'Vigência fiscal: cbs_efetivo inválido.');
      for (const k of ['cbs_percentual', 'ibs_percentual']) {
        check(typeof v[k] === 'number' && Number.isFinite(v[k]) && v[k] >= 0 && v[k] <= 100,
          `Vigência fiscal: ${k} inválido.`);
      }
    }
  }
  const b = e.faturamento;
  keys(b, ['modalidade', 'periodicidade', 'meio', 'dia_vencimento', 'mensalidade_centavos'], 'Faturamento');
  check(b.modalidade === 'pos_pago' && (b.periodicidade ?? 'mensal') === 'mensal' && ['pix', 'boleto'].includes(b.meio),
    'O faturamento da AHR à Acesys deve ser mensal e pós-pago.');
  check(b.dia_vencimento == null || (Number.isInteger(b.dia_vencimento) && b.dia_vencimento >= 1 && b.dia_vencimento <= 31));
  check(nullableMoney(b.mensalidade_centavos), 'Mensalidade inválida.');
  return { ...e, vigente_desde: vigente, produtos };
}

export function validateLocalBilling(b, companyId) {
  if (b === undefined) return;
  keys(b, ['modalidade', 'meio', 'limite_credito_centavos', 'dia_vencimento'], `Cobrança local de ${companyId}`);
  check(['pre_pago', 'pos_pago'].includes(b.modalidade), 'Modalidade de cobrança local inválida.');
  check(b.meio === undefined || ['pix', 'boleto'].includes(b.meio), 'Meio de cobrança local inválido.');
  check(b.limite_credito_centavos == null || isMoney(b.limite_credito_centavos), 'Limite de crédito local inválido.');
  check(b.dia_vencimento === undefined || (Number.isInteger(b.dia_vencimento) && b.dia_vencimento >= 1 && b.dia_vencimento <= 31));
}

export function fiscalPeriod(g, instant) {
  const day = localDay(instant);
  let selected = null;
  for (const p of g?.vigencias_fiscais ?? []) {
    if (p.inicio <= day && (!selected || p.inicio > selected.inicio)) selected = p;
  }
  return selected;
}

// The ERP sends product fiscal data for the start of the configuration version.
// Later periods change taxation without creating a new price version.
export function fiscalFor(g, p, instant) {
  const original = p.fiscal;
  const current = fiscalPeriod(g, instant);
  if (!original || !current) return original ? structuredClone(original) : null;
  const initial = fiscalPeriod(g, g.vigente_desde);
  const result = {
    ...structuredClone(original),
    vigencia_inicio: current.inicio,
    regime_ahr: current.regime_ahr,
    regime_acesys: current.regime_acesys,
    cbs_efetivo: current.cbs_efetivo,
  };
  if (initial && initial.inicio === current.inicio) return result;

  let reduction = 1;
  for (const k of ['cbs_percentual', 'ibs_percentual']) {
    if (initial && initial[k] > 0 && typeof original[k] === 'number') {
      reduction = Math.max(0, Math.min(1, original[k] / initial[k]));
      break;
    }
  }
  result.cbs_percentual = Number((current.cbs_percentual * reduction).toFixed(4));
  result.ibs_percentual = Number((current.ibs_percentual * reduction).toFixed(4));

  const price = p.preco_centavos;
  const ahr = typeof price === 'number' && typeof p.participacao_acesys_percentual === 'number'
    ? price * (1 - p.participacao_acesys_percentual / 100) : null;
  const oldRate = ((original.cbs_percentual ?? 0) + (original.ibs_percentual ?? 0)) / 100;
  const newRate = (result.cbs_percentual + result.ibs_percentual) / 100;
  const factor = (value, credit, rate) => {
    if (typeof value !== 'number' || value <= 0 || typeof credit !== 'number' ||
        credit <= 0 || credit >= value || rate <= 0) return null;
    return Math.max(0, Math.min(1, (credit / (value - credit)) / rate));
  };
  const endFactor = initial && regular(initial.regime_acesys)
    ? factor(price, original.credito_cliente_final_estimado_centavos, oldRate) : null;
  const ahrFactor = factor(ahr, original.credito_acesys_estimado_centavos, oldRate);
  const estimate = (value, known) => {
    if (typeof value !== 'number') return null;
    if (newRate === 0) return 0;
    // Without a previous credit, the ISS factor is unknown to the portal.
    if (known === null) return null;
    const t = newRate * known;
    return value * t / (1 + t);
  };

  if (!current.cbs_efetivo || !current.regime_acesys) {
    result.credito_cliente_final_estimado_centavos = typeof price === 'number' ? 0 : null;
  } else if (regular(current.regime_acesys)) {
    const v = estimate(price, endFactor ?? ahrFactor);
    result.credito_cliente_final_estimado_centavos = v === null ? null : Math.round(v * 100) / 100;
  } else if (initial && initial.cbs_efetivo && initial.regime_acesys === current.regime_acesys) {
    result.credito_cliente_final_estimado_centavos = original.credito_cliente_final_estimado_centavos ?? null;
  } else {
    // The ERP does not send the simplified-regime credit percentages.
    result.credito_cliente_final_estimado_centavos = null;
  }

  if (!current.regime_ahr) {
    result.credito_acesys_estimado_centavos = null;
  } else if (!current.cbs_efetivo || !regular(current.regime_acesys) || unified(current.regime_ahr)) {
    result.credito_acesys_estimado_centavos = typeof price === 'number' ? 0 : null;
  } else {
    const v = estimate(ahr, ahrFactor ?? endFactor);
    result.credito_acesys_estimado_centavos = v === null ? null : Math.round(v);
  }
  return result;
}

export function demoGlobal() {
  const costs = {
    receita_cnpj_base: ['minhareceita', 0], receita_cnpj: ['bigdatacorp', 4],
    receita_cpf: ['bigdatacorp', 6], sintegra: ['bigdatacorp', 10],
    serasa: ['getbyte', 790], protestos: ['directdata', 350],
    spc: ['apibrasil', 1380], boa_vista: ['bigdatacorp', 1302], quod: ['getbyte', 290],
  };
  const payer = '0b8e6c1a-3f4d-4a2b-8c7d-9e0f1a2b3c4d';
  return {
    evento_id: 'demo-global-inicial',
    tipo: 'global.configuracao_alterada',
    contrato: 2, versao: 1,
    vigente_desde: '2026-01-01T00:00:00.000Z',
    ativo: true, erp_cliente_id: payer,
    pagador: { erp_cliente_id: payer, nome: 'Acesys', documento: null, email: null, regime: null },
    permitir_nao_cadastrados: false,
    limite_mensal_centavos: 100000, limite_diario_centavos: null, alerta_saldo_centavos: 2000,
    produtos: Object.entries(PRODUCTS).map(([produto, p]) => {
      const price = produto === 'serasa' ? 1382 : p.preco;
      // One service starts unconfigured in the demo to show that it is disabled.
      if (produto === 'boa_vista') {
        return {
          produto, nome: p.nome, ativo: false, fornecedor: null, fornecedor_alternativo: null,
          custo_centavos: null, preco_centavos: null, participacao_acesys_percentual: 15,
          franquia_mensal: 0, limite_mensal_centavos: null, fiscal: null,
        };
      }
      return {
        produto, nome: p.nome, ativo: true,
        fornecedor: costs[produto][0], fornecedor_alternativo: null,
        custo_centavos: costs[produto][1], preco_centavos: price,
        participacao_acesys_percentual: 15,
        valor_acesys_centavos: price * 0.15,
        valor_ahr_centavos: price * 0.85,
        franquia_mensal: 0, limite_mensal_centavos: null,
        fiscal: {
          classificacao: p.credito ? 'credito' : 'cadastral',
          codigo_tributacao_nacional: '170101', codigo_nbs: null,
          cbs_percentual: 10.4, ibs_percentual: 0.1,
          credito_acesys_estimado_centavos: null,
          credito_cliente_final_estimado_centavos: null,
          credito_estimado: true,
        },
      };
    }),
    faturamento: { modalidade: 'pos_pago', periodicidade: 'mensal', meio: 'pix', dia_vencimento: 10, mensalidade_centavos: 0 },
  };
}

export function initGlobal(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS configuracoes_globais (
      versao INTEGER PRIMARY KEY, vigente_desde TEXT NOT NULL, dados TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS eventos_globais (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL, resposta TEXT NOT NULL, criado TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS faturamento_acesys (
      mes TEXT PRIMARY KEY, revisao INTEGER NOT NULL, fechado INTEGER NOT NULL,
      status TEXT NOT NULL, dados TEXT NOT NULL, tentativas INTEGER NOT NULL DEFAULT 0,
      proxima INTEGER NOT NULL DEFAULT 0, erro TEXT, criado TEXT NOT NULL, enviado TEXT
    );
    CREATE TABLE IF NOT EXISTS cobrancas_acesys (
      referencia TEXT PRIMARY KEY, mes TEXT NOT NULL, status TEXT NOT NULL, dados TEXT NOT NULL
    );
  `);
}

export function createGlobal(ctx) {
  const { one, all, run, transaction, vault, env, demo, now, companies } = ctx;
  const erpUrl = env.PORTAL_ERP_URL ? String(env.PORTAL_ERP_URL).replace(/\/+$/, '') : null;
  const secret = env.PORTAL_TO_ERP_SECRET || ctx.erpSecret;
  const fetchImpl = ctx.fetch ?? globalThis.fetch;
  let flushing = null;
  let syncing = null;
  let closing = null;
  let closed = false;

  const decode = (row) => row ? vault.unpack(row.dados, 'configuracoes_globais') : null;
  function at(instant = now()) {
    return decode(one(`SELECT dados FROM configuracoes_globais WHERE vigente_desde<=?
      ORDER BY vigente_desde DESC, versao DESC LIMIT 1`, instant));
  }
  function version(v) {
    return decode(one('SELECT dados FROM configuracoes_globais WHERE versao=?', v));
  }
  function latest() {
    return decode(one('SELECT dados FROM configuracoes_globais ORDER BY versao DESC LIMIT 1'));
  }
  function payer() {
    return one("SELECT valor FROM meta WHERE chave='acesys_pagador'")?.valor ?? env.PORTAL_ERP_ACESYS_ID ?? null;
  }
  function future() {
    return all('SELECT dados FROM configuracoes_globais WHERE vigente_desde>? ORDER BY vigente_desde,versao', now()).map(decode);
  }

  function save(e) {
    const config = validateGlobal(e);
    const currentPayer = payer();
    if (currentPayer && currentPayer !== config.erp_cliente_id) {
      fail(403, 'PAGADOR_DIVERGENTE', 'O pagador informado não corresponde à Acesys vinculada a este portal.');
    }
    const previous = version(config.versao);
    if (previous) {
      const canonical = (v) => Array.isArray(v) ? v.map(canonical)
        : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v;
      const strip = (x) => { const { evento_id, ...rest } = x; return JSON.stringify(canonical(rest)); };
      if (strip(previous) !== strip(config)) {
        fail(409, 'VERSAO_CONFLITANTE', 'Esta versão da configuração global já existe com outro conteúdo.');
      }
      return { status: config.vigente_desde > now() ? 'agendado' : 'aplicado', versao: config.versao };
    }
    run('INSERT INTO configuracoes_globais(versao,vigente_desde,dados) VALUES(?,?,?)',
      config.versao, config.vigente_desde, vault.pack(config, 'configuracoes_globais'));
    run("INSERT OR IGNORE INTO meta(chave,valor) VALUES('acesys_pagador',?)", config.erp_cliente_id);
    const startMonth = localMonth(config.vigente_desde > now() ? config.vigente_desde : now());
    run(`INSERT INTO meta(chave,valor) VALUES('faturamento_global_inicio',?)
      ON CONFLICT(chave) DO UPDATE SET valor=CASE WHEN excluded.valor < meta.valor THEN excluded.valor ELSE meta.valor END`,
    startMonth);
    // Legacy per-customer events must never create charges for end customers.
    run("UPDATE saida_erp SET status='cancelado',erro='INTEGRACAO_ANTERIOR' WHERE status IN ('pendente','conflito')");
    return { status: config.vigente_desde > now() ? 'agendado' : 'aplicado', versao: config.versao };
  }

  function effective(cid, g = at(), instant = now()) {
    if (!g) return null;
    const company = companies.get(cid);
    const legacyRow = one(
      'SELECT dados FROM configuracoes WHERE empresa_id=? AND vigente_desde<=? ORDER BY versao DESC LIMIT 1',
      cid, now(),
    );
    const legacy = legacyRow ? JSON.parse(legacyRow.dados) : null;
    // Every end customer is billed monthly by Acesys in the global model.
    // Previous prepaid settings remain stored for history and no longer control new consultations.
    const local = company?.cobranca_local ?? legacy?.faturamento ?? {};
    // Only an explicit local credit limit adds to the global spending limits.
    const configuredLocal = company?.cobranca_local;
    const creditLimit = configuredLocal?.modalidade === 'pos_pago' && configuredLocal.limite_credito_centavos != null
      ? configuredLocal.limite_credito_centavos : null;
    const period = fiscalPeriod(g, instant);

    const produtos = g.produtos.filter((p) => productComplete(p) && ctx.supports(p)).map((p) => {
      const fiscal = fiscalFor(g, p, instant);
      return {
        produto: p.produto,
        ...(p.nome ? { nome: p.nome } : {}),
        preco_centavos: p.preco_centavos,
        fornecedor: p.fornecedor,
        fornecedor_alternativo: p.fornecedor_alternativo ?? null,
        custo_centavos: p.custo_centavos,
        ...(Object.hasOwn(p, 'custo_alternativo_centavos') ? { custo_alternativo_centavos: p.custo_alternativo_centavos } : {}),
        participacao_acesys_percentual: p.participacao_acesys_percentual,
        limite_mensal_centavos: p.limite_mensal_centavos ?? null,
        credito_estimado_centavos: fiscal?.credito_cliente_final_estimado_centavos ?? null,
        ...(fiscal ? { fiscal } : {}),
      };
    });
    return {
      contrato: 2,
      versao: g.versao,
      vigente_desde: g.vigente_desde,
      ativo: g.ativo,
      produtos,
      limite_mensal_centavos: g.limite_mensal_centavos ?? null,
      limite_diario_centavos: g.limite_diario_centavos ?? null,
      alerta_saldo_centavos: g.alerta_saldo_centavos ?? null,
      permitir_nao_cadastrados: Boolean(g.permitir_nao_cadastrados),
      franquias: Object.fromEntries(produtos.map((p) => [
        p.produto, g.produtos.find((x) => x.produto === p.produto)?.franquia_mensal ?? 0,
      ]).filter(([, n]) => n > 0)),
      mensalidade_centavos: 0,
      ...(period ? { vigencia_fiscal: { ...period } } : {}),
      faturamento: {
        modalidade: 'pos_pago',
        periodicidade: 'mensal',
        meio: local.meio ?? 'pix',
        limite_credito_centavos: creditLimit,
        dia_vencimento: local.dia_vencimento ?? 10,
      },
    };
  }

  async function post(payload) {
    const body = JSON.stringify(payload);
    const timestamp = new Date().toISOString();
    return fetchImpl(`${erpUrl}/api/integracoes/portal/eventos`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Integracao-Timestamp': timestamp,
        'X-Integracao-Assinatura': sign(secret, timestamp, body),
      },
      body, redirect: 'error',
      signal: AbortSignal.timeout(Number(env.PORTAL_ERP_TIMEOUT_MS ?? 10000)),
    });
  }

  async function sync() {
    if (!erpUrl || closed) return { status: 'desativado' };
    if (syncing) return syncing;
    syncing = (async () => {
      try {
        const response = await post({ evento_id: randomUUID(), tipo: 'configuracao.consultar', contrato: 2 });
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => {});
          throw new Error(`HTTP_${response.status}`);
        }
        const data = await response.json();
        if (data?.ok !== true || !Array.isArray(data.agendadas ?? [])) throw new Error('RESPOSTA_INVALIDA');
        const configs = [...(data.configuracao ? [data.configuracao] : []), ...(data.agendadas ?? [])];
        transaction(() => {
          for (const c of configs) save(c);
          run("INSERT INTO meta(chave,valor) VALUES('sincronizacao_global',?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor", now());
        });
        return { status: 'ok' };
      } catch {
        return { status: 'indisponivel' };
      }
    })();
    try { return await syncing; } finally { syncing = null; }
  }

  function aggregate(rows) {
    const map = new Map();
    for (const r of rows) {
      const key = JSON.stringify([r.produto, Number(r.versao_configuracao), r.fornecedor]);
      const item = map.get(key) ?? {
        produto: r.produto, versao_configuracao: Number(r.versao_configuracao), fornecedor: r.fornecedor,
        quantidade: 0, franquia: 0, quantidade_estornada: 0, custo_centavos: 0,
      };
      item.quantidade += Number(r.quantidade);
      item.franquia += Number(r.franquia);
      item.quantidade_estornada += Number(r.quantidade_estornada);
      item.custo_centavos = round4(item.custo_centavos + Number(r.custo_centavos));
      map.set(key, item);
    }
    return [...map.values()].sort((a, b) =>
      a.produto.localeCompare(b.produto) || a.versao_configuracao - b.versao_configuracao || a.fornecedor.localeCompare(b.fornecedor));
  }

  function localItems(month) {
    validMonth(month);
    return aggregate(all(`SELECT produto,versao AS versao_configuracao,fornecedor,
      SUM(quantidade) AS quantidade,SUM(franquia) AS franquia,
      SUM(estornada) AS quantidade_estornada,SUM(custo) AS custo_centavos
      FROM consumo_agregado WHERE mes=? GROUP BY produto,versao,fornecedor`, month));
  }

  function calculate(items, month) {
    const groups = new Map();
    for (const i of items) {
      const key = JSON.stringify([i.produto, i.versao_configuracao]);
      const g = groups.get(key) ?? { produto: i.produto, versao: i.versao_configuracao, quantidade: 0, estornada: 0 };
      g.quantidade += i.quantidade;
      g.estornada += i.quantidade_estornada;
      groups.set(key, g);
    }
    let sales = 0;
    let share = 0;
    for (const g of groups.values()) {
      const p = version(g.versao)?.produtos.find((x) => x.produto === g.produto);
      if (!p || !isMoney(p.preco_centavos)) throw new Error('Versão de preço ausente.');
      const sold = g.quantidade * p.preco_centavos;
      const refunded = g.estornada * p.preco_centavos;
      sales += sold - refunded;
      share += Math.round(sold * p.participacao_acesys_percentual / 100) -
        Math.round(refunded * p.participacao_acesys_percentual / 100);
    }
    const end = new Date(Date.parse(monthRange(month)[1]) - 1).toISOString();
    const monthly = at(end)?.faturamento?.mensalidade_centavos ?? 0;
    return {
      vendas_centavos: sales,
      participacao_acesys_centavos: share,
      mensalidade_centavos: monthly,
      valor_bruto_centavos: sales - share + monthly,
    };
  }

  function monthRecord(month) {
    const row = one('SELECT * FROM faturamento_acesys WHERE mes=?', month);
    return row ? { ...row, dados: vault.unpack(row.dados, 'faturamento_acesys') } : null;
  }

  function saveCharge(c) {
    run(`INSERT INTO cobrancas_acesys(referencia,mes,status,dados) VALUES(?,?,?,?)
      ON CONFLICT(referencia) DO UPDATE SET status=excluded.status,dados=excluded.dados`,
    c.referencia, c.mes, c.status, vault.pack(c, 'cobrancas_acesys'));
  }
  function charge(ref) {
    const row = one('SELECT dados FROM cobrancas_acesys WHERE referencia=?', ref);
    return row ? vault.unpack(row.dados, 'cobrancas_acesys') : null;
  }
  function charges() {
    return all('SELECT dados FROM cobrancas_acesys ORDER BY mes DESC,referencia DESC')
      .map((r) => vault.unpack(r.dados, 'cobrancas_acesys'));
  }

  let preparing = Promise.resolve();
  function prepare(month, opts = {}) {
    const task = preparing.catch(() => {}).then(() => prepareMonth(month, opts));
    preparing = task;
    return task;
  }

  function canReopen(month) {
    const r = monthRecord(month);
    if (!r?.fechado || r.status !== 'enviado') return false;
    const list = charges().filter((c) => c.mes === month);
    return list.length > 0 && list.every((c) => c.status === 'cancelada');
  }

  async function prepareMonth(month, { final = true, reopen = false } = {}) {
    validMonth(month);
    const current = localMonth(now());
    if (month > current) fail(400, 'ENTRADA_INVALIDA', 'Não é possível enviar o consumo de um mês futuro.');
    if (final && month >= current) fail(409, 'PERIODO_ABERTO', 'Somente meses encerrados podem ser fechados.');
    if (!final && month < current) fail(409, 'PERIODO_ENCERRADO', 'Este mês já terminou. Faça o fechamento mensal.');
    const previous = monthRecord(month);
    if (reopen && !canReopen(month)) {
      fail(409, 'MES_FECHADO', 'Uma nova revisão só pode ser enviada depois do cancelamento da cobrança mensal.');
    }
    if (previous?.fechado && !reopen) return { duplicado: true, mes: month, status: previous.status };
    if (!payer()) fail(409, 'SEM_CONFIGURACAO', 'Aguardando a configuração global do ERP AHR.');

    const storage = ctx.storage();
    await storage.flush(null, { force: true });
    if (storage.pendingForMonth(month)) {
      fail(409, 'ARMAZENAMENTO_PENDENTE', 'Há gravações pendentes no Acesys para este mês. O faturamento aguardará a conclusão.');
    }
    const [, end] = monthRange(month);
    if (final) {
      const processing = all('SELECT dados FROM consultas WHERE criado<?', end)
        .map((r) => vault.unpack(r.dados, 'consultas'))
        .some((c) => c.status === 'em_processamento' && c.contrato === 2);
      if (processing) fail(409, 'CONSULTA_EM_PROCESSAMENTO', 'Há consultas em processamento neste período.');
    }

    const companyMonths = all('SELECT empresa_id,revisao FROM meses_acesys WHERE mes=? ORDER BY empresa_id', month);
    const rows = [];
    for (const m of companyMonths) {
      const company = companies.get(m.empresa_id);
      if (!company) fail(409, 'EMPRESA_AUSENTE', 'Uma empresa com consumo neste mês não está mais configurada no portal.');
      let stored;
      try { stored = await storage.readMonth(company, month); }
      catch { fail(503, 'ARMAZENAMENTO_INDISPONIVEL', 'Não foi possível ler o consumo mensal no Acesys.'); }
      if (stored.some((r) => r.revisao !== Number(m.revisao)) ||
          JSON.stringify(aggregate(stored)) !== JSON.stringify(aggregate(storage.localMonthRows(company.id, month).map((r) => ({
            produto: r.produto, versao_configuracao: Number(r.versao), fornecedor: r.fornecedor,
            quantidade: Number(r.quantidade), franquia: Number(r.franquia),
            quantidade_estornada: Number(r.estornada), custo_centavos: round4(r.custo),
          }))))) {
        fail(409, 'CONSUMO_DIVERGENTE', 'O consumo no Acesys difere do registro do portal. Tente novamente após a sincronização.');
      }
      rows.push(...stored);
    }
    const items = aggregate(rows);
    if (items.length > 500) fail(409, 'LIMITE_ITENS', 'O resumo mensal excede 500 itens.');

    return transaction(() => {
      const latestRecord = monthRecord(month);
      if (reopen && !canReopen(month)) fail(409, 'MES_FECHADO', 'Este mês não pode ser reenviado.');
      if (latestRecord?.fechado && !reopen) return { duplicado: true, mes: month, status: latestRecord.status };
      const unchanged = JSON.stringify(all('SELECT empresa_id,revisao FROM meses_acesys WHERE mes=? ORDER BY empresa_id', month)
        .map((r) => [r.empresa_id, Number(r.revisao)])) ===
        JSON.stringify(companyMonths.map((r) => [r.empresa_id, Number(r.revisao)]));
      if (!unchanged || storage.pendingForMonth(month)) {
        fail(409, 'ARMAZENAMENTO_PENDENTE', 'O consumo mudou durante o fechamento. Tente novamente.');
      }
      if (!reopen && latestRecord && JSON.stringify(latestRecord.dados.evento.itens) === JSON.stringify(items) &&
          latestRecord.dados.evento.fechado === final) {
        return { duplicado: true, mes: month, status: latestRecord.status };
      }
      // Do not replace a partial summary while its delivery is unresolved.
      if (latestRecord && latestRecord.status !== 'enviado') {
        fail(409, 'ENVIO_PENDENTE', 'Há um envio anterior deste mês aguardando confirmação do ERP AHR.');
      }
      const revision = Number(latestRecord?.revisao ?? 0) + 1;
      const event = {
        evento_id: `acesys-${month}-r${revision}`,
        tipo: 'consumo.resumo', contrato: 2, erp_cliente_id: payer(),
        mes: month, revisao: revision, fechado: final, itens: items,
      };
      const data = { evento: event, calculo: calculate(items, month), resposta: null };
      run(`INSERT INTO faturamento_acesys(mes,revisao,fechado,status,dados,tentativas,proxima,criado)
        VALUES(?,?,?,?,?,0,0,?)
        ON CONFLICT(mes) DO UPDATE SET revisao=excluded.revisao,fechado=excluded.fechado,
          status=excluded.status,dados=excluded.dados,tentativas=0,proxima=0,erro=NULL,enviado=NULL`,
      month, revision, final ? 1 : 0, 'pendente', vault.pack(data, 'faturamento_acesys'), now());
      return { duplicado: false, mes: month, status: 'pendente' };
    });
  }

  function whitelist(e) {
    return {
      evento_id: e.evento_id, tipo: 'consumo.resumo', contrato: 2,
      erp_cliente_id: e.erp_cliente_id, mes: e.mes, revisao: e.revisao, fechado: e.fechado,
      itens: e.itens.map((i) => ({
        produto: i.produto, versao_configuracao: i.versao_configuracao, fornecedor: i.fornecedor,
        quantidade: i.quantidade, franquia: i.franquia,
        quantidade_estornada: i.quantidade_estornada, custo_centavos: i.custo_centavos,
      })),
    };
  }

  async function flush({ force = false } = {}) {
    if (closed) return;
    if (flushing) {
      await flushing;
      if (!force || closed) return;
    }
    if (flushing) return flushing;
    flushing = (async () => {
      const rows = all(`SELECT mes FROM faturamento_acesys WHERE status='pendente'
        ${force ? '' : 'AND proxima<=?'} ORDER BY mes`, ...(force ? [] : [Date.parse(now())]));
      for (const { mes } of rows) {
        if (closed) break;
        const record = monthRecord(mes);
        if (!record || record.status !== 'pendente') continue;
        let status = 'pendente';
        let error = null;
        let responseData = null;
        try {
          if (erpUrl) {
            const response = await post(whitelist(record.dados.evento));
            if (response.status === 200) {
              responseData = await response.json();
              if (responseData?.ok === true && responseData.mes === mes &&
                  Number(responseData.revisao) === Number(record.revisao)) status = 'enviado';
              else error = 'RESPOSTA_INVALIDA';
            } else {
              error = `HTTP_${response.status}`;
              if (response.status === 409) status = 'conflito';
              await response.body?.cancel().catch(() => {});
            }
          } else if (demo) {
            const calc = record.dados.calculo;
            responseData = {
              ok: true, mes, revisao: record.revisao,
              referencia: record.dados.evento.fechado && calc.valor_bruto_centavos > 0 ? `global-${mes}` : null,
              ...calc, retencoes_centavos: 0, valor_liquido_centavos: calc.valor_bruto_centavos,
            };
            status = 'enviado';
          } else {
            continue;
          }
        } catch {
          error = 'FALHA_COMUNICACAO';
        }
        transaction(() => {
          const attempts = Number(record.tentativas) + 1;
          const delay = Math.min(3600_000, 5000 * (2 ** Math.min(attempts - 1, 10)));
          if (status === 'enviado') {
            const d = responseData;
            const allowed = [
              'cobranca_id', 'erp_titulo_id', 'referencia', 'vendas_centavos',
              'participacao_acesys_centavos', 'valor_bruto_centavos',
              'retencoes_centavos', 'valor_liquido_centavos',
            ];
            record.dados.resposta = Object.fromEntries(allowed.filter((k) => d[k] !== undefined).map((k) => [k, d[k]]));
            if (typeof d.referencia === 'string' && !charge(d.referencia)) {
              saveCharge({
                referencia: d.referencia, mes, status: 'solicitada',
                valor_bruto_centavos: d.valor_bruto_centavos ?? null,
                retencoes_centavos: d.retencoes_centavos ?? 0,
                valor_liquido_centavos: d.valor_liquido_centavos ?? null,
              });
            }
          }
          run('UPDATE faturamento_acesys SET status=?,dados=?,tentativas=?,proxima=?,erro=?,enviado=? WHERE mes=?',
            status, vault.pack(record.dados, 'faturamento_acesys'), attempts,
            Date.parse(now()) + delay, error, status === 'enviado' ? now() : null, mes);
        });
      }
    })();
    try { await flushing; } finally { flushing = null; }
  }

  async function tick() {
    if (closed || closing) return closing;
    closing = (async () => {
      const start = one("SELECT valor FROM meta WHERE chave='faturamento_global_inicio'")?.valor;
      if (!start) return;
      const current = localMonth(now());
      let month = start;
      for (let i = 0; month < current && i < 120; i++, month = addMonths(month, 1)) {
        if (monthRecord(month)?.fechado) continue;
        try { await prepare(month, { final: true }); }
        catch (err) {
          if (!['ARMAZENAMENTO_PENDENTE', 'CONSULTA_EM_PROCESSAMENTO', 'ENVIO_PENDENTE', 'ARMAZENAMENTO_INDISPONIVEL', 'CONSUMO_DIVERGENTE'].includes(err.codigo)) {
            console.error('Falha no fechamento mensal da Acesys:', err?.codigo ?? err?.name ?? 'Error');
          }
        }
      }
      await flush();
    })();
    try { await closing; } finally { closing = null; }
  }

  function receive(e, raw) {
    check(e.contrato === 2, 'Versão do contrato inválida.');
    check(validString(e.evento_id, 120), 'Identificador do evento inválido.');
    if (e.tipo !== 'global.configuracao_alterada') {
      if (!payer() || e.erp_cliente_id !== payer()) {
        fail(403, 'PAGADOR_DIVERGENTE', 'O pagador informado não corresponde à Acesys vinculada a este portal.');
      }
    }
    const hash = sha256(raw);
    return transaction(() => {
      const previous = one('SELECT * FROM eventos_globais WHERE id=?', e.evento_id);
      if (previous) {
        if (previous.hash !== hash) fail(409, 'EVENTO_CONFLITANTE', 'Este identificador de evento já foi usado com outro conteúdo.');
        return { ...JSON.parse(previous.resposta), duplicado: true };
      }
      if (e.tipo === 'conciliacao.consultar') {
        keys(e, ['contrato', 'evento_id', 'tipo', 'erp_cliente_id', 'mes'], 'Conciliação');
        validMonth(e.mes);
        const record = monthRecord(e.mes);
        return {
          status: 'ok', contrato: 2,
          itens: record?.fechado ? whitelist(record.dados.evento).itens : localItems(e.mes),
          cobrancas: charges().filter((c) => c.mes === e.mes).map((c) => ({
            referencia: c.referencia, valor_centavos: c.valor_liquido_centavos, status: c.status,
          })),
        };
      }

      let response;
      if (e.tipo === 'global.configuracao_alterada') {
        response = save(e);
        const unavailable = e.produtos.filter((p) => p.ativo && !ctx.supports(p)).map((p) => ({
          produto: p.produto,
          motivo: 'SEM_INTEGRACAO_COMPATIVEL',
        }));
        if (unavailable.length) response = { ...response, produtos_indisponiveis: unavailable };
      }
      else {
        response = financial(e);
      }
      run('INSERT INTO eventos_globais(id,hash,resposta,criado) VALUES(?,?,?,?)',
        e.evento_id, hash, JSON.stringify(response), now());
      return response;
    });
  }

  function financial(e) {
    const base = ['contrato', 'evento_id', 'tipo', 'erp_cliente_id', 'mes', 'referencia'];
    validMonth(e.mes);
    check(typeof e.referencia === 'string' &&
      (e.referencia === `global-${e.mes}` || new RegExp(`^global-${e.mes}-[2-9][0-9]*$`).test(e.referencia) ||
       new RegExp(`^global-${e.mes}-1[0-9]+$`).test(e.referencia)), 'Referência de cobrança inválida.');
    let c = charge(e.referencia);
    const ensure = () => {
      if (!c) c = { referencia: e.referencia, mes: e.mes, status: 'solicitada' };
      return c;
    };

    if (e.tipo === 'cobranca.emitida') {
      keys(e, [...base, 'erp_titulo_id', 'meio', 'vencimento', 'pix_emv', 'linha_digitavel', 'pdf_url',
        'valor_bruto_centavos', 'retencoes', 'valor_liquido_centavos'], 'Cobrança');
      check(validString(e.erp_titulo_id, 120) && ['pix', 'boleto'].includes(e.meio) && validDay(e.vencimento));
      check(isMoney(e.valor_bruto_centavos) && isMoney(e.valor_liquido_centavos));
      check(isObject(e.retencoes));
      keys(e.retencoes, ['irrf', 'csll', 'pis', 'cofins', 'iss', 'inss'], 'Retenções');
      check(Object.values(e.retencoes).every(isMoney));
      const retained = Object.values(e.retencoes).reduce((s, v) => s + v, 0);
      check(e.valor_bruto_centavos - retained === e.valor_liquido_centavos, 'Valores da cobrança divergentes.');
      for (const k of ['pix_emv', 'linha_digitavel']) check(e[k] == null || validString(e[k], 2000));
      if (e.pdf_url != null) {
        let u;
        try { u = new URL(e.pdf_url); } catch {}
        check(u && u.protocol === 'https:' && !u.username && !u.password && e.pdf_url.length <= 4000);
      }
      ensure();
      if (c.erp_titulo_id && c.erp_titulo_id !== e.erp_titulo_id) fail(409, 'COBRANCA_CONFLITANTE', 'Cobrança vinculada a outro título.');
      Object.assign(c, {
        erp_titulo_id: e.erp_titulo_id, meio: e.meio, vencimento: e.vencimento,
        valor_bruto_centavos: e.valor_bruto_centavos, retencoes: e.retencoes,
        retencoes_centavos: retained, valor_liquido_centavos: e.valor_liquido_centavos,
        pix_emv: e.pix_emv ?? null, linha_digitavel: e.linha_digitavel ?? null, pdf_url: e.pdf_url ?? null,
      });
      if (c.status === 'solicitada') c.status = 'emitida';
    } else if (e.tipo === 'pagamento.confirmado') {
      keys(e, [...base, 'pagamento_id', 'valor_pago_centavos', 'modalidade', 'valor_bruto_centavos',
        'retencoes_centavos', 'split_payment_centavos'], 'Pagamento');
      check(validString(e.pagamento_id, 120) && e.modalidade === 'pos_pago');
      for (const k of ['valor_pago_centavos', 'valor_bruto_centavos', 'retencoes_centavos', 'split_payment_centavos']) check(isMoney(e[k]));
      check(e.valor_pago_centavos + e.retencoes_centavos + e.split_payment_centavos === e.valor_bruto_centavos,
        'Valores do pagamento divergentes.');
      ensure();
      if (c.pagamento_id) {
        if (c.pagamento_id === e.pagamento_id && c.valor_bruto_centavos === e.valor_bruto_centavos &&
            c.valor_pago_centavos === e.valor_pago_centavos) return { status: 'aplicado', duplicado: true };
        fail(409, 'PAGAMENTO_CONFLITANTE', 'Esta cobrança já possui pagamento.');
      }
      if (c.status === 'cancelada') fail(409, 'COBRANCA_INVALIDA', 'Esta cobrança foi cancelada.');
      if (c.valor_bruto_centavos != null && c.valor_bruto_centavos !== e.valor_bruto_centavos) {
        fail(409, 'PAGAMENTO_DIVERGENTE', 'O pagamento não corresponde ao valor da cobrança.');
      }
      Object.assign(c, {
        status: 'paga', pagamento_id: e.pagamento_id, valor_pago_centavos: e.valor_pago_centavos,
        valor_bruto_centavos: e.valor_bruto_centavos,
        valor_liquido_centavos: c.valor_liquido_centavos ?? e.valor_pago_centavos,
      });
    } else if (e.tipo === 'cobranca.cancelada') {
      keys(e, [...base, 'motivo'], 'Cancelamento');
      check(validString(e.motivo, 1000));
      ensure();
      if (c.status === 'paga') fail(409, 'COBRANCA_INVALIDA', 'Uma cobrança paga não pode ser cancelada.');
      c.status = 'cancelada';
      c.motivo = e.motivo;
    } else if (e.tipo === 'pagamento.estornado') {
      keys(e, [...base, 'estorno_id', 'pagamento_id', 'valor_centavos', 'motivo'], 'Estorno');
      check(validString(e.estorno_id, 120) && validString(e.pagamento_id, 120) && isMoney(e.valor_centavos) && validString(e.motivo, 1000));
      if (!c || c.pagamento_id !== e.pagamento_id) fail(404, 'NAO_ENCONTRADO', 'Pagamento não encontrado.');
      if (c.status === 'estornada' && c.estorno_id === e.estorno_id) return { status: 'aplicado', duplicado: true };
      if (c.status !== 'paga') fail(409, 'ESTORNO_CONFLITANTE', 'Pagamento não está disponível para estorno.');
      if (e.valor_centavos !== c.valor_pago_centavos && e.valor_centavos !== c.valor_bruto_centavos) {
        fail(409, 'PAGAMENTO_DIVERGENTE', 'O estorno não corresponde ao pagamento.');
      }
      c.status = 'estornada';
      c.estorno_id = e.estorno_id;
      c.motivo = e.motivo;
    } else if (e.tipo === 'nfse.emitida' || e.tipo === 'nfse.cancelada') {
      keys(e, [...base, 'numero', ...(e.tipo === 'nfse.emitida' ? ['valor_centavos'] : [])], 'NFS-e');
      const numero = typeof e.numero === 'number' && Number.isSafeInteger(e.numero) ? String(e.numero) : e.numero;
      check(validString(numero, 120));
      ensure();
      if (e.tipo === 'nfse.emitida') {
        check(isMoney(e.valor_centavos));
        if (c.valor_bruto_centavos != null && c.valor_bruto_centavos !== e.valor_centavos) {
          fail(409, 'NFSE_CONFLITANTE', 'O valor da NFS-e não corresponde à cobrança.');
        }
        c.nfse = { numero, valor_centavos: e.valor_centavos, status: 'emitida' };
      } else {
        if (!c.nfse || c.nfse.numero !== numero) fail(404, 'NAO_ENCONTRADO', 'NFS-e não encontrada.');
        c.nfse.status = 'cancelada';
      }
    } else {
      fail(400, 'ENTRADA_INVALIDA', 'Tipo de evento não suportado.');
    }
    saveCharge(c);
    return { status: 'aplicado' };
  }

  function retry() {
    run("UPDATE faturamento_acesys SET status='pendente',proxima=0 WHERE status IN ('pendente','conflito')");
  }

  function overview() {
    return {
      meses: all('SELECT mes FROM faturamento_acesys ORDER BY mes DESC').map(({ mes }) => {
        const r = monthRecord(mes);
        return {
          mes, revisao: Number(r.revisao), fechado: Boolean(r.fechado), status: r.status,
          tentativas: Number(r.tentativas), erro: r.erro, enviado_em: r.enviado,
          itens: r.dados.evento.itens, calculo: r.dados.calculo, resposta: r.dados.resposta,
          pode_reenviar: canReopen(mes),
        };
      }),
      cobrancas: charges(),
    };
  }

  return {
    at, version, latest, payer, future, save, effective, sync, receive,
    localItems, calculate, prepare, flush, tick, retry, overview, monthRecord,
    async close() {
      closed = true;
      await Promise.allSettled([flushing, syncing, closing].filter(Boolean));
    },
  };
}
