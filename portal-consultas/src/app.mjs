import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAcesys, publicRecord } from './acesys.mjs';
import { PRODUCTS, allowedProduct, createSimulatedProviders, includedProtests } from './providers.mjs';
import { demoCompanies, demoUsers, DEMO_PASSWORD } from './demo.mjs';
import {
  HttpError, fail, sha256, now, hashPassword, verifyPassword, sign, verifySignature,
  documentType, monthStart, isObject, isMoney,
} from './util.mjs';

const portalDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const productExists = (p) => typeof p === 'string' && Object.hasOwn(PRODUCTS, p);
const validString = (v, max = 200) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const success = (r) => r && ['sucesso', 'nada_consta'].includes(r.status);

export function demoConfig(company) {
  const postpaid = company.id === 'beta';
  return {
    evento_id: `demo-inicial-${company.id}`,
    tipo: 'cliente.configuracao_alterada',
    erp_cliente_id: company.erp_cliente_id,
    versao: 1,
    vigente_desde: '2026-01-01T00:00:00-03:00',
    ativo: true,
    produtos: Object.entries(PRODUCTS)
      .filter(([p]) => !(postpaid && p === 'protestos'))
      .map(([produto, p]) => ({ produto, preco_centavos: postpaid && produto === 'serasa' ? 1000 : p.preco })),
    limite_mensal_centavos: 100000,
    faturamento: postpaid
      ? { modalidade: 'pos_pago', meio: 'boleto', limite_credito_centavos: 50000, dia_fechamento: 30, dia_vencimento: 10 }
      : { modalidade: 'pre_pago', meio: 'pix' },
  };
}

function parseDate(value) {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !Number.isFinite(Date.parse(value))) {
    fail(400, 'ENTRADA_INVALIDA', 'Data inválida. Use ISO 8601 com fuso horário.');
  }
  return new Date(value).toISOString();
}

function onlyKeys(obj, keys, label) {
  if (!isObject(obj)) fail(400, 'ENTRADA_INVALIDA', `${label} inválido.`);
  const unknown = Object.keys(obj).filter((k) => !keys.includes(k));
  if (unknown.length) fail(400, 'ENTRADA_INVALIDA', `${label}: campos não suportados: ${unknown.join(', ')}.`);
}

