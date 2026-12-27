import { randomUUID } from 'node:crypto';
import { fail, isMoney, isObject, sha256, sign } from './util.mjs';
import {
  addDays, addMonths, closingOnOrAfter, cycleStart, dueDate, localDay,
  localMonth, monthRange, startOfDay, validDay, validMonth,
} from './time.mjs';

const validString = (v, max = 200) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const baseKeys = ['evento_id', 'tipo', 'erp_cliente_id'];

export function onlyKeys(obj, keys, label) {
  if (!isObject(obj)) fail(400, 'ENTRADA_INVALIDA', `${label} inválido.`);
  const unknown = Object.keys(obj).filter((k) => !keys.includes(k));
  if (unknown.length) fail(400, 'ENTRADA_INVALIDA', `${label}: campos não suportados: ${unknown.join(', ')}.`);
}

function check(condition, message = 'Dados financeiros inválidos.') {
  if (!condition) fail(400, 'ENTRADA_INVALIDA', message);
}

function positive(v) {
  check(isMoney(v) && v > 0, 'Informe um valor inteiro positivo em centavos.');
}

export function initBilling(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cobrancas (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      tipo TEXT NOT NULL, periodo TEXT, status TEXT NOT NULL,
      criado TEXT NOT NULL, dados TEXT NOT NULL,
      UNIQUE(empresa_id, periodo)
    );
    CREATE INDEX IF NOT EXISTS cobrancas_empresa ON cobrancas(empresa_id, criado);
    CREATE TABLE IF NOT EXISTS ajustes_carteira (
      empresa_id TEXT PRIMARY KEY REFERENCES empresas(id),
      divida INTEGER NOT NULL DEFAULT 0 CHECK(divida >= 0),
      credito INTEGER NOT NULL DEFAULT 0 CHECK(credito >= 0)
    );
    CREATE TABLE IF NOT EXISTS financeiro_registros (
      empresa_id TEXT NOT NULL REFERENCES empresas(id), tipo TEXT NOT NULL,
      id TEXT NOT NULL, dados TEXT NOT NULL, criado TEXT NOT NULL,
      PRIMARY KEY(empresa_id, tipo, id)
    );
    CREATE TABLE IF NOT EXISTS notas_fiscais (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      referencia TEXT NOT NULL, numero TEXT NOT NULL, valor INTEGER NOT NULL,
      criado TEXT NOT NULL, UNIQUE(empresa_id, referencia, numero)
    );
    CREATE TABLE IF NOT EXISTS saida_erp (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      chave TEXT NOT NULL UNIQUE, dados TEXT NOT NULL, status TEXT NOT NULL,
      tentativas INTEGER NOT NULL DEFAULT 0, proxima INTEGER NOT NULL DEFAULT 0,
      erro TEXT, criado TEXT NOT NULL, enviado TEXT
    );
    CREATE TABLE IF NOT EXISTS tentativas_fornecedor (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      consulta_id TEXT, fornecedor TEXT NOT NULL, produto TEXT NOT NULL,
      status TEXT NOT NULL, custo REAL NOT NULL DEFAULT 0,
      protocolo TEXT, duracao INTEGER NOT NULL DEFAULT 0, criado TEXT NOT NULL
    );
  `);
}

export function createBilling(ctx) {
  const {
    one, all, run, transaction, companies, vault, env, demo,
    currentConfig, configAt, wallet, ledger, readConsultation, writeConsultation,
    consultations, now,
  } = ctx;

  const erpUrl = env.PORTAL_ERP_URL ? String(env.PORTAL_ERP_URL).replace(/\/+$/, '') : null;
  const enabled = Boolean(erpUrl);
  const simulated = demo && !enabled;
  const local = ctx.local === true;
  const active = enabled || simulated || local;
  const outboundSecret = env.PORTAL_TO_ERP_SECRET || ctx.erpSecret;
  if (erpUrl) {
    let u;
    try { u = new URL(erpUrl); } catch { throw new Error('PORTAL_ERP_URL inválida.'); }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) {
      throw new Error('PORTAL_ERP_URL inválida.');
    }
    if (!outboundSecret || outboundSecret.length < 32) {
      throw new Error('Configure PORTAL_TO_ERP_SECRET ou PORTAL_ERP_SECRET com pelo menos 32 caracteres.');
    }
  }
  const fetchImpl = ctx.fetch ?? globalThis.fetch;
  let flushing = null;
  let closed = false;

  const pack = (v, table) => vault.pack(v, table);
  const unpack = (v, table) => vault.unpack(v, table);

  function adjustments(cid) {
    return one('SELECT divida,credito FROM ajustes_carteira WHERE empresa_id=?', cid) ?? { divida: 0, credito: 0 };
  }
  function setAdjustments(cid, a) {
    run(`INSERT INTO ajustes_carteira(empresa_id,divida,credito) VALUES(?,?,?)
      ON CONFLICT(empresa_id) DO UPDATE SET divida=excluded.divida,credito=excluded.credito`,
    cid, a.divida, a.credito);
  }

  function contractWallet(cid) {
    const w = wallet(cid);
    return {
      saldo_pre_pago_centavos: w.saldo,
      reservado_centavos: w.reservado + w.pospago_reservado,
      pospago_usado_centavos: w.pospago_usado,
      bloqueado: adjustments(cid).divida > 0,
      divida_estorno_centavos: adjustments(cid).divida,
    };
  }

  function decodeCharge(row) {
    if (!row) return null;
    return { ...unpack(row.dados, 'cobrancas'), id: row.id, empresa_id: row.empresa_id, tipo: row.tipo, status: row.status, criado_em: row.criado };
  }
  function getCharge(cid, id, required = true) {
    const c = typeof id === 'string' ? decodeCharge(one('SELECT * FROM cobrancas WHERE id=? AND empresa_id=?', id, cid)) : null;
    if (!c && required) fail(404, 'NAO_ENCONTRADO', 'Cobrança não encontrada nesta empresa.');
    return c;
  }
  function charges(cid) {
    return all('SELECT * FROM cobrancas WHERE empresa_id=? ORDER BY criado DESC, id DESC', cid).map(decodeCharge);
  }
  function saveCharge(c, insert = false) {
    const data = pack(c, 'cobrancas');
    if (insert) {
      run('INSERT INTO cobrancas(id,empresa_id,tipo,periodo,status,criado,dados) VALUES(?,?,?,?,?,?,?)',
        c.id, c.empresa_id, c.tipo, c.periodo ?? null, c.status, c.criado_em, data);
    } else {
      run('UPDATE cobrancas SET status=?,dados=? WHERE id=? AND empresa_id=?', c.status, data, c.id, c.empresa_id);
    }
  }

  function record(cid, type, id) {
    const row = one('SELECT dados FROM financeiro_registros WHERE empresa_id=? AND tipo=? AND id=?', cid, type, id);
    return row ? unpack(row.dados, 'financeiro_registros') : null;
  }
  function putRecord(cid, type, id, data) {
    run(`INSERT INTO financeiro_registros(empresa_id,tipo,id,dados,criado) VALUES(?,?,?,?,?)
      ON CONFLICT(empresa_id,tipo,id) DO UPDATE SET dados=excluded.dados`,
    cid, type, id, pack(data, 'financeiro_registros'), now());
  }
  function records(cid, type) {
    return all('SELECT id,dados,criado FROM financeiro_registros WHERE empresa_id=? AND tipo=? ORDER BY criado', cid, type)
      .map((r) => ({ id: r.id, criado: r.criado, ...unpack(r.dados, 'financeiro_registros') }));
  }

  function enqueue(cid, event, key = event.evento_id) {
    if (!enabled || local) return null;
    const previous = one('SELECT id FROM saida_erp WHERE chave=?', key);
    if (previous) return previous.id;
    run(`INSERT INTO saida_erp(id,empresa_id,chave,dados,status,tentativas,proxima,criado)
      VALUES(?,?,?,?, 'pendente',0,?,?)`,
    event.evento_id, cid, key, pack(event, 'saida_erp'), Date.parse(now()), now());
    return event.evento_id;
  }

  function event(cid, tipo, data) {
    return { evento_id: randomUUID(), tipo, erp_cliente_id: companies.get(cid).erp_cliente_id, ...data };
  }

  function requireIntegration() {
    if (!active) fail(503, 'INTEGRACAO_DESATIVADA', 'A integração de cobrança com o ERP AHR não está habilitada.');
  }

  function simulateIssue(c) {
    if (!simulated || c.status !== 'solicitada') return;
    c.status = 'emitida';
    c.emissao = {
      erp_titulo_id: `demo-${c.id}`,
      meio: c.meio,
      vencimento: c.vencimento ?? addDays(localDay(now()), 3),
      pix_emv: c.meio === 'pix' ? `PIX-FICTICIO-${c.id}` : null,
      linha_digitavel: c.meio === 'boleto' ? '00000.00000 00000.000000 00000.000000 0 00000000000000' : null,
      pdf_url: null,
    };
    saveCharge(c);
  }

  function requestTopup(cid, user, body, key) {
    requireIntegration();
    onlyKeys(body, ['valor_centavos', 'meio'], 'Recarga');
    check(isMoney(body.valor_centavos) && body.valor_centavos >= 500, 'A recarga mínima é de R$ 5,00.');
    if (key !== undefined) check(validString(key, 120), 'Chave de idempotência inválida.');
    return transaction(() => {
      const config = currentConfig(cid);
      if (!config) fail(403, 'SEM_CONFIGURACAO', 'Aguardando a configuração de faturamento do ERP AHR.');
      if (!config.ativo) fail(403, 'PORTAL_SUSPENSO', 'O portal desta empresa está suspenso no ERP AHR.');
      if (config.faturamento.modalidade !== 'pre_pago') fail(409, 'MODALIDADE_INVALIDA', 'Recargas estão disponíveis somente no pré-pago.');
      const meio = body.meio ?? config.faturamento.meio;
      check(['pix', 'boleto'].includes(meio), 'Escolha Pix ou boleto.');
      const dedupe = key ? sha256(`${user.id}:${key}`) : null;
      if (dedupe) {
        const previous = record(cid, 'recarga_idempotencia', dedupe);
        if (previous) {
          const c = getCharge(cid, previous.id);
          if (c.valor_centavos !== body.valor_centavos || c.meio !== meio) {
            fail(409, 'IDEMPOTENCIA_CONFLITANTE', 'Esta chave já foi usada para outra recarga.');
          }
          return view(c);
        }
      }
      if (!local && meio !== config.faturamento.meio) {
        fail(409, 'MEIO_PAGAMENTO_INVALIDO', 'Use o meio de pagamento definido no cadastro da empresa no ERP AHR.');
      }
      const c = {
        id: randomUUID(), empresa_id: cid, tipo: 'recarga', status: 'solicitada',
        criado_em: now(), valor_centavos: body.valor_centavos, meio,
        modalidade: 'pre_pago', pago_centavos: 0, estornado_centavos: 0,
        ...(local ? { local: true } : {}),
      };
      saveCharge(c, true);
      if (dedupe) putRecord(cid, 'recarga_idempotencia', dedupe, { id: c.id });
      enqueue(cid, event(cid, 'recarga.solicitada', {
        recarga_id: c.id, valor_centavos: c.valor_centavos, meio,
        descricao: 'Recarga do portal de consultas', versao_configuracao: config.versao,
      }), `recarga:${c.id}`);
      simulateIssue(c);
      return view(c);
    });
  }

  function view(c) {
    const out = {
      id: c.id, tipo: c.tipo, status: c.status, criado_em: c.criado_em,
      valor_centavos: c.valor_centavos, meio: c.meio, modalidade: c.modalidade,
      pago_centavos: c.pago_centavos ?? 0, estornado_centavos: c.estornado_centavos ?? 0,
      emissao: c.emissao ?? null,
      ...(c.local ? {
        local: true,
        instrucoes: env.PORTAL_ACESYS_INSTRUCOES_PAGAMENTO ||
          'A Acesys entrará em contato para informar como realizar o pagamento.',
      } : {}),
    };
    if (c.tipo === 'fechamento') {
      Object.assign(out, {
        periodo: c.periodo, inicio: c.inicio, fim: c.fim, vencimento: c.vencimento,
        itens: c.itens, consumo_centavos: c.consumo_centavos,
        mensalidade_centavos: c.mensalidade_centavos, credito_centavos: c.credito_centavos ?? 0,
      });
    }
    if (c.motivo) out.motivo = c.motivo;
    const delivery = one('SELECT status,tentativas,erro FROM saida_erp WHERE chave=?', `${c.tipo}:${c.id}`);
    if (delivery) out.envio = { ...delivery };
    return out;
  }

  function creditPrepaid(cid, amount) {
    if (!amount) return;
    const w = wallet(cid);
    if (w.saldo + amount > 1_000_000_000_000) fail(400, 'ENTRADA_INVALIDA', 'Saldo excede o limite permitido.');
    run('UPDATE empresas SET saldo=saldo+? WHERE id=?', amount, cid);
  }

  function changePostpaid(cid, delta) {
    const w = wallet(cid);
    const next = w.pospago_usado + delta;
    if (next < 0) fail(409, 'PAGAMENTO_EXCEDENTE', 'Pagamento maior que o valor pós-pago em aberto.');
    run('UPDATE empresas SET pospago_usado=? WHERE id=?', next, cid);
  }

  function addDebt(cid, amount) {
    const a = adjustments(cid);
    setAdjustments(cid, { divida: a.divida + amount, credito: a.credito });
  }

  function remaining(c) {
    return Math.max(0, c.valor_centavos - (c.pago_centavos ?? 0));
  }

  // Preserve legacy payments that arrive without a reference.
  function allocateLegacyPostpaid(cid, amount) {
    let left = amount;
    const allocations = [];
    const closings = charges(cid)
      .filter((c) => c.tipo === 'fechamento' && c.modalidade === 'pos_pago' &&
        ['solicitada', 'emitida', 'cancelada', 'estornada'].includes(c.status))
      .sort((a, b) => a.periodo.localeCompare(b.periodo));
    for (const c of closings) {
      if (!left) break;
      const debt = c.status === 'estornada' ? (c.divida_restaurada ?? 0) : remaining(c);
      if (debt <= 0) continue;
      const value = Math.min(left, debt);
      if (c.status === 'estornada') {
        c.divida_restaurada -= value;
      } else {
        c.pago_centavos = (c.pago_centavos ?? 0) + value;
        if (c.pago_centavos === c.valor_centavos) {
          c.status_anterior = c.status;
          c.status = 'paga';
        }
      }
      saveCharge(c);
      allocations.push({ tipo: 'cobranca', id: c.id, valor: value, estornada: c.status === 'estornada' || c.status_anterior === 'estornada' });
      left -= value;
    }
    if (left) {
      const list = consultations(cid).filter((c) => c.modalidade === 'pos_pago' &&
        c.status !== 'em_processamento' && !c.fechamento_id && !c.estornada)
        .sort((a, b) => a.criado_em.localeCompare(b.criado_em));
      for (const c of list) {
        if (!left) break;
        const debt = (c.cobranca?.cobrado_centavos ?? 0) - (c.pago_legado_centavos ?? 0);
        if (debt <= 0) continue;
        const value = Math.min(left, debt);
        c.pago_legado_centavos = (c.pago_legado_centavos ?? 0) + value;
        writeConsultation(c);
        allocations.push({ tipo: 'consulta', id: c.id, valor: value });
        left -= value;
      }
    }
    return allocations;
  }

  function payment(cid, e) {
    onlyKeys(e, [...baseKeys, 'pagamento_id', 'valor_pago_centavos', 'modalidade', 'referencia'], 'Pagamento');
    if (!validString(e.pagamento_id, 120) || !isMoney(e.valor_pago_centavos) || e.valor_pago_centavos === 0 ||
        !['pre_pago', 'pos_pago'].includes(e.modalidade)) {
      fail(400, 'ENTRADA_INVALIDA', 'Pagamento inválido.');
    }
    const referenced = Object.hasOwn(e, 'referencia');
    if (referenced) check(validString(e.referencia, 120), 'Referência de pagamento inválida.');
    const data = JSON.stringify({
      valor: e.valor_pago_centavos, modalidade: e.modalidade,
      ...(referenced ? { referencia: e.referencia } : {}),
    });
    const paid = one('SELECT dados FROM pagamentos WHERE empresa_id=? AND pagamento_id=?', cid, e.pagamento_id);
    if (paid) {
      if (paid.dados !== data) fail(409, 'PAGAMENTO_CONFLITANTE', 'Pagamento já registrado com outro conteúdo.');
      return { status: 'duplicado', pagamento_id: e.pagamento_id };
    }

    let c = null;
    if (referenced) {
      c = getCharge(cid, e.referencia);
      if (c.status === 'sem_cobranca') fail(409, 'COBRANCA_INVALIDA', 'Este período não possui cobrança.');
      if (c.modalidade !== e.modalidade || remaining(c) !== e.valor_pago_centavos) {
        fail(409, 'PAGAMENTO_DIVERGENTE', 'O valor ou a modalidade do pagamento não corresponde à cobrança.');
      }
      if (!['solicitada', 'emitida'].includes(c.status)) {
        fail(409, 'COBRANCA_INVALIDA', 'Esta cobrança não está aguardando pagamento.');
      }
    }

    const w = wallet(cid);
    const meta = {
      valor: e.valor_pago_centavos, modalidade: e.modalidade,
      referencia: referenced ? e.referencia : null,
      mensalidade: Boolean(c && c.tipo === 'fechamento' && c.modalidade === 'pre_pago'),
      estornado: false, allocations: [],
    };
    if (meta.mensalidade) {
      ledger(cid, 'mensalidade_paga', e.valor_pago_centavos, 'pre_pago', null, 'Mensalidade pré-paga confirmada pelo ERP AHR');
    } else if (e.modalidade === 'pre_pago') {
      if (w.saldo + e.valor_pago_centavos > 1_000_000_000_000) fail(400, 'ENTRADA_INVALIDA', 'Saldo excede o limite permitido.');
      run('UPDATE empresas SET saldo=saldo+? WHERE id=?', e.valor_pago_centavos, cid);
      ledger(cid, 'recarga', e.valor_pago_centavos, 'pre_pago', null, 'Pagamento confirmado pelo ERP AHR');
    } else {
      if (e.valor_pago_centavos > w.pospago_usado) fail(409, 'PAGAMENTO_EXCEDENTE', 'Pagamento maior que o valor pós-pago em aberto.');
      run('UPDATE empresas SET pospago_usado=pospago_usado-? WHERE id=?', e.valor_pago_centavos, cid);
      ledger(cid, 'pagamento', e.valor_pago_centavos, 'pos_pago', null, 'Pagamento pós-pago confirmado pelo ERP AHR');
      if (!c) meta.allocations = allocateLegacyPostpaid(cid, e.valor_pago_centavos);
    }
    if (c) {
      c.pago_centavos = (c.pago_centavos ?? 0) + e.valor_pago_centavos;
      c.status = 'paga';
      c.pago_em = now();
      saveCharge(c);
    }
    run('INSERT INTO pagamentos(empresa_id,pagamento_id,dados) VALUES(?,?,?)', cid, e.pagamento_id, data);
    putRecord(cid, 'pagamento', e.pagamento_id, meta);
    return { status: 'aplicado', pagamento_id: e.pagamento_id };
  }

  function paymentRefund(cid, e) {
    onlyKeys(e, [...baseKeys, 'estorno_id', 'pagamento_id', 'referencia', 'valor_centavos', 'motivo'], 'Estorno');
    check(validString(e.estorno_id, 120) && validString(e.pagamento_id, 120) && validString(e.motivo, 1000));
    positive(e.valor_centavos);
    const fingerprint = sha256(JSON.stringify([e.pagamento_id, e.referencia ?? null, e.valor_centavos, e.motivo]));
    const previous = record(cid, 'estorno_pagamento', e.estorno_id);
    if (previous) {
      if (previous.fingerprint !== fingerprint) fail(409, 'ESTORNO_CONFLITANTE', 'Estorno já registrado com outro conteúdo.');
      return { status: 'duplicado', estorno_id: e.estorno_id };
    }
    const row = one('SELECT dados FROM pagamentos WHERE empresa_id=? AND pagamento_id=?', cid, e.pagamento_id);
    if (!row) fail(404, 'NAO_ENCONTRADO', 'Pagamento não encontrado nesta empresa.');
    const original = JSON.parse(row.dados);
    const meta = record(cid, 'pagamento', e.pagamento_id) ?? {
      valor: original.valor, modalidade: original.modalidade,
      referencia: original.referencia ?? null, mensalidade: false, estornado: false, allocations: [],
    };
    if ((e.referencia ?? null) !== (meta.referencia ?? null) || e.valor_centavos !== original.valor) {
      fail(409, 'ESTORNO_DIVERGENTE', 'O estorno deve corresponder integralmente ao pagamento e à sua referência.');
    }
    if (meta.estornado) fail(409, 'PAGAMENTO_JA_ESTORNADO', 'Este pagamento já foi estornado.');

    let debt = 0;
    if (meta.mensalidade) {
      debt = original.valor;
      addDebt(cid, debt);
    } else if (meta.modalidade === 'pre_pago') {
      const w = wallet(cid);
      const removed = Math.min(w.saldo, original.valor);
      debt = original.valor - removed;
      run('UPDATE empresas SET saldo=saldo-? WHERE id=?', removed, cid);
      if (debt) addDebt(cid, debt);
    } else {
      changePostpaid(cid, original.valor);
    }

    if (meta.referencia) {
      const c = getCharge(cid, meta.referencia);
      c.status = 'estornada';
      c.estornado_centavos = (c.estornado_centavos ?? 0) + original.valor;
      c.motivo = e.motivo;
      if (meta.modalidade === 'pos_pago') c.divida_restaurada = original.valor;
      saveCharge(c);
    } else {
      for (const a of meta.allocations ?? []) {
        if (a.tipo === 'cobranca') {
          const c = getCharge(cid, a.id);
          if (a.estornada) {
            c.divida_restaurada = (c.divida_restaurada ?? 0) + a.valor;
          } else {
            c.pago_centavos -= a.valor;
            c.estornado_centavos = (c.estornado_centavos ?? 0) + a.valor;
            if (c.status === 'paga') c.status = c.status_anterior && c.status_anterior !== 'cancelada' ? c.status_anterior : (c.status_anterior ?? 'emitida');
          }
          saveCharge(c);
        } else {
          const c = readConsultation(cid, a.id);
          if (c) {
            if (!c.fechamento_id && !c.estornada) {
              c.pago_legado_centavos = Math.max(0, (c.pago_legado_centavos ?? 0) - a.valor);
              writeConsultation(c);
            } else {
              // The consultation was already closed or refunded. Preserve the restored debt
              // as an adjustment for the next postpaid closing.
              const pending = record(cid, 'ajuste_pospago', 'pendente') ?? { valor: 0 };
              putRecord(cid, 'ajuste_pospago', 'pendente', { valor: pending.valor + a.valor });
            }
          }
        }
      }
    }
    meta.estornado = true;
    putRecord(cid, 'pagamento', e.pagamento_id, meta);
    putRecord(cid, 'estorno_pagamento', e.estorno_id, {
      fingerprint, pagamento_id: e.pagamento_id, valor_centavos: original.valor, divida_centavos: debt,
    });
    ledger(cid, 'estorno_pagamento', original.valor, meta.modalidade, null, 'Estorno de pagamento informado pelo ERP AHR');
    return { status: 'aplicado', estorno_id: e.estorno_id, divida_centavos: adjustments(cid).divida };
  }

  function consultationRefund(cid, e, consumption = null) {
    onlyKeys(e, [...baseKeys, 'consulta_id', 'motivo'], 'Estorno de consulta');
    check(validString(e.consulta_id, 120) && validString(e.motivo, 1000));
    const c = readConsultation(cid, e.consulta_id);
    if (!c) fail(404, 'NAO_ENCONTRADO', 'Consulta não encontrada nesta empresa.');
    if (c.estornada) return { status: 'duplicado', consulta_id: c.id };
    if (c.status === 'em_processamento') fail(409, 'CONSULTA_EM_PROCESSAMENTO', 'Aguarde a conclusão da consulta para estorná-la.');
    const amount = c.cobranca?.cobrado_centavos ?? 0;
    let destination = 'saldo_pre_pago';

    if (c.modalidade === 'pre_pago') {
      creditPrepaid(cid, amount);
    } else if (!c.fechamento_id) {
      const paid = Math.min(amount, c.pago_legado_centavos ?? 0);
      changePostpaid(cid, -(amount - paid));
      creditPrepaid(cid, paid);
      destination = 'exclusao_fechamento';
    } else {
      const closing = getCharge(cid, c.fechamento_id);
      if (closing.status === 'paga' && local && currentConfig(cid)?.contrato === 2) {
        const paid = Math.min(amount, c.pago_legado_centavos ?? 0);
        const a = adjustments(cid);
        setAdjustments(cid, { divida: a.divida, credito: a.credito + amount - paid });
        creditPrepaid(cid, paid);
        destination = 'proximo_fechamento';
      } else if (closing.status === 'paga') {
        creditPrepaid(cid, amount);
      } else {
        const paid = Math.min(amount, c.pago_legado_centavos ?? 0);
        const a = adjustments(cid);
        setAdjustments(cid, { divida: a.divida, credito: a.credito + amount - paid });
        creditPrepaid(cid, paid);
        destination = 'proximo_fechamento';
      }
    }
    c.estornada = true;
    c.estorno = { valor_centavos: amount, criado_em: now(), destino: destination };
    ctx.onConsultationRefund?.(c, e.motivo, consumption);
    writeConsultation(c);
    putRecord(cid, 'estorno_consulta', c.id, { valor_centavos: amount, destino: destination });
    if (amount) ledger(cid, 'estorno_consulta', amount, c.modalidade, c.id,
      c.contrato === 2 ? 'Estorno de consulta realizado pela Acesys' : 'Estorno de consulta informado pelo ERP AHR');
    return { status: 'aplicado', consulta_id: c.id, valor_centavos: amount, destino: destination };
  }

  function receive(cid, e) {
    if (e.tipo === 'pagamento.confirmado') return payment(cid, e);
    if (e.tipo === 'pagamento.estornado') return paymentRefund(cid, e);
    if (e.tipo === 'consulta.estornada') return consultationRefund(cid, e);

    if (e.tipo === 'cobranca.emitida') {
      onlyKeys(e, [...baseKeys, 'referencia', 'erp_titulo_id', 'meio', 'vencimento', 'pix_emv', 'linha_digitavel', 'pdf_url'], 'Cobrança');
      check(validString(e.referencia, 120) && validString(e.erp_titulo_id, 120) &&
        ['pix', 'boleto'].includes(e.meio) && validDay(e.vencimento));
      for (const k of ['pix_emv', 'linha_digitavel']) {
        check(e[k] == null || validString(e[k], 2000), `${k} inválido.`);
      }
      if (e.pdf_url != null) {
        let u;
        try { u = new URL(e.pdf_url); } catch {}
        check(u && u.protocol === 'https:' && !u.username && !u.password && e.pdf_url.length <= 4000, 'URL do PDF inválida.');
      }
      if (e.meio === 'pix') check(validString(e.pix_emv, 2000), 'Código Pix ausente.');
      if (e.meio === 'boleto') check(validString(e.linha_digitavel, 2000) || validString(e.pdf_url, 4000), 'Dados do boleto ausentes.');
      const c = getCharge(cid, e.referencia);
      if (c.status === 'sem_cobranca') fail(409, 'COBRANCA_INVALIDA', 'Este período não possui cobrança.');
      if (c.emissao?.erp_titulo_id && c.emissao.erp_titulo_id !== e.erp_titulo_id) {
        fail(409, 'COBRANCA_CONFLITANTE', 'Esta cobrança já está vinculada a outro título do ERP.');
      }
      c.meio = e.meio;
      c.emissao = {
        erp_titulo_id: e.erp_titulo_id, meio: e.meio, vencimento: e.vencimento,
        pix_emv: e.pix_emv ?? null, linha_digitavel: e.linha_digitavel ?? null, pdf_url: e.pdf_url ?? null,
      };
      if (c.status === 'solicitada') c.status = 'emitida';
      saveCharge(c);
      return { status: 'aplicado', referencia: c.id };
    }

    if (e.tipo === 'cobranca.cancelada') {
      onlyKeys(e, [...baseKeys, 'referencia', 'motivo'], 'Cancelamento');
      check(validString(e.referencia, 120) && validString(e.motivo, 1000));
      const c = getCharge(cid, e.referencia);
      if (c.status === 'cancelada') return { status: 'duplicado', referencia: c.id };
      if (!['solicitada', 'emitida'].includes(c.status) || (c.pago_centavos ?? 0) > 0) {
        fail(409, 'COBRANCA_INVALIDA', 'Somente cobranças não pagas podem ser canceladas.');
      }
      c.status = 'cancelada';
      c.motivo = e.motivo;
      saveCharge(c);
      return { status: 'aplicado', referencia: c.id };
    }

    if (e.tipo === 'divida.regularizada') {
      onlyKeys(e, [...baseKeys, 'regularizacao_id', 'valor_centavos', 'motivo'], 'Regularização');
      check(validString(e.regularizacao_id, 120) && validString(e.motivo, 1000));
      positive(e.valor_centavos);
      const previous = record(cid, 'regularizacao', e.regularizacao_id);
      if (previous) {
        if (previous.valor_centavos !== e.valor_centavos || previous.motivo !== e.motivo) {
          fail(409, 'REGULARIZACAO_CONFLITANTE', 'Regularização já registrada com outro conteúdo.');
        }
        return { status: 'duplicado', regularizacao_id: e.regularizacao_id };
      }
      const a = adjustments(cid);
      if (e.valor_centavos > a.divida) fail(409, 'REGULARIZACAO_EXCEDENTE', 'Valor maior que a dívida de estorno.');
      setAdjustments(cid, { divida: a.divida - e.valor_centavos, credito: a.credito });
      putRecord(cid, 'regularizacao', e.regularizacao_id, { valor_centavos: e.valor_centavos, motivo: e.motivo });
      ledger(cid, 'regularizacao', e.valor_centavos, 'pre_pago', null, 'Regularização de dívida de estorno');
      return { status: 'aplicado', regularizacao_id: e.regularizacao_id, divida_centavos: a.divida - e.valor_centavos };
    }

    if (e.tipo === 'nfse.emitida') {
      onlyKeys(e, [...baseKeys, 'referencia', 'numero', 'valor_centavos'], 'NFS-e');
      const numero = typeof e.numero === 'number' && Number.isSafeInteger(e.numero) ? String(e.numero) : e.numero;
      check(validString(e.referencia, 200) && validString(numero, 120) && isMoney(e.valor_centavos));
      const other = one('SELECT empresa_id FROM cobrancas WHERE id=?', e.referencia);
      if (other && other.empresa_id !== cid) fail(404, 'NAO_ENCONTRADO', 'Cobrança não encontrada nesta empresa.');
      const previous = one('SELECT * FROM notas_fiscais WHERE empresa_id=? AND referencia=? AND numero=?', cid, e.referencia, numero);
      if (previous) {
        if (previous.valor !== e.valor_centavos) fail(409, 'NFSE_CONFLITANTE', 'NFS-e já registrada com outro valor.');
        return { status: 'duplicado', nfse_id: previous.id };
      }
      const id = randomUUID();
      run('INSERT INTO notas_fiscais(id,empresa_id,referencia,numero,valor,criado) VALUES(?,?,?,?,?,?)',
        id, cid, e.referencia, numero, e.valor_centavos, now());
      return { status: 'aplicado', nfse_id: id };
    }
    if (e.tipo === 'nfse.cancelada') {
      onlyKeys(e, [...baseKeys, 'referencia', 'numero'], 'Cancelamento de NFS-e');
      const numero = typeof e.numero === 'number' && Number.isSafeInteger(e.numero) ? String(e.numero) : e.numero;
      check(validString(e.referencia, 200) && validString(numero, 120));
      const invoice = one('SELECT * FROM notas_fiscais WHERE empresa_id=? AND referencia=? AND numero=?', cid, e.referencia, numero);
      if (!invoice) fail(404, 'NAO_ENCONTRADO', 'NFS-e não encontrada nesta empresa.');
      if (record(cid, 'nfse_cancelada', invoice.id)) return { status: 'duplicado', nfse_id: invoice.id };
      putRecord(cid, 'nfse_cancelada', invoice.id, { cancelada_em: now() });
      return { status: 'aplicado', nfse_id: invoice.id };
    }
    fail(400, 'ENTRADA_INVALIDA', 'Tipo de evento não suportado.');
  }

  function ensureStart(cid) {
    const key = `faturamento_inicio:${cid}`;
    let row = one('SELECT valor FROM meta WHERE chave=?', key);
    if (!row) {
      const config = currentConfig(cid);
      if (!config) return null;
      run('INSERT INTO meta(chave,valor) VALUES(?,?)', key, now());
      row = { valor: now() };
    }
    return row.valor;
  }

  function nextCycle(cid) {
    const start = ensureStart(cid);
    if (!start) return null;
    const last = one("SELECT * FROM cobrancas WHERE empresa_id=? AND tipo='fechamento' ORDER BY periodo DESC LIMIT 1", cid);
    if (last) {
      const previous = decodeCharge(last);
      const firstDay = addDays(previous.periodo, 1);
      const config = configAt(cid, previous.fim) ?? currentConfig(cid);
      if (!config) return null;
      const day = config.faturamento.dia_fechamento ?? 31;
      const endDay = closingOnOrAfter(firstDay, day);
      return { periodo: endDay, inicio: previous.fim, fim: startOfDay(addDays(endDay, 1)) };
    }
    const config = configAt(cid, start) ?? currentConfig(cid);
    if (!config) return null;
    const day = config.faturamento.dia_fechamento ?? 31;
    const endDay = closingOnOrAfter(localDay(start), day);
    return { periodo: endDay, inicio: startOfDay(cycleStart(endDay, day)), fim: startOfDay(addDays(endDay, 1)) };
  }

  function closeCycle(cid, cycle) {
    if (cycle.fim > now()) fail(409, 'PERIODO_ABERTO', 'Somente períodos encerrados podem ser fechados.');
    const endInstant = new Date(Date.parse(cycle.fim) - 1).toISOString();
    const config = configAt(cid, endInstant) ?? currentConfig(cid);
    if (!config) fail(403, 'SEM_CONFIGURACAO', 'Aguardando a configuração de faturamento do ERP AHR.');

    const list = consultations(cid);
    if (list.some((c) => c.status === 'em_processamento' && c.criado_em < cycle.fim)) {
      fail(409, 'CONSULTA_EM_PROCESSAMENTO', 'Há consultas em processamento neste período. Tente novamente após a conclusão.');
    }
    const eligible = list.filter((c) => c.modalidade === 'pos_pago' && !c.fechamento_id &&
      c.status !== 'em_processamento' && (c.finalizado_em ?? c.criado_em) < cycle.fim);

    const items = new Map();
    for (const c of eligible) {
      if (c.estornada) continue;
      let legacyPaid = c.pago_legado_centavos ?? 0;
      for (const item of Object.values(c.itens)) {
        const delivered = ['sucesso', 'nada_consta'].includes(item.status) && !item.cache && !item.incluido_no_serasa;
        if (!delivered) continue;
        let value = item.cobrado_centavos ?? 0;
        const deducted = Math.min(value, legacyPaid);
        value -= deducted;
        legacyPaid -= deducted;
        const entry = items.get(item.produto) ?? { produto: item.produto, quantidade: 0, franquia: 0, valor_centavos: 0 };
        entry.quantidade++;
        if (item.franquia) entry.franquia++;
        entry.valor_centavos += value;
        items.set(item.produto, entry);
      }
    }

    const adjustment = record(cid, 'ajuste_pospago', 'pendente')?.valor ?? 0;
    if (adjustment) {
      items.set('ajuste_estorno', { produto: 'ajuste_estorno', quantidade: 1, franquia: 0, valor_centavos: adjustment });
    }
    let consumo = [...items.values()].reduce((s, i) => s + i.valor_centavos, 0);
    const a = adjustments(cid);
    let modalidade = config.faturamento.modalidade;
    // Outstanding postpaid consumption remains billable if the company changes modality.
    if (modalidade === 'pre_pago' && consumo > 0) modalidade = 'pos_pago';
    let mensalidade = config.ativo ? (config.mensalidade_centavos ?? 0) : 0;
    let credito = 0;

    if (modalidade === 'pos_pago') {
      credito = Math.min(a.credito, consumo + mensalidade);
      let left = credito;
      for (const item of items.values()) {
        const d = Math.min(left, item.valor_centavos);
        item.valor_centavos -= d;
        left -= d;
      }
      const consumptionCredit = credito - left;
      consumo -= consumptionCredit;
      mensalidade -= left;
      const w = wallet(cid);
      const reduction = Math.min(w.pospago_usado, credito);
      run('UPDATE empresas SET pospago_usado=pospago_usado-?+? WHERE id=?',
        reduction, config.ativo ? (config.mensalidade_centavos ?? 0) : 0, cid);
      setAdjustments(cid, { divida: a.divida, credito: a.credito - credito });
    } else if (a.credito > 0) {
      creditPrepaid(cid, a.credito);
      ledger(cid, 'credito', a.credito, 'pre_pago', null, 'Transferência de crédito pós-pago para o saldo pré-pago');
      // The original postpaid debt is settled by paying the original invoice.
      setAdjustments(cid, { divida: a.divida, credito: 0 });
    }

    if (modalidade === 'pre_pago') {
      items.clear();
      consumo = 0;
    }
    const total = consumo + mensalidade;
    const c = {
      id: randomUUID(), empresa_id: cid, tipo: 'fechamento',
      status: total > 0 ? 'solicitada' : 'sem_cobranca',
      criado_em: now(), ...cycle, modalidade,
      meio: config.faturamento.meio,
      vencimento: dueDate(cycle.periodo, config.faturamento.dia_vencimento ?? 10),
      centro_custo: config.faturamento.centro_custo ?? null,
      itens: [...items.values()], consumo_centavos: consumo,
      mensalidade_centavos: mensalidade, credito_centavos: credito,
      valor_centavos: total, pago_centavos: 0, estornado_centavos: 0,
      versao_configuracao: config.versao,
      ...(local ? { local: true } : {}),
    };
    saveCharge(c, true);
    for (const consultation of eligible) {
      consultation.fechamento_id = c.id;
      writeConsultation(consultation);
    }
    if (adjustment) putRecord(cid, 'ajuste_pospago', 'pendente', { valor: 0 });
    if (modalidade === 'pos_pago' && config.ativo && config.mensalidade_centavos) {
      ledger(cid, 'mensalidade', config.mensalidade_centavos, 'pos_pago', null, `Mensalidade do período até ${c.periodo}`);
    }
    if (total > 0) {
      enqueue(cid, event(cid, 'fechamento.criado', {
        fechamento_id: c.id, periodo: c.periodo, inicio: c.inicio, fim: c.fim,
        modalidade: c.modalidade, meio: c.meio, vencimento: c.vencimento,
        centro_custo: c.centro_custo, itens: c.itens,
        consumo_centavos: c.consumo_centavos, mensalidade_centavos: c.mensalidade_centavos,
        valor_centavos: c.valor_centavos, versao_configuracao: c.versao_configuracao,
      }), `fechamento:${c.id}`);
      simulateIssue(c);
    }
    return c;
  }

  function pendingCycles(cid) {
    return transaction(() => {
      const result = [];
      const first = nextCycle(cid);
      if (!first) return result;
      let cycle = first;
      // Show the next cycle; subsequent manual closures follow chronological order.
      while (cycle.fim <= now() && result.length < 120) {
        result.push(cycle);
        const config = configAt(cid, cycle.fim) ?? currentConfig(cid);
        const day = config?.faturamento.dia_fechamento ?? 31;
        const endDay = closingOnOrAfter(addDays(cycle.periodo, 1), day);
        cycle = { periodo: endDay, inicio: cycle.fim, fim: startOfDay(addDays(endDay, 1)) };
      }
      return result;
    });
  }

  function manualClose(cid, periodo) {
    requireIntegration();
    check(validDay(periodo), 'Informe a data final do período.');
    return transaction(() => {
      const existing = one("SELECT * FROM cobrancas WHERE empresa_id=? AND tipo='fechamento' AND periodo=?", cid, periodo);
      if (existing) return { duplicado: true, fechamento: view(decodeCharge(existing)) };
      const cycles = pendingCycles(cid);
      if (!cycles.some((c) => c.periodo === periodo)) {
        fail(409, 'PERIODO_INVALIDO', 'Selecione um período encerrado e ainda não fechado.');
      }
      let result;
      for (const cycle of cycles) {
        result = closeCycle(cid, cycle);
        if (cycle.periodo === periodo) break;
      }
      return { duplicado: false, fechamento: view(result) };
    });
  }

  function summary(cid, month) {
    const [start, end] = monthRange(month);
    const list = consultations(cid).filter((c) => c.criado_em >= start && c.criado_em < end);
    const refunds = all("SELECT dados FROM financeiro_registros WHERE empresa_id=? AND tipo='estorno_consulta' AND criado>=? AND criado<?", cid, start, end)
      .map((r) => unpack(r.dados, 'financeiro_registros'));
    const costs = all(`SELECT fornecedor,COUNT(*) AS quantidade,SUM(custo) AS custo
      FROM tentativas_fornecedor WHERE empresa_id=? AND criado>=? AND criado<?
      GROUP BY fornecedor ORDER BY fornecedor`, cid, start, end);
    return {
      erp_cliente_id: companies.get(cid).erp_cliente_id,
      mes: month,
      quantidade: list.length,
      consumido_centavos: list.reduce((s, c) => s + (c.cobranca?.cobrado_centavos ?? 0), 0),
      consumido_pre_pago_centavos: list.filter((c) => c.modalidade === 'pre_pago' && !c.estornada)
        .reduce((s, c) => s + (c.cobranca?.cobrado_centavos ?? 0), 0),
      estornado_centavos: refunds.reduce((s, r) => s + r.valor_centavos, 0),
      custos: costs.map((r) => ({
        fornecedor: r.fornecedor, quantidade: Number(r.quantidade),
        custo_centavos: Math.round(Number(r.custo) * 10000) / 10000,
      })),
      carteira: contractWallet(cid),
    };
  }

  function sendSummary(cid, month, automatic = false) {
    validMonth(month);
    if (local) fail(410, 'INTEGRACAO_ANTERIOR', 'O envio de consumo por empresa foi substituído pelo resumo mensal agregado da Acesys.');
    if (!enabled) fail(503, 'INTEGRACAO_DESATIVADA', 'A integração de cobrança com o ERP AHR não está habilitada.');
    return transaction(() => {
      const e = event(cid, 'consumo.resumo', summary(cid, month));
      const id = enqueue(cid, e, automatic ? `resumo:${cid}:${month}` : `resumo-manual:${e.evento_id}`);
      return { evento_id: id, resumo: summary(cid, month) };
    });
  }

  function reconcile(cid, e) {
    onlyKeys(e, [...baseKeys, 'mes'], 'Conciliação');
    const [start, end] = monthRange(e.mes);
    return {
      status: 'ok',
      carteira: contractWallet(cid),
      cobrancas: charges(cid)
        .filter((c) => c.criado_em >= start && c.criado_em < end && c.status !== 'sem_cobranca')
        .map((c) => ({
          referencia: c.id, tipo: c.tipo, valor_centavos: c.valor_centavos,
          status: c.status, pago_centavos: c.pago_centavos ?? 0,
          estornado_centavos: c.estornado_centavos ?? 0,
        })),
      resumo: summary(cid, e.mes),
      consultas: consultations(cid).filter((c) => c.criado_em >= start && c.criado_em < end)
        .map((c) => ({
          consulta_id: c.id, criado_em: c.criado_em, modalidade: c.modalidade,
          valor_centavos: c.cobranca?.cobrado_centavos ?? 0, estornada: Boolean(c.estornada),
        })),
    };
  }

  function franchiseUsed(cid, product, date = now()) {
    const [start, end] = monthRange(localMonth(date));
    let used = 0;
    for (const c of consultations(cid, start, end)) {
      const item = c.itens?.[product];
      if (!item?.franquia) continue;
      if (c.status === 'em_processamento' || item.franquia_utilizada) used++;
    }
    return used;
  }

  function franchiseAvailable(cid, product, config) {
    const limit = config.franquias?.[product] ?? 0;
    return limit > 0 ? Math.max(0, limit - franchiseUsed(cid, product)) : 0;
  }

  function alerts(cid) {
    const config = currentConfig(cid);
    const w = wallet(cid);
    const result = [];
    const threshold = config?.alerta_saldo_centavos;
    if (config?.faturamento.modalidade === 'pre_pago' && threshold != null && w.saldo <= threshold) {
      result.push({ tipo: 'saldo_baixo', mensagem: 'O saldo da empresa está baixo. Solicite uma recarga para continuar consultando.' });
    }
    if (adjustments(cid).divida > 0) {
      result.push({ tipo: 'divida', mensagem: 'Há uma dívida decorrente de estorno. As consultas pagas estão bloqueadas até a regularização.' });
    }
    return result;
  }

  function initialize(cid) {
    if (active) ensureStart(cid);
  }

  function tick() {
    if (!active || closed) return;
    for (const cid of companies.keys()) {
      try {
        transaction(() => {
          if (!ensureStart(cid)) return;
          for (let i = 0; i < 120; i++) {
            const cycle = nextCycle(cid);
            if (!cycle || cycle.fim > now()) break;
            closeCycle(cid, cycle);
          }
          if (enabled && !local) {
            const start = ensureStart(cid);
            const previous = addMonths(localMonth(now()), -1);
            let month = localMonth(start);
            for (let i = 0; month <= previous && i < 120; i++, month = addMonths(month, 1)) {
              if (!one('SELECT id FROM saida_erp WHERE chave=?', `resumo:${cid}:${month}`)) {
                sendSummary(cid, month, true);
              }
            }
          }
        });
      } catch (err) {
        if (err.codigo !== 'CONSULTA_EM_PROCESSAMENTO') {
          console.error('Falha no fechamento automático do portal:', err?.codigo ?? err?.name ?? 'Error');
        }
      }
    }
  }

  async function flush({ force = false } = {}) {
    if (!enabled || closed || local) return;
    if (flushing) return flushing;
    flushing = (async () => {
      const rows = all(`SELECT * FROM saida_erp WHERE status='pendente' ${force ? '' : 'AND proxima<=?'} ORDER BY criado, id LIMIT 100`,
        ...(force ? [] : [Date.parse(now())]));
      for (const row of rows) {
        if (closed) break;
        let status = 'pendente';
        let error = null;
        try {
          const body = JSON.stringify(unpack(row.dados, 'saida_erp'));
          const timestamp = new Date().toISOString();
          const response = await fetchImpl(`${erpUrl}/api/integracoes/portal/eventos`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Integracao-Timestamp': timestamp,
              'X-Integracao-Assinatura': sign(outboundSecret, timestamp, body),
            },
            body,
            redirect: 'error',
            signal: AbortSignal.timeout(Number(env.PORTAL_ERP_TIMEOUT_MS ?? 10000)),
          });
          if (response.status === 200) {
            const data = await response.json();
            if (data?.ok === true) status = 'enviado';
            else error = 'RESPOSTA_INVALIDA';
          } else {
            error = `HTTP_${response.status}`;
            if (response.status === 409) status = 'conflito';
            await response.body?.cancel().catch(() => {});
          }
        } catch {
          error = 'FALHA_COMUNICACAO';
        }
        const attempts = row.tentativas + 1;
        const delay = Math.min(3600_000, 5000 * (2 ** Math.min(attempts - 1, 10)));
        run('UPDATE saida_erp SET status=?,tentativas=?,proxima=?,erro=?,enviado=? WHERE id=?',
          status, attempts, Date.parse(now()) + delay, error, status === 'enviado' ? now() : null, row.id);
      }
    })();
    try { await flushing; } finally { flushing = null; }
  }

  function retry(cid) {
    requireIntegration();
    run("UPDATE saida_erp SET status='pendente',proxima=0 WHERE empresa_id=? AND status IN ('pendente','conflito')", cid);
  }

  function overview(cid, month = localMonth(now())) {
    validMonth(month);
    const a = adjustments(cid);
    const config = currentConfig(cid);
    return {
      integracao: local ? 'acesys' : enabled ? 'ativa' : simulated ? 'demonstracao' : 'desativada',
      cobrancas: charges(cid).filter((c) => c.status !== 'sem_cobranca').map(view),
      notas_fiscais: all('SELECT id,referencia,numero,valor,criado FROM notas_fiscais WHERE empresa_id=? ORDER BY criado DESC', cid)
        .map((n) => {
          const cancelled = record(cid, 'nfse_cancelada', n.id);
          return {
            id: n.id, referencia: n.referencia, numero: n.numero, valor_centavos: n.valor, criado_em: n.criado,
            status: cancelled ? 'cancelada' : 'emitida',
            ...(cancelled ? { cancelada_em: cancelled.cancelada_em } : {}),
          };
        }),
      periodos_pendentes: active ? pendingCycles(cid) : [],
      resumo: summary(cid, month),
      divida_estorno_centavos: a.divida,
      credito_proximo_fechamento_centavos: a.credito,
      franquias: Object.fromEntries(Object.entries(config?.franquias ?? {}).map(([p, total]) => [p, {
        total, utilizadas: franchiseUsed(cid, p), restantes: franchiseAvailable(cid, p, config),
      }])),
      alertas: alerts(cid),
      envios_pendentes: all("SELECT id,status,tentativas,erro,criado FROM saida_erp WHERE empresa_id=? AND status NOT IN ('enviado','cancelado') ORDER BY criado", cid),
    };
  }

  function confirmLocalPayment(cid, reference, paymentId) {
    if (!local) throw new Error('Pagamento local indisponível neste modo.');
    check(validString(paymentId, 120), 'Informe uma referência única para o pagamento.');
    return transaction(() => {
      const c = getCharge(cid, reference);
      if (!c.local) fail(409, 'COBRANCA_INVALIDA', 'Esta cobrança pertence à integração anterior com o ERP AHR.');
      const previous = one('SELECT dados FROM pagamentos WHERE empresa_id=? AND pagamento_id=?', cid, paymentId);
      if (previous) {
        if (JSON.parse(previous.dados).referencia === reference) return { status: 'duplicado', cobranca: view(c) };
        fail(409, 'PAGAMENTO_CONFLITANTE', 'Esta referência de pagamento já foi utilizada.');
      }
      const result = payment(cid, {
        evento_id: randomUUID(), tipo: 'pagamento.confirmado',
        erp_cliente_id: wallet(cid).erp_cliente_id,
        pagamento_id: paymentId, valor_pago_centavos: remaining(c),
        modalidade: c.modalidade, referencia: c.id,
      });
      run("UPDATE lancamentos SET descricao=? WHERE id=(SELECT MAX(id) FROM lancamentos WHERE empresa_id=?)",
        'Pagamento recebido pela Acesys', cid);
      return { ...result, cobranca: view(getCharge(cid, reference)) };
    });
  }

  function cancelLocalCharge(cid, reference, motivo) {
    return transaction(() => {
      const c = getCharge(cid, reference);
      if (!c.local) fail(409, 'COBRANCA_INVALIDA', 'Esta cobrança pertence à integração anterior com o ERP AHR.');
      return receive(cid, {
        evento_id: randomUUID(), tipo: 'cobranca.cancelada',
        erp_cliente_id: wallet(cid).erp_cliente_id, referencia: reference, motivo,
      });
    });
  }

  return {
    confirmLocalPayment, cancelLocalCharge, refundConsultation: consultationRefund,
    enabled, simulated, active, initialize, requestTopup, getCharge, view, receive, reconcile,
    summary, sendSummary, manualClose, tick, flush, retry, overview, adjustments,
    franchiseAvailable, franchiseUsed, alerts, contractWallet,
    async close() {
      closed = true;
      if (flushing) await flushing;
    },
  };
}