function validateConfig(e) {
  onlyKeys(e, [
    'evento_id', 'tipo', 'erp_cliente_id', 'versao', 'vigente_desde', 'ativo',
    'produtos', 'limite_mensal_centavos', 'faturamento',
  ], 'Configuração');
  if (!Number.isSafeInteger(e.versao) || e.versao < 1 || typeof e.ativo !== 'boolean') {
    fail(400, 'ENTRADA_INVALIDA', 'Versão ou situação da configuração inválida.');
  }
  const vigente = parseDate(e.vigente_desde);
  if (!Array.isArray(e.produtos) || e.produtos.length > Object.keys(PRODUCTS).length) {
    fail(400, 'ENTRADA_INVALIDA', 'Lista de produtos inválida.');
  }
  const seen = new Set();
  for (const p of e.produtos) {
    onlyKeys(p, ['produto', 'preco_centavos', 'limite_mensal_centavos'], 'Produto');
    if (!productExists(p.produto) || seen.has(p.produto) || !isMoney(p.preco_centavos)) {
      fail(400, 'ENTRADA_INVALIDA', 'Produto ou preço inválido.');
    }
    if (p.limite_mensal_centavos !== undefined && p.limite_mensal_centavos !== null && !isMoney(p.limite_mensal_centavos)) {
      fail(400, 'ENTRADA_INVALIDA', 'Limite mensal do produto inválido.');
    }
    seen.add(p.produto);
  }
  if (e.limite_mensal_centavos !== null && !isMoney(e.limite_mensal_centavos)) {
    fail(400, 'ENTRADA_INVALIDA', 'Informe limite_mensal_centavos como valor inteiro ou null.');
  }
  const b = e.faturamento;
  onlyKeys(b, [
    'modalidade', 'meio', 'limite_credito_centavos', 'dia_fechamento', 'dia_vencimento',
    'contato_cobranca', 'emissao', 'centro_custo',
  ], 'Faturamento');
  if (!['pre_pago', 'pos_pago'].includes(b.modalidade) || !['pix', 'boleto'].includes(b.meio)) {
    fail(400, 'ENTRADA_INVALIDA', 'Modalidade ou meio de faturamento inválido.');
  }
  if (b.modalidade === 'pos_pago' && !isMoney(b.limite_credito_centavos)) {
    fail(400, 'ENTRADA_INVALIDA', 'O pós-pago exige limite de crédito.');
  }
  if (b.limite_credito_centavos !== undefined && !isMoney(b.limite_credito_centavos)) {
    fail(400, 'ENTRADA_INVALIDA', 'Limite de crédito inválido.');
  }
  for (const k of ['dia_fechamento', 'dia_vencimento']) {
    if (b[k] !== undefined && (!Number.isInteger(b[k]) || b[k] < 1 || b[k] > 31)) {
      fail(400, 'ENTRADA_INVALIDA', `${k} deve estar entre 1 e 31.`);
    }
  }
  for (const k of ['contato_cobranca', 'centro_custo']) {
    if (b[k] !== undefined && b[k] !== null && !validString(b[k])) fail(400, 'ENTRADA_INVALIDA', `${k} inválido.`);
  }
  if (b.emissao !== undefined && !['automatica', 'aprovacao'].includes(b.emissao)) {
    fail(400, 'ENTRADA_INVALIDA', 'Tipo de emissão inválido.');
  }
  return { ...e, vigente_desde: vigente };
}

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS meta (chave TEXT PRIMARY KEY, valor TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS empresas (
      id TEXT PRIMARY KEY, nome TEXT NOT NULL, erp_cliente_id TEXT NOT NULL UNIQUE,
      saldo INTEGER NOT NULL DEFAULT 0 CHECK(saldo >= 0),
      reservado INTEGER NOT NULL DEFAULT 0 CHECK(reservado >= 0),
      pospago_usado INTEGER NOT NULL DEFAULT 0 CHECK(pospago_usado >= 0),
      pospago_reservado INTEGER NOT NULL DEFAULT 0 CHECK(pospago_reservado >= 0)
    );
    CREATE TABLE IF NOT EXISTS usuarios (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      email TEXT NOT NULL UNIQUE, nome TEXT NOT NULL, senha TEXT NOT NULL,
      perfil TEXT NOT NULL CHECK(perfil IN ('completo','cadastral'))
    );
    CREATE TABLE IF NOT EXISTS sessoes (
      token TEXT PRIMARY KEY, usuario_id TEXT NOT NULL REFERENCES usuarios(id),
      criado INTEGER NOT NULL, ultimo INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS configuracoes (
      empresa_id TEXT NOT NULL REFERENCES empresas(id), versao INTEGER NOT NULL,
      vigente_desde TEXT NOT NULL, dados TEXT NOT NULL,
      PRIMARY KEY(empresa_id, versao)
    );
    CREATE TABLE IF NOT EXISTS eventos (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      hash TEXT NOT NULL, resposta TEXT NOT NULL, criado TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pagamentos (
      empresa_id TEXT NOT NULL REFERENCES empresas(id), pagamento_id TEXT NOT NULL,
      dados TEXT NOT NULL, PRIMARY KEY(empresa_id, pagamento_id)
    );
    CREATE TABLE IF NOT EXISTS orcamentos (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      usuario_id TEXT NOT NULL REFERENCES usuarios(id), dados TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS consultas (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      usuario_id TEXT NOT NULL REFERENCES usuarios(id),
      orcamento_id TEXT NOT NULL UNIQUE REFERENCES orcamentos(id),
      chave TEXT NOT NULL, criado TEXT NOT NULL, dados TEXT NOT NULL,
      UNIQUE(empresa_id, chave)
    );
    CREATE INDEX IF NOT EXISTS consultas_empresa ON consultas(empresa_id, criado);
    CREATE TABLE IF NOT EXISTS lancamentos (
      id INTEGER PRIMARY KEY AUTOINCREMENT, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      tipo TEXT NOT NULL, valor INTEGER NOT NULL, modalidade TEXT NOT NULL,
      consulta_id TEXT, descricao TEXT NOT NULL, criado TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cache (
      empresa_id TEXT NOT NULL REFERENCES empresas(id), chave TEXT NOT NULL,
      expira INTEGER NOT NULL, dados TEXT NOT NULL, PRIMARY KEY(empresa_id, chave)
    );
  `);
  return db;
}

export function createApp(options = {}) {
  const demo = options.demo === true;
  const companiesList = options.companies ?? (demo ? demoCompanies() : []);
  const companies = new Map();
  const erpIds = new Set();
  for (const c of companiesList) {
    if (!validString(c.id, 80) || !validString(c.nome) || !validString(c.erp_cliente_id) ||
        companies.has(c.id) || erpIds.has(c.erp_cliente_id)) {
      throw new Error('Empresa inválida ou duplicada na configuração.');
    }
    if (!c.fonte || !['demo', 'firebird'].includes(c.fonte.tipo)) throw new Error(`Fonte inválida para ${c.id}.`);
    if (!demo && c.fonte.tipo === 'demo') throw new Error('Dados de demonstração exigem o modo demo.');
    companies.set(c.id, c);
    erpIds.add(c.erp_cliente_id);
  }

  const db = openDatabase(options.dbPath ?? ':memory:');
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const mode = demo ? 'demo' : 'firebird';
  const storedMode = one("SELECT valor FROM meta WHERE chave = 'modo'");
  if (storedMode && storedMode.valor !== mode) {
    db.close();
    throw new Error('Este banco pertence a outro modo de execução. Use bancos separados para demo e Firebird.');
  }

  const erpSecret = options.erpSecret ?? (demo ? randomBytes(32).toString('hex') : null);
  if (erpSecret && (typeof erpSecret !== 'string' || erpSecret.length < 32)) {
    db.close();
    throw new Error('PORTAL_ERP_SECRET deve ter pelo menos 32 caracteres.');
  }

  const acesys = options.acesys ?? createAcesys({ env: options.env ?? process.env });
  const providers = options.providers ?? createSimulatedProviders({ delayMs: options.delayMs ?? 350 });
  const pending = new Set();
  const limits = new Map();
  const dummyPassword = hashPassword(randomBytes(16).toString('hex'));

  function ledger(companyId, tipo, valor, modalidade, consultaId, descricao) {
    run('INSERT INTO lancamentos(empresa_id,tipo,valor,modalidade,consulta_id,descricao,criado) VALUES(?,?,?,?,?,?,?)',
      companyId, tipo, valor, modalidade, consultaId ?? null, descricao, now());
  }

  function currentConfig(companyId) {
    const row = one(
      'SELECT dados FROM configuracoes WHERE empresa_id=? AND vigente_desde<=? ORDER BY versao DESC LIMIT 1',
      companyId, now(),
    );
    return row ? JSON.parse(row.dados) : null;
  }

  function wallet(companyId) {
    return one('SELECT * FROM empresas WHERE id=?', companyId);
  }

  function saveConfig(companyId, config) {
    run('INSERT INTO configuracoes(empresa_id,versao,vigente_desde,dados) VALUES(?,?,?,?)',
      companyId, config.versao, config.vigente_desde, JSON.stringify(config));
  }

  function createUser({ email, nome, senha, empresa_id, perfil = 'completo' }) {
    if (!companies.has(empresa_id)) throw new Error('Empresa não encontrada.');
    if (!validString(email, 254) || !/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error('E-mail inválido.');
    if (typeof senha !== 'string' || senha.length < 8 || senha.length > 256) throw new Error('A senha deve ter entre 8 e 256 caracteres.');
    if (!['completo', 'cadastral'].includes(perfil)) throw new Error('Perfil inválido.');
    const id = randomUUID();
    run('INSERT INTO usuarios(id,empresa_id,email,nome,senha,perfil) VALUES(?,?,?,?,?,?)',
      id, empresa_id, email.trim().toLowerCase(), nome || email, hashPassword(senha), perfil);
    return id;
  }

  function saveConsultation(c) {
    run('UPDATE consultas SET dados=? WHERE id=? AND empresa_id=?', JSON.stringify(c), c.id, c.empresa_id);
  }

  function settle(c) {
    transaction(() => {
      const stored = one('SELECT dados FROM consultas WHERE id=? AND empresa_id=?', c.id, c.empresa_id);
      if (!stored || JSON.parse(stored.dados).status !== 'em_processamento') return;
      let charged = 0;
      for (const item of Object.values(c.itens)) {
        if (item.status === 'pendente') {
          item.status = 'falhou';
          item.erro = 'Consulta interrompida. O valor foi liberado.';
        }
        item.cobrado_centavos = success(item) && !item.incluido_no_serasa && !item.cache ? item.preco_centavos : 0;
        charged += item.cobrado_centavos;
      }
      const reserved = c.cobranca.reservado_centavos;
      const released = reserved - charged;
      if (c.modalidade === 'pre_pago') {
        run('UPDATE empresas SET reservado=reservado-?, saldo=saldo+? WHERE id=?', reserved, released, c.empresa_id);
      } else {
        run('UPDATE empresas SET pospago_reservado=pospago_reservado-?, pospago_usado=pospago_usado+? WHERE id=?',
          reserved, charged, c.empresa_id);
      }
      if (charged) ledger(c.empresa_id, 'cobranca', charged, c.modalidade, c.id, 'Cobrança dos blocos entregues');
      if (released) ledger(c.empresa_id, 'liberacao', released, c.modalidade, c.id, 'Liberação de valores não cobrados');
      c.cobranca = { reservado_centavos: reserved, cobrado_centavos: charged, liberado_centavos: released };
      const items = Object.values(c.itens);
      const ok = items.filter(success).length;
      c.status = ok === items.length ? 'concluida' : ok ? 'parcial' : 'falhou';
      c.finalizado_em = now();
      saveConsultation(c);
    });
  }

  try {
    transaction(() => {
      run("INSERT OR IGNORE INTO meta(chave,valor) VALUES('modo',?)", mode);
      for (const c of companies.values()) {
        const existing = wallet(c.id);
        if (existing && existing.erp_cliente_id !== c.erp_cliente_id) {
          throw new Error(`O vínculo da empresa ${c.id} com o ERP não pode ser alterado automaticamente.`);
        }
        run('INSERT INTO empresas(id,nome,erp_cliente_id) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET nome=excluded.nome',
          c.id, c.nome, c.erp_cliente_id);
      }
      if (demo && !one("SELECT valor FROM meta WHERE chave='demo_inicializado'")) {
        for (const c of companies.values()) {
          saveConfig(c.id, validateConfig(demoConfig(c)));
          if (c.id === 'alfa') {
            run('UPDATE empresas SET saldo=20000 WHERE id=?', c.id);
            ledger(c.id, 'recarga', 20000, 'pre_pago', null, 'Saldo inicial fictício');
          }
        }
        for (const u of demoUsers) {
          if (companies.has(u.empresa_id)) createUser({ ...u, senha: DEMO_PASSWORD });
        }
        run("INSERT INTO meta(chave,valor) VALUES('demo_inicializado','1')");
      }
    });
    for (const row of options.recover === false ? [] : all('SELECT dados FROM consultas')) {
      const c = JSON.parse(row.dados);
      if (c.status === 'em_processamento') {
        // Interrupted consultations are fully refunded; no partial result was finalized.
        for (const item of Object.values(c.itens)) {
          c.itens[item.produto] = {
            produto: item.produto, preco_centavos: item.preco_centavos,
            status: 'falhou', erro: 'Consulta interrompida pela reinicialização. Nenhum valor foi cobrado.',
          };
        }
        settle(c);
      }
    }
  } catch (err) {
    db.close();
    throw err;
  }

  function available(companyId, config = currentConfig(companyId)) {
    const w = wallet(companyId);
    if (config?.faturamento.modalidade === 'pos_pago') {
      return Math.max(0, config.faturamento.limite_credito_centavos - w.pospago_usado - w.pospago_reservado);
    }
    return w.saldo;
  }

  function requireConfig(companyId) {
    const config = currentConfig(companyId);
    if (!config) fail(403, 'SEM_CONFIGURACAO', 'Aguardando a configuração de faturamento do ERP AHR.');
    if (!config.ativo) fail(403, 'PORTAL_SUSPENSO', 'O portal desta empresa está suspenso no ERP AHR.');
    return config;
  }

  function fingerprint(r) {
    return sha256(JSON.stringify([
      r.fonte, r.numero, r.filial ?? null, r.documento, r.uf ?? null,
      r.data_nascimento ?? null, r.inscricao_estadual ?? null,
    ]));
  }

  function cacheKey(product, r) {
    return sha256(JSON.stringify([
      'v1', product, r.documento, r.uf ?? null,
      product === 'receita_cpf' ? r.data_nascimento ?? null : null,
      product === 'sintegra' ? r.inscricao_estadual ?? null : null,
    ]));
  }

  function cached(companyId, product, r) {
    const row = one('SELECT dados,expira FROM cache WHERE empresa_id=? AND chave=?', companyId, cacheKey(product, r));
    if (!row || row.expira <= Date.now()) return null;
    return { ...JSON.parse(row.dados), cache: true };
  }

  function putCache(companyId, product, r, result) {
    const ttl = product === 'receita_cnpj_base' ? 7 * 24 * 3600_000 : 24 * 3600_000;
    run(`INSERT INTO cache(empresa_id,chave,expira,dados) VALUES(?,?,?,?)
      ON CONFLICT(empresa_id,chave) DO UPDATE SET expira=excluded.expira,dados=excluded.dados`,
      companyId, cacheKey(product, r), Date.parse(result.consultado_em) + ttl, JSON.stringify(result));
  }

  function checkProduct(product, r, config, user) {
    if (!productExists(product)) fail(400, 'ENTRADA_INVALIDA', 'Tipo de consulta inválido.');
    const p = PRODUCTS[product];
    if (!allowedProduct(product, user)) fail(403, 'SEM_PERMISSAO', 'Seu usuário não tem permissão para consultas de crédito.');
    const configured = config.produtos.find((x) => x.produto === product);
    if (!configured) fail(403, 'SEM_PERMISSAO', `${p.nome} não está liberado para esta empresa.`);
    const type = documentType(r.documento);
    if (!type) fail(422, 'DADOS_COMPLEMENTARES_AUSENTES', 'O cadastro no Acesys não possui CNPJ ou CPF válido.');
    if (p.tipo && p.tipo !== type) fail(400, 'ENTRADA_INVALIDA', `${p.nome} não se aplica a este documento.`);
    if (product === 'sintegra' && !r.uf) fail(422, 'DADOS_COMPLEMENTARES_AUSENTES', 'O cadastro no Acesys não possui UF para consultar o Sintegra.');
    if (product === 'receita_cpf' && !r.data_nascimento) fail(422, 'DADOS_COMPLEMENTARES_AUSENTES', 'O cadastro no Acesys não possui data de nascimento para consultar o CPF.');
    return configured;
  }

  function monthlyUsage(companyId) {
    const rows = all('SELECT dados FROM consultas WHERE empresa_id=? AND criado>=?', companyId, monthStart());
    let total = 0;
    const products = {};
    for (const row of rows) {
      const c = JSON.parse(row.dados);
      for (const item of Object.values(c.itens)) {
        const value = c.status === 'em_processamento' ? item.preco_centavos : (item.cobrado_centavos ?? 0);
        total += value;
        products[item.produto] = (products[item.produto] ?? 0) + value;
      }
    }
    return { total, products };
  }

  function walletView(companyId) {
    const w = wallet(companyId);
    const config = currentConfig(companyId);
    return {
      modalidade: config?.faturamento.modalidade ?? null,
      disponivel_centavos: available(companyId, config),
      saldo_pre_pago_centavos: w.saldo,
      reservado_centavos: w.reservado + w.pospago_reservado,
      pospago_usado_centavos: w.pospago_usado,
      consumo_mensal_centavos: monthlyUsage(companyId).total,
      limite_mensal_centavos: config?.limite_mensal_centavos ?? null,
    };
  }

  function canView(c, user) {
    return user.perfil === 'completo' || !Object.keys(c.itens).some((p) => PRODUCTS[p]?.credito);
  }

  function consultationView(c, user) {
    const out = structuredClone(c);
    delete out.empresa_id;
    delete out.usuario_id;
    delete out.fingerprint;
    if (user.perfil !== 'completo') delete out.cadastro.referencias_bancarias;
    return out;
  }

  function receiveEvent(raw, timestamp, signature) {
    if (!erpSecret) fail(503, 'INTEGRACAO_DESATIVADA', 'Integração com o ERP AHR não configurada.');
    if (!verifySignature(erpSecret, timestamp, raw, signature)) {
      fail(401, 'NAO_AUTENTICADO', 'Assinatura inválida ou mensagem expirada.');
    }
    const e = parseJson(raw);
    if (!validString(e.evento_id, 120) || !validString(e.erp_cliente_id, 120)) {
      fail(400, 'ENTRADA_INVALIDA', 'Identificadores do evento inválidos.');
    }
    const company = [...companies.values()].find((c) => c.erp_cliente_id === e.erp_cliente_id);
    if (!company) fail(404, 'NAO_ENCONTRADO', 'Cliente do ERP não vinculado a uma empresa do portal.');
    const hash = sha256(raw);

    return transaction(() => {
      const previous = one('SELECT * FROM eventos WHERE id=?', e.evento_id);
      if (previous) {
        if (previous.hash !== hash || previous.empresa_id !== company.id) {
          fail(409, 'EVENTO_CONFLITANTE', 'Este identificador de evento já foi usado com outro conteúdo.');
        }
        return { ...JSON.parse(previous.resposta), duplicado: true };
      }

      let response;
      if (e.tipo === 'cliente.configuracao_alterada') {
        const config = validateConfig(e);
        const latest = one('SELECT MAX(versao) AS versao FROM configuracoes WHERE empresa_id=?', company.id)?.versao ?? 0;
        if (config.versao <= latest) {
          response = { status: 'ignorado', motivo: 'versao_antiga', versao: config.versao, ultima_versao: latest };
        } else {
          saveConfig(company.id, config);
          response = {
            status: config.vigente_desde > now() ? 'agendado' : 'aplicado',
            versao: config.versao,
          };
        }
      } else if (e.tipo === 'pagamento.confirmado') {
        onlyKeys(e, ['evento_id', 'tipo', 'erp_cliente_id', 'pagamento_id', 'valor_pago_centavos', 'modalidade'], 'Pagamento');
        if (!validString(e.pagamento_id, 120) || !isMoney(e.valor_pago_centavos) || e.valor_pago_centavos === 0 ||
            !['pre_pago', 'pos_pago'].includes(e.modalidade)) {
          fail(400, 'ENTRADA_INVALIDA', 'Pagamento inválido.');
        }
        const data = JSON.stringify({ valor: e.valor_pago_centavos, modalidade: e.modalidade });
        const paid = one('SELECT dados FROM pagamentos WHERE empresa_id=? AND pagamento_id=?', company.id, e.pagamento_id);
        if (paid) {
          if (paid.dados !== data) fail(409, 'PAGAMENTO_CONFLITANTE', 'Pagamento já registrado com outro conteúdo.');
          response = { status: 'duplicado', pagamento_id: e.pagamento_id };
        } else {
          const w = wallet(company.id);
          if (e.modalidade === 'pre_pago') {
            if (w.saldo + e.valor_pago_centavos > 1_000_000_000_000) fail(400, 'ENTRADA_INVALIDA', 'Saldo excede o limite permitido.');
            run('UPDATE empresas SET saldo=saldo+? WHERE id=?', e.valor_pago_centavos, company.id);
            ledger(company.id, 'recarga', e.valor_pago_centavos, 'pre_pago', null, 'Pagamento confirmado pelo ERP AHR');
          } else {
            if (e.valor_pago_centavos > w.pospago_usado) fail(409, 'PAGAMENTO_EXCEDENTE', 'Pagamento maior que o valor pós-pago em aberto.');
            run('UPDATE empresas SET pospago_usado=pospago_usado-? WHERE id=?', e.valor_pago_centavos, company.id);
            ledger(company.id, 'pagamento', e.valor_pago_centavos, 'pos_pago', null, 'Pagamento pós-pago confirmado pelo ERP AHR');
          }
          run('INSERT INTO pagamentos(empresa_id,pagamento_id,dados) VALUES(?,?,?)', company.id, e.pagamento_id, data);
          response = { status: 'aplicado', pagamento_id: e.pagamento_id };
        }
      } else {
        fail(400, 'ENTRADA_INVALIDA', 'Tipo de evento não suportado.');
      }
      run('INSERT INTO eventos(id,empresa_id,hash,resposta,criado) VALUES(?,?,?,?,?)',
        e.evento_id, company.id, hash, JSON.stringify(response), now());
      return response;
    });
  }

  async function processConsultation(c, r) {
    const companyId = c.empresa_id;
    const execute = async (product) => {
      const item = c.itens[product];
      try {
        let result;
        if (item.cache) {
          result = item.resultado_cache;
        } else {
          result = await providers.consultar(product, r);
          if (!success(result) || !isObject(result.dados)) throw new Error('Resposta inválida.');
          putCache(companyId, product, r, result);
        }
        delete item.resultado_cache;
        Object.assign(item, structuredClone(result));
      } catch {
        delete item.resultado_cache;
        item.status = 'falhou';
        item.erro = 'O fornecedor não entregou este resultado. Este bloco não será cobrado.';
        const previous = cached(companyId, product, r);
        if (previous) item.anterior = { ...previous, desatualizado: true };
      }
      saveConsultation(c);
    };

    try {
      const products = Object.keys(c.itens);
      const hasBoth = products.includes('serasa') && products.includes('protestos');
      const tasks = products.filter((p) => !(hasBoth && p === 'protestos')).map((p) => execute(p));
      if (hasBoth) {
        const serasaTask = tasks[products.filter((p) => p !== 'protestos').indexOf('serasa')];
        tasks.push((async () => {
          await serasaTask;
          const included = includedProtests(c.itens.serasa);
          if (included) {
            delete c.itens.protestos.resultado_cache;
            Object.assign(c.itens.protestos, included);
            putCache(companyId, 'protestos', r, included);
            saveConsultation(c);
          } else {
            await execute('protestos');
          }
        })());
      }
      await Promise.all(tasks);
    } catch {
      for (const item of Object.values(c.itens)) {
        delete item.resultado_cache;
        if (item.status === 'pendente') {
          item.status = 'falhou';
          item.erro = 'Não foi possível concluir este bloco.';
        }
      }
    }
    try {
      settle(c);
    } catch {
      console.error('Falha ao liquidar consulta; a reserva será recuperada na reinicialização.');
    }
  }

  function rateLimit(key, max, windowMs = 60_000) {
    const t = Date.now();
    if (limits.size > 10000) {
      for (const [k, v] of limits) if (v.until <= t) limits.delete(k);
    }
    let entry = limits.get(key);
    if (!entry || entry.until <= t) {
      entry = { count: 0, until: t + windowMs };
      limits.set(key, entry);
    }
    entry.count++;
    if (entry.count > max) {
      const err = new HttpError(429, 'LIMITE_EXCEDIDO', 'Muitas solicitações. Aguarde um momento e tente novamente.');
      err.retryAfter = Math.max(1, Math.ceil((entry.until - t) / 1000));
      throw err;
    }
  }

  function cookieToken(req) {
    const cookies = (req.headers.cookie ?? '').split(';');
    for (const cookie of cookies) {
      const [name, ...rest] = cookie.trim().split('=');
      if (name === 'portal_sessao') return rest.join('=');
    }
    return null;
  }

  function authenticate(req) {
    const token = cookieToken(req);
    if (!token) fail(401, 'NAO_AUTENTICADO', 'Entre no portal para continuar.');
    const hash = sha256(token);
    const s = one(`SELECT s.*,u.empresa_id,u.email,u.nome,u.perfil,u.id
      FROM sessoes s JOIN usuarios u ON u.id=s.usuario_id WHERE s.token=?`, hash);
    const t = Date.now();
    if (!s || t - s.ultimo > 30 * 60_000 || t - s.criado > 8 * 3600_000 || !companies.has(s.empresa_id)) {
      if (s) run('DELETE FROM sessoes WHERE token=?', hash);
      fail(401, 'NAO_AUTENTICADO', 'Sua sessão expirou. Entre novamente.');
    }
    const expected = req.headers['x-portal-empresa'];
    if (expected && expected !== s.empresa_id) {
      fail(409, 'SESSAO_ALTERADA', 'A sessão foi alterada em outra aba. Entre novamente.');
    }
    run('UPDATE sessoes SET ultimo=? WHERE token=?', t, hash);
    return { id: s.id, empresa_id: s.empresa_id, email: s.email, nome: s.nome, perfil: s.perfil };
  }

  function setCookie(res, value, maxAge) {
    res.setHeader('Set-Cookie', `portal_sessao=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${options.secureCookies ? '; Secure' : ''}`);
  }

  const staticFiles = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/style.css': ['style.css', 'text/css; charset=utf-8'],
  };

  async function handle(req, res) {
    const requestId = `req_${randomUUID()}`;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('Cache-Control', 'no-store');

    const send = (status, data, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
      res.end(JSON.stringify(data));
    };

    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const method = req.method;

      if (method === 'GET' && Object.hasOwn(staticFiles, path)) {
        const [file, type] = staticFiles[path];
        res.writeHead(200, { 'Content-Type': type });
        res.end(readFileSync(join(portalDir, 'public', file)));
        return;
      }
      if (method === 'GET' && path === '/api/v1/publico') {
        return send(200, {
          demo,
          ...(demo ? {
            usuarios: demoUsers.filter((u) => companies.has(u.empresa_id)).map((u) => ({
              ...u, empresa: companies.get(u.empresa_id).nome,
            })),
            senha: DEMO_PASSWORD,
          } : {}),
        });
      }

      if (method === 'POST' && path === '/api/v1/interno/erp/eventos') {
        const raw = await readBody(req);
        return send(200, receiveEvent(raw, req.headers['x-integracao-timestamp'], req.headers['x-integracao-assinatura']));
      }

      if (!path.startsWith('/api/v1/')) fail(404, 'NAO_ENCONTRADO', 'Página não encontrada.');

      let body = {};
      if (method === 'POST') {
        if (req.headers['x-portal-request'] !== '1') fail(403, 'CSRF', 'Solicitação não permitida.');
        if (req.headers.origin) {
          let originHost;
          try { originHost = new URL(req.headers.origin).host; } catch {}
          if (originHost !== req.headers.host) fail(403, 'CSRF', 'Origem da solicitação não permitida.');
        }
        body = parseJson(await readBody(req));
      }

      if (method === 'POST' && path === '/api/v1/auth/login') {
        if (!validString(body.email, 254) || typeof body.senha !== 'string' || body.senha.length > 256) {
          fail(400, 'ENTRADA_INVALIDA', 'Informe e-mail e senha.');
        }
        const email = body.email.trim().toLowerCase();
        rateLimit(`login:${req.socket.remoteAddress}:${email}`, 10, 5 * 60_000);
        const user = one('SELECT * FROM usuarios WHERE email=?', email);
        const valid = verifyPassword(body.senha, user?.senha ?? dummyPassword);
        if (!user || !valid || !companies.has(user.empresa_id)) fail(401, 'NAO_AUTENTICADO', 'E-mail ou senha incorretos.');
        limits.delete(`login:${req.socket.remoteAddress}:${email}`);
        const old = cookieToken(req);
        if (old) run('DELETE FROM sessoes WHERE token=?', sha256(old));
        const token = randomBytes(32).toString('hex');
        const t = Date.now();
        run('DELETE FROM sessoes WHERE ultimo<? OR criado<?', t - 30 * 60_000, t - 8 * 3600_000);
        run('INSERT INTO sessoes(token,usuario_id,criado,ultimo) VALUES(?,?,?,?)', sha256(token), user.id, t, t);
        setCookie(res, token, 8 * 3600);
        return send(200, { ok: true });
      }

      if (method === 'POST' && path === '/api/v1/auth/logout') {
        const token = cookieToken(req);
        if (token) run('DELETE FROM sessoes WHERE token=?', sha256(token));
        setCookie(res, '', 0);
        return send(200, { ok: true });
      }

      const user = authenticate(req);
      const company = companies.get(user.empresa_id);
      const cid = company.id;

      if (method === 'GET' && path === '/api/v1/me') {
        const config = currentConfig(cid);
        const future = all('SELECT dados FROM configuracoes WHERE empresa_id=? AND vigente_desde>? ORDER BY versao DESC', cid, now())
          .map((r) => JSON.parse(r.dados))
          .filter((c) => !config || c.versao > config.versao);
        return send(200, {
          usuario: { nome: user.nome, email: user.email, perfil: user.perfil },
          empresa: { id: cid, nome: company.nome, fonte: company.fonte.tipo },
          demo,
          configuracao: config,
          configuracoes_agendadas: future.map((c) => ({ versao: c.versao, vigente_desde: c.vigente_desde })),
          carteira: walletView(cid),
          produtos: Object.entries(PRODUCTS).map(([id, p]) => {
            const configured = config?.produtos.find((x) => x.produto === id);
            return {
              id, nome: p.nome, descricao: p.descricao, tipo: p.tipo ?? null,
              credito: Boolean(p.credito),
              liberado: Boolean(config?.ativo && configured && allowedProduct(id, user)),
              preco_centavos: configured?.preco_centavos ?? null,
            };
          }),
          ...(demo && company.fonte.tipo === 'demo' ? {
            exemplos: company.fonte.registros.map((r) => ({
              numero: r.numero, nome: r.nome, cadastro: r.cadastro,
              documento: publicRecord(r, user).documento,
              falha: Boolean(r.falha_simulada),
            })),
          } : {}),
        });
      }

      if (method === 'POST' && path === '/api/v1/cadastros/busca') {
        rateLimit(`busca:${user.id}`, options.searchLimit ?? 60);
        requireConfig(cid);
        const result = await acesys.search(company, body, user);
        return send(200, {
          resultados: result.resultados.map((r) => publicRecord(r, user)),
          limite_atingido: result.limite_atingido,
        });
      }

      if (method === 'POST' && path === '/api/v1/orcamentos') {
        rateLimit(`busca:${user.id}`, options.searchLimit ?? 60);
        requireConfig(cid);
        const products = body.produtos;
        if (!Array.isArray(products) || !products.length || products.length > Object.keys(PRODUCTS).length ||
            new Set(products).size !== products.length || !products.every(productExists)) {
          fail(400, 'ENTRADA_INVALIDA', 'Selecione ao menos uma consulta válida.');
        }
        const modo = body.modo ?? 'usar_cache';
        if (!['usar_cache', 'atualizar'].includes(modo)) fail(400, 'ENTRADA_INVALIDA', 'Modo de consulta inválido.');
        const purposes = ['analise_credito', 'atualizacao_cadastral', 'execucao_contrato'];
        if (!purposes.includes(body.finalidade)) fail(400, 'ENTRADA_INVALIDA', 'Selecione a finalidade da consulta.');
        const r = await acesys.get(company, body.cadastro_id, user);
        const config = requireConfig(cid);
        const items = products.map((product) => {
          const p = checkProduct(product, r, config, user);
          const hit = modo === 'usar_cache' ? cached(cid, product, r) : null;
          return {
            produto: product,
            origem_prevista: hit ? 'cache' : 'nova',
            preco_centavos: hit ? 0 : p.preco_centavos,
            ...(hit ? { consultado_em: hit.consultado_em } : {}),
          };
        });
        const quote = {
          orcamento_id: randomUUID(),
          cadastro_id: body.cadastro_id,
          fingerprint: fingerprint(r),
          versao_configuracao: config.versao,
          modalidade: config.faturamento.modalidade,
          modo,
          finalidade: body.finalidade,
          expira_em: new Date(Date.now() + 10 * 60_000).toISOString(),
          itens: items,
          total_maximo_centavos: items.reduce((s, i) => s + i.preco_centavos, 0),
        };
        run('DELETE FROM orcamentos WHERE json_extract(dados,\'$.expira_em\')<? AND id NOT IN (SELECT orcamento_id FROM consultas)', now());
        run('INSERT INTO orcamentos(id,empresa_id,usuario_id,dados) VALUES(?,?,?,?)',
          quote.orcamento_id, cid, user.id, JSON.stringify(quote));
        const { fingerprint: _, ...visible } = quote;
        return send(201, { ...visible, saldo_disponivel_centavos: available(cid, config) });
      }

      if (method === 'POST' && path === '/api/v1/consultas') {
        const key = req.headers['idempotency-key'];
        if (!validString(key, 120)) fail(400, 'ENTRADA_INVALIDA', 'Informe o cabeçalho Idempotency-Key.');
        if (!validString(body.orcamento_id, 120)) fail(400, 'ENTRADA_INVALIDA', 'Informe o orçamento.');

        const existing = () => {
          const row = one('SELECT * FROM consultas WHERE empresa_id=? AND chave=?', cid, key);
          if (row) {
            if (row.orcamento_id !== body.orcamento_id || row.usuario_id !== user.id) {
              fail(409, 'IDEMPOTENCIA_CONFLITANTE', 'Esta chave já foi usada para outra consulta.');
            }
            return JSON.parse(row.dados);
          }
          const used = one('SELECT * FROM consultas WHERE empresa_id=? AND orcamento_id=?', cid, body.orcamento_id);
          if (used) {
            if (used.usuario_id !== user.id) fail(409, 'ORCAMENTO_UTILIZADO', 'Este orçamento já foi utilizado.');
            return JSON.parse(used.dados);
          }
          return null;
        };
        const respond = (c) => send(202, {
          consulta_id: c.id, status: c.status, reservado_centavos: c.cobranca.reservado_centavos,
        }, { Location: `/api/v1/consultas/${c.id}` });

        const previous = existing();
        if (previous) return respond(previous);

        const row = one('SELECT dados FROM orcamentos WHERE id=? AND empresa_id=? AND usuario_id=?', body.orcamento_id, cid, user.id);
        if (!row) fail(404, 'NAO_ENCONTRADO', 'Orçamento não encontrado.');
        const quote = JSON.parse(row.dados);
        if (Date.parse(quote.expira_em) <= Date.now()) fail(409, 'ORCAMENTO_EXPIRADO', 'O orçamento expirou. Gere um novo orçamento.');
        requireConfig(cid);
        const r = await acesys.get(company, quote.cadastro_id, user);

        const c = transaction(() => {
          const repeated = existing();
          if (repeated) return { repeated };
          const config = requireConfig(cid);
          if (Date.parse(quote.expira_em) <= Date.now()) fail(409, 'ORCAMENTO_EXPIRADO', 'O orçamento expirou. Gere um novo orçamento.');
          if (fingerprint(r) !== quote.fingerprint) fail(409, 'CADASTRO_ALTERADO', 'O cadastro mudou no Acesys. Busque novamente e gere outro orçamento.');
          if (config.versao !== quote.versao_configuracao) fail(409, 'CONFIGURACAO_ALTERADA', 'As condições de faturamento mudaram. Gere um novo orçamento.');

          const items = {};
          for (const q of quote.itens) {
            checkProduct(q.produto, r, config, user);
            const hit = quote.modo === 'usar_cache' ? cached(cid, q.produto, r) : null;
            if (q.origem_prevista === 'cache' && !hit) {
              fail(409, 'ORCAMENTO_EXPIRADO', 'Um resultado armazenado expirou. Gere um novo orçamento.');
            }
            items[q.produto] = {
              produto: q.produto, status: 'pendente',
              preco_centavos: hit ? 0 : q.preco_centavos,
              cache: Boolean(hit),
              ...(hit ? { resultado_cache: hit } : {}),
            };
          }
          const total = Object.values(items).reduce((s, i) => s + i.preco_centavos, 0);
          if (available(cid, config) < total) fail(402, 'SALDO_INSUFICIENTE', 'Saldo ou limite de crédito insuficiente para esta consulta.');
          const usage = monthlyUsage(cid);
          if (config.limite_mensal_centavos !== null && usage.total + total > config.limite_mensal_centavos) {
            fail(402, 'LIMITE_MENSAL', 'Esta consulta excede o limite mensal de gastos da empresa.');
          }
          for (const item of Object.values(items)) {
            const p = config.produtos.find((x) => x.produto === item.produto);
            if (p.limite_mensal_centavos != null && (usage.products[item.produto] ?? 0) + item.preco_centavos > p.limite_mensal_centavos) {
              fail(402, 'LIMITE_MENSAL', `Esta consulta excede o limite mensal de ${PRODUCTS[item.produto].nome}.`);
            }
          }
          const modalidade = config.faturamento.modalidade;
          if (modalidade === 'pre_pago') {
            run('UPDATE empresas SET saldo=saldo-?, reservado=reservado+? WHERE id=?', total, total, cid);
          } else {
            run('UPDATE empresas SET pospago_reservado=pospago_reservado+? WHERE id=?', total, cid);
          }
          const consultation = {
            id: randomUUID(), empresa_id: cid, usuario_id: user.id,
            usuario: user.nome, cadastro_id: quote.cadastro_id,
            cadastro: publicRecord(r, user),
            criado_em: now(), status: 'em_processamento',
            finalidade: quote.finalidade, modalidade,
            versao_configuracao: config.versao,
            itens: items,
            cobranca: { reservado_centavos: total, cobrado_centavos: 0, liberado_centavos: 0 },
          };
          run('INSERT INTO consultas(id,empresa_id,usuario_id,orcamento_id,chave,criado,dados) VALUES(?,?,?,?,?,?,?)',
            consultation.id, cid, user.id, quote.orcamento_id, key, consultation.criado_em, JSON.stringify(consultation));
          if (total) ledger(cid, 'reserva', total, modalidade, consultation.id, 'Reserva para consulta');
          return { consultation };
        });
        if (c.repeated) return respond(c.repeated);
        const task = processConsultation(c.consultation, r).finally(() => pending.delete(task));
        pending.add(task);
        return respond(c.consultation);
      }

      if (method === 'GET' && path === '/api/v1/consultas') {
        const page = Number(url.searchParams.get('pagina') ?? '1');
        if (!Number.isSafeInteger(page) || page < 1 || page > 100000) fail(400, 'ENTRADA_INVALIDA', 'Página inválida.');
        // Filter permissions before pagination.
        const rows = all('SELECT dados FROM consultas WHERE empresa_id=? ORDER BY criado DESC, rowid DESC', cid);
        const visible = rows.map((r) => JSON.parse(r.dados)).filter((c) => canView(c, user));
        const start = (page - 1) * 20;
        return send(200, {
          consultas: visible.slice(start, start + 20).map((c) => {
            const v = consultationView(c, user);
            return {
              id: v.id, criado_em: v.criado_em, status: v.status,
              cadastro: { nome: v.cadastro.nome, documento: v.cadastro.documento, numero: v.cadastro.numero },
              produtos: Object.keys(v.itens), cobranca: v.cobranca,
            };
          }),
          pagina: page,
          tem_mais: visible.length > start + 20,
        });
      }

      const detail = path.match(/^\/api\/v1\/consultas\/([^/]+)$/);
      if (method === 'GET' && detail) {
        const row = one('SELECT dados FROM consultas WHERE id=? AND empresa_id=?', detail[1], cid);
        const c = row ? JSON.parse(row.dados) : null;
        if (!c || !canView(c, user)) fail(404, 'NAO_ENCONTRADO', 'Consulta não encontrada.');
        const v = consultationView(c, user);
        for (const item of Object.values(v.itens)) delete item.resultado_cache;
        return send(200, v);
      }

      if (method === 'GET' && path === '/api/v1/carteira') {
        return send(200, walletView(cid));
      }
      if (method === 'GET' && path === '/api/v1/carteira/lancamentos') {
        return send(200, {
          lancamentos: all('SELECT id,tipo,valor,modalidade,consulta_id,descricao,criado FROM lancamentos WHERE empresa_id=? ORDER BY id DESC LIMIT 100', cid),
        });
      }

      if (demo && method === 'POST' && path === '/api/v1/demo/erp') {
        if (user.perfil !== 'completo') fail(403, 'SEM_PERMISSAO', 'Seu usuário não pode simular alterações do ERP.');
        let event;
        if (body.acao === 'creditar') {
          const w = wallet(cid);
          const config = currentConfig(cid);
          if (config?.faturamento.modalidade === 'pos_pago') {
            if (!w.pospago_usado) fail(400, 'ENTRADA_INVALIDA', 'Não há consumo pós-pago em aberto.');
            event = {
              evento_id: randomUUID(), tipo: 'pagamento.confirmado', erp_cliente_id: company.erp_cliente_id,
              pagamento_id: randomUUID(), valor_pago_centavos: w.pospago_usado, modalidade: 'pos_pago',
            };
          } else {
            event = {
              evento_id: randomUUID(), tipo: 'pagamento.confirmado', erp_cliente_id: company.erp_cliente_id,
              pagamento_id: randomUUID(), valor_pago_centavos: 5000, modalidade: 'pre_pago',
            };
          }
        } else if (body.acao === 'configurar') {
          const latest = one('SELECT dados FROM configuracoes WHERE empresa_id=? ORDER BY versao DESC LIMIT 1', cid);
          const config = latest ? JSON.parse(latest.dados) : demoConfig(company);
          event = structuredClone(config);
          event.evento_id = randomUUID();
          event.versao = latest ? config.versao + 1 : 1;
          event.vigente_desde = now();
          if (body.produto !== undefined) {
            const p = event.produtos.find((x) => x.produto === body.produto);
            if (!p || !isMoney(body.preco_centavos)) fail(400, 'ENTRADA_INVALIDA', 'Produto ou preço inválido.');
            p.preco_centavos = body.preco_centavos;
          } else if (typeof body.ativo === 'boolean') {
            event.ativo = body.ativo;
          } else {
            fail(400, 'ENTRADA_INVALIDA', 'Informe a alteração simulada.');
          }
        } else {
          fail(400, 'ENTRADA_INVALIDA', 'Ação de demonstração inválida.');
        }
        const raw = Buffer.from(JSON.stringify(event));
        const timestamp = now();
        return send(200, receiveEvent(raw, timestamp, sign(erpSecret, timestamp, raw)));
      }

      fail(404, 'NAO_ENCONTRADO', 'Recurso não encontrado.');
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const known = err instanceof HttpError;
      if (!known) console.error('Erro interno no portal:', err?.name ?? 'Error');
      const status = known ? err.status : 500;
      send(status, {
        erro: {
          codigo: known ? err.codigo : 'ERRO_INTERNO',
          mensagem: known ? err.message : 'Ocorreu um erro interno. Tente novamente.',
          requisicao_id: requestId,
          pode_tentar_novamente: status === 429 || status >= 500,
        },
      }, err.retryAfter ? { 'Retry-After': String(err.retryAfter) } : {});
    }
  }

  const server = http.createServer((req, res) => { void handle(req, res); });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  return {
    server, db, createUser,
    async idle() { await Promise.all([...pending]); },
    async close() {
      if (server.listening) {
        await new Promise((resolve) => {
          server.close(resolve);
          server.closeIdleConnections?.();
        });
      }
      await Promise.all([...pending]);
      db.close();
    },
  };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) fail(413, 'ENTRADA_INVALIDA', 'Solicitação muito grande.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJson(raw) {
  try {
    const value = JSON.parse(raw.toString('utf8') || '{}');
    if (!isObject(value)) throw new Error();
    return value;
  } catch {
    fail(400, 'ENTRADA_INVALIDA', 'Envie um objeto JSON válido.');
  }
}
