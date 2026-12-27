import http from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, chmodSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAcesys, publicRecord, encodeId, parseSearch } from './acesys.mjs';
import { PRODUCTS, PROVIDER_NAMES, allowedProduct, createSimulatedProviders, includedProtests, newProducts, readProviderConfig, validProductCode } from './providers.mjs';
import { createStorage, initStorage, initStorageTracking, validateStorage } from './acesys-storage.mjs';
import { createGlobal, demoGlobal, fiscalFor, fiscalPeriod, initGlobal, productComplete, validateLocalBilling } from './global.mjs';
import { demoCompanies, demoUsers, demoAdmin, DEMO_PASSWORD } from './demo.mjs';
import { createVault, vaultFromEnv, fullAccess, financialAccess, PROFILES, isProduction } from './security.mjs';
import { createBilling, initBilling } from './billing.mjs';
import { createAccounts, initAccounts } from './accounts.mjs';
import { createRealProviders, providerMode, UFS } from './real-providers.mjs';
import { localDay, startOfDay, localMonth, validDay, validMonth } from './time.mjs';
import {
  HttpError, fail, sha256, now, hashPassword, verifyPassword, sign, verifySignature, displayDocument,
  documentType, monthStart, isObject, isMoney, normalizeDocument,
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
    'permitir_nao_cadastrados', 'mensalidade_centavos', 'franquias',
    'limite_diario_centavos', 'alerta_saldo_centavos',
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
    onlyKeys(p, ['produto', 'preco_centavos', 'limite_mensal_centavos', 'usar_preco_padrao'], 'Produto');
    if (!productExists(p.produto) || seen.has(p.produto) || !isMoney(p.preco_centavos)) {
      fail(400, 'ENTRADA_INVALIDA', 'Produto ou preço inválido.');
    }
    // O ERP envia o preço já resolvido; este campo apenas identifica sua origem.
    if (p.usar_preco_padrao !== undefined && typeof p.usar_preco_padrao !== 'boolean') {
      fail(400, 'ENTRADA_INVALIDA', 'Origem do preço inválida.');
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
    'contato_cobranca', 'emissao', 'centro_custo', 'nfse',
  ], 'Faturamento');
  if (e.permitir_nao_cadastrados !== undefined && typeof e.permitir_nao_cadastrados !== 'boolean') {
    fail(400, 'ENTRADA_INVALIDA', 'permitir_nao_cadastrados deve ser verdadeiro ou falso.');
  }
  if (e.mensalidade_centavos !== undefined && !isMoney(e.mensalidade_centavos)) {
    fail(400, 'ENTRADA_INVALIDA', 'Mensalidade inválida.');
  }
  for (const k of ['limite_diario_centavos', 'alerta_saldo_centavos']) {
    if (e[k] !== undefined && e[k] !== null && !isMoney(e[k])) fail(400, 'ENTRADA_INVALIDA', `${k} inválido.`);
  }
  if (e.franquias !== undefined) {
    if (!isObject(e.franquias)) fail(400, 'ENTRADA_INVALIDA', 'Franquias inválidas.');
    for (const [p, n] of Object.entries(e.franquias)) {
      if (!productExists(p) || !Number.isSafeInteger(n) || n < 0 || n > 1_000_000_000) {
        fail(400, 'ENTRADA_INVALIDA', 'Franquia inválida.');
      }
    }
  }
  if (e.faturamento?.nfse !== undefined && !['manual', 'pagamento', 'consumo'].includes(e.faturamento.nfse)) {
    fail(400, 'ENTRADA_INVALIDA', 'Momento de emissão da NFS-e inválido.');
  }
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
      perfil TEXT NOT NULL CHECK(perfil IN ('administrador','completo','cadastral'))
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
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='usuarios'").get()?.sql ?? '';
  if (!schema.includes("'administrador'")) {
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE usuarios_nova (
          id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
          email TEXT NOT NULL UNIQUE, nome TEXT NOT NULL, senha TEXT NOT NULL,
          perfil TEXT NOT NULL CHECK(perfil IN ('administrador','completo','cadastral'))
        );
        INSERT INTO usuarios_nova(id,empresa_id,email,nome,senha,perfil)
          SELECT id,empresa_id,email,nome,senha,perfil FROM usuarios;
        DROP TABLE usuarios;
        ALTER TABLE usuarios_nova RENAME TO usuarios;
        COMMIT;
      `);
    } catch (err) {
      db.exec('ROLLBACK');
      db.close();
      throw err;
    } finally {
      try { db.exec('PRAGMA foreign_keys = ON'); } catch {}
    }
  }
  initBilling(db);
  initAccounts(db);
  initStorage(db);
  initStorageTracking(db);
  initGlobal(db);
  return db;
}

export function createApp(options = {}) {
  const demo = options.demo === true;
  const env = options.env ?? {};
  // The previous per-customer integration is retained only for compatibility with existing data.
  const globalMode = options.legacyIntegration !== true;
  const production = !demo && isProduction(env);
  const now = () => options.clock ? new Date(options.clock()).toISOString() : new Date().toISOString();
  const companiesList = options.companies ?? (demo ? demoCompanies() : []);
  const companies = new Map();
  const erpIds = new Set();
  for (const c of companiesList) {
    const hasErp = c.erp_cliente_id !== undefined && c.erp_cliente_id !== null;
    if (!validString(c.id, 80) || !validString(c.nome) ||
        ((!globalMode || hasErp) && !validString(c.erp_cliente_id)) ||
        companies.has(c.id) || (hasErp && erpIds.has(c.erp_cliente_id))) {
      throw new Error('Empresa inválida ou duplicada na configuração.');
    }
    validateStorage(c);
    validateLocalBilling(c.cobranca_local, c.id);
    if (!c.fonte || !['demo', 'firebird'].includes(c.fonte.tipo)) throw new Error(`Fonte inválida para ${c.id}.`);
    if (!demo && c.fonte.tipo === 'demo') throw new Error('Dados de demonstração exigem o modo demo.');
    companies.set(c.id, c);
    if (hasErp) erpIds.add(c.erp_cliente_id);
  }

  const db = options.database ?? openDatabase(options.dbPath ?? ':memory:');
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  let transactionDepth = 0;
  function transaction(work) {
    const nested = transactionDepth > 0;
    const savepoint = `sp_${transactionDepth}`;
    db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    transactionDepth++;
    try {
      const result = work();
      db.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
      transactionDepth--;
      return result;
    } catch (err) {
      if (nested) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } else {
        db.exec('ROLLBACK');
      }
      transactionDepth--;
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

  let vault;
  try {
    const key = options.encryptionKey ?? env.PORTAL_ENCRYPTION_KEY;
    vault = key ? vaultFromEnv(env, key) : createVault(null);
    if (production && !vault.enabled) throw new Error('Defina PORTAL_ENCRYPTION_KEY para executar em produção.');
    if (demo && !vault.enabled) {
      // Demo-only key, kept separately from persistent demo data.
      if (options.dbPath && options.dbPath !== ':memory:') {
        const keyPath = `${options.dbPath}.demo-key`;
        if (!existsSync(keyPath)) {
          const hasEncrypted = one("SELECT valor FROM meta WHERE chave='criptografia'");
          if (hasEncrypted) throw new Error('Chave de demonstração ausente.');
          writeFileSync(keyPath, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
        }
        vault = createVault(readFileSync(keyPath, 'utf8').trim());
      } else {
        vault = createVault(randomBytes(32));
      }
    }
  } catch (err) {
    db.close();
    throw err;
  }

  const readConsultation = (cid, id) => {
    const row = one('SELECT dados FROM consultas WHERE id=? AND empresa_id=?', id, cid);
    return row ? vault.unpack(row.dados, 'consultas') : null;
  };
  const consultations = (cid, start = null, end = null) => {
    const rows = start && end
      ? all('SELECT dados FROM consultas WHERE empresa_id=? AND criado>=? AND criado<?', cid, start, end)
      : all('SELECT dados FROM consultas WHERE empresa_id=?', cid);
    return rows.map((r) => vault.unpack(r.dados, 'consultas'));
  };

  function getSecret(name) {
    const direct = (options.env ?? process.env)[name];
    if (direct) return direct;
    const row = one('SELECT dados FROM segredos WHERE nome=?', name);
    return row ? vault.decrypt(row.dados, `segredos:${name}`) : undefined;
  }
  const secretEnv = new Proxy({}, {
    get(_target, name) {
      if (typeof name !== 'string') return undefined;
      return getSecret(name);
    },
  });

  let providerModeValue;
  let providers;
  let acesys;
  try {
    providerModeValue = providerMode(env, demo);
    if (production && options.providers && !options.providers.real) {
      throw new Error('Fornecedores simulados não são permitidos em produção.');
    }
    acesys = options.acesys ?? createAcesys({ env: secretEnv });
    providers = options.providers ?? (providerModeValue === 'real'
      ? createRealProviders({
        env, secret: getSecret, fetch: options.providerFetch, now,
        recordAttempt(a) {
          run(`INSERT INTO tentativas_fornecedor(id,empresa_id,consulta_id,fornecedor,produto,status,custo,protocolo,duracao,criado)
            VALUES(?,?,?,?,?,?,?,?,?,?)`,
          a.id, a.empresa_id, a.consulta_id ?? null, a.fornecedor, a.produto, a.status, a.custo, a.protocolo, a.duracao, a.criado);
        },
        finishAttempt(a) {
          run('UPDATE tentativas_fornecedor SET status=?,custo=?,protocolo=?,duracao=? WHERE id=?',
            a.status, a.custo, a.protocolo, a.duracao, a.id);
        },
      })
      : createSimulatedProviders({
        delayMs: options.delayMs ?? 350,
        catalog: globalMode ? newProducts(readProviderConfig(env)) : {},
      }));
  } catch (err) {
    db.close();
    throw err;
  }
  const pending = new Set();
  const deliveries = new Set();
  const limits = new Map();
  const dummyPassword = hashPassword(randomBytes(16).toString('hex'));

  function ledger(companyId, tipo, valor, modalidade, consultaId, descricao) {
    run('INSERT INTO lancamentos(empresa_id,tipo,valor,modalidade,consulta_id,descricao,criado) VALUES(?,?,?,?,?,?,?)',
      companyId, tipo, valor, modalidade, consultaId ?? null, descricao, now());
  }

  let global;
  let storage;
  const requestCache = new AsyncLocalStorage();

  function providerId(name) {
    if (providers.identify) return providers.identify(name);
    if (Object.hasOwn(PROVIDER_NAMES, name)) return name;
    return Object.keys(PROVIDER_NAMES).find((id) => PROVIDER_NAMES[id] === name) ?? name;
  }

  const catalog = { ...PRODUCTS, ...(globalMode ? providers.catalog ?? {} : {}) };
  const knownProduct = (p) => typeof p === 'string' && Object.hasOwn(catalog, p);
  const permitted = (p, user) => {
    if (fullAccess(user)) return true;
    if (productExists(p)) return allowedProduct(p, user);
    if (!knownProduct(p)) return false;
    if (catalog[p].credito) return false;
    // An ERP credit classification also restricts access for cadastral users.
    const g = global?.at();
    return g?.produtos.find((x) => x.produto === p)?.fiscal?.classificacao !== 'credito';
  };
  const productName = (p) => {
    if (productExists(p)) return PRODUCTS[p].nome;
    const g = global?.at();
    const name = g?.produtos.find((x) => x.produto === p)?.nome;
    return (typeof name === 'string' && name) || (knownProduct(p) ? catalog[p].nome : p);
  };

  let historicalNames = { count: -1, names: {} };
  function historicalProductNames() {
    const count = Number(one('SELECT COUNT(*) AS n FROM configuracoes_globais').n);
    if (historicalNames.count !== count) {
      const names = {};
      for (const row of all('SELECT dados FROM configuracoes_globais ORDER BY versao')) {
        const g = vault.unpack(row.dados, 'configuracoes_globais');
        for (const p of g.produtos) {
          if (!productExists(p.produto) && typeof p.nome === 'string' && p.nome) names[p.produto] = p.nome;
        }
      }
      historicalNames = { count, names };
    }
    return historicalNames.names;
  }

  function supportsProduct(p) {
    if (!knownProduct(p.produto)) return false;
    if (!providers.real && providers.catalog && productExists(p.produto)) return true;
    if (providers.supports) {
      return providers.supports(p.produto, p.fornecedor) &&
        (!p.fornecedor_alternativo || providers.supports(p.produto, p.fornecedor_alternativo));
    }
    if (providers.real) return false;
    return true;
  }

  function currentConfig(companyId) {
    if (globalMode) return global ? global.effective(companyId) : null;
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
    if (!PROFILES.includes(perfil)) throw new Error('Perfil inválido.');
    const id = randomUUID();
    run('INSERT INTO usuarios(id,empresa_id,email,nome,senha,perfil) VALUES(?,?,?,?,?,?)',
      id, empresa_id, email.trim().toLowerCase(), nome || email, hashPassword(senha), perfil);
    return id;
  }

  function saveConsultation(c) {
    run('UPDATE consultas SET dados=? WHERE id=? AND empresa_id=?', vault.pack(c, 'consultas'), c.id, c.empresa_id);
  }

  function settle(c) {
    transaction(() => {
      const stored = one('SELECT dados FROM consultas WHERE id=? AND empresa_id=?', c.id, c.empresa_id);
      if (!stored || vault.unpack(stored.dados, 'consultas').status !== 'em_processamento') return;
      let charged = 0;
      for (const item of Object.values(c.itens)) {
        if (item.status === 'pendente') {
          item.status = 'falhou';
          item.erro = 'Consulta interrompida. O valor foi liberado.';
        }
        item.cobrado_centavos = success(item) && !item.incluido_no_serasa && !item.cache ? item.preco_centavos : 0;
        if (item.franquia) item.franquia_utilizada = Boolean(success(item) && !item.incluido_no_serasa && !item.cache);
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
      if (c.contrato === 2) {
        // A consultation interrupted across a closed month is billed in the current open month.
        const month = localMonth(c.finalizado_em);
        if (one('SELECT mes FROM faturamento_acesys WHERE mes=? AND fechado=1', month)) {
          throw new Error('Mês de faturamento já fechado.');
        }
        for (const [product, item] of Object.entries(c.itens)) {
          if (!success(item)) continue;
          if (item.cache && item.armazenamento_id &&
              one('SELECT id FROM resultados_acesys WHERE id=? AND empresa_id=?', item.armazenamento_id, c.empresa_id)) continue;
          item.armazenamento_id = storage.resultId(c.empresa_id, c.id, product);
          item.fornecedor_id ??= item.comercial?.fornecedor;
        }
        storage.record(c);
        storage.track(c);
        for (const row of all('SELECT chave,dados FROM cache WHERE empresa_id=?', c.empresa_id)) {
          const cachedResult = vault.unpack(row.dados, 'cache');
          if (cachedResult.consulta_origem === c.id) {
            const item = c.itens[cachedResult.produto_origem];
            if (item?.armazenamento_id) {
              cachedResult.armazenamento_id = item.armazenamento_id;
              run('UPDATE cache SET dados=? WHERE empresa_id=? AND chave=?',
                vault.pack(cachedResult, 'cache'), c.empresa_id, row.chave);
            }
          }
        }
      }
      saveConsultation(c);
    });
  }

  function migrateEncryption() {
    const marker = one("SELECT valor FROM meta WHERE chave='criptografia'");
    if (!vault.enabled) {
      if (marker) throw new Error('Este banco contém dados criptografados. Defina PORTAL_ENCRYPTION_KEY.');
      return;
    }
    const tables = [
      ['consultas', 'dados', ['id']],
      ['orcamentos', 'dados', ['id']],
      ['cache', 'dados', ['empresa_id', 'chave']],
      ['cobrancas', 'dados', ['id']],
      ['financeiro_registros', 'dados', ['empresa_id', 'tipo', 'id']],
      ['saida_erp', 'dados', ['id']],
      ['convites', 'dados', ['id']],
      ['documentos_avulsos', 'dados', ['id']],
      ['mfa', 'segredo', ['usuario_id']],
      ['segredos', 'dados', ['nome']],
      ['usuarios_extras', 'cadastro_restrito', ['usuario_id']],
      ['fila_acesys', 'dados', ['id']],
      ['configuracoes_globais', 'dados', ['versao']],
      ['faturamento_acesys', 'dados', ['mes']],
      ['cobrancas_acesys', 'dados', ['referencia']],
      ['demo_acesys_resultados', 'dados', ['id']],
      ['demo_acesys_versoes', 'dados', ['id']],
      ['demo_acesys_detalhes', 'dados', ['id']],
    ];
    let changed = false;
    db.exec('PRAGMA secure_delete = ON');
    transaction(() => {
      for (const [table, column, keys] of tables) {
        for (const row of all(`SELECT ${[...keys, column].join(',')} FROM ${table}`)) {
          const value = row[column];
          if (value == null) continue;
          const context = table === 'mfa' ? `mfa:${row.usuario_id}`
            : table === 'segredos' ? `segredos:${row.nome}` : table;
          if (vault.isEncrypted(value) && value.split(':')[2] === vault.id) {
            // Verify that the configured key can decrypt existing data.
            vault.decrypt(value, context);
            continue;
          }
          const plain = vault.decrypt(value, context);
          run(`UPDATE ${table} SET ${column}=? WHERE ${keys.map((k) => `${k}=?`).join(' AND ')}`,
            vault.encrypt(plain, context), ...keys.map((k) => row[k]));
          changed = true;
        }
      }
      run("INSERT INTO meta(chave,valor) VALUES('criptografia',?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor", vault.id);
    });
    if (changed && !db.postgres) {
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
    }
  }

  try {
    initStorage(db);
    initStorageTracking(db);
    initGlobal(db);
    storage = createStorage({
      db, one, all, run, transaction, companies, vault, env: secretEnv, demo, now,
      readConsultation, writeConsultation: saveConsultation,
      driver: options.firebird, timeoutMs: options.storageTimeoutMs,
      providerId, realProviders: () => Boolean(providers.real),
    });
    global = createGlobal({
      one, all, run, transaction, vault, env, demo, now, companies, erpSecret,
      fetch: options.erpFetch, supports: supportsProduct, storage: () => storage,
    });
    migrateEncryption();
    transaction(() => {
      run("INSERT OR IGNORE INTO meta(chave,valor) VALUES('modo',?)", mode);
      for (const c of companies.values()) {
        const existing = wallet(c.id);
        const omitted = globalMode && c.erp_cliente_id == null;
        if (existing && !omitted && existing.erp_cliente_id !== c.erp_cliente_id) {
          throw new Error(`O vínculo da empresa ${c.id} com o ERP não pode ser alterado automaticamente.`);
        }
        run('INSERT INTO empresas(id,nome,erp_cliente_id) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET nome=excluded.nome',
          c.id, c.nome, omitted ? `local:${c.id}` : c.erp_cliente_id);
      }
      if (globalMode) {
        run("UPDATE saida_erp SET status='cancelado',erro='INTEGRACAO_ANTERIOR' WHERE status IN ('pendente','conflito')");
      }
      if (demo && !one("SELECT valor FROM meta WHERE chave='demo_inicializado'")) {
        for (const c of companies.values()) {
          if (!globalMode) saveConfig(c.id, validateConfig(demoConfig(c)));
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
      if (demo && globalMode && !env.PORTAL_ERP_URL && options.demoGlobal !== false &&
          !one('SELECT versao FROM configuracoes_globais LIMIT 1')) {
        global.save(demoGlobal());
      }
    });
    if (demo && !one("SELECT valor FROM meta WHERE chave='demo_admin_inicializado'")) {
      transaction(() => {
        if (companies.has(demoAdmin.empresa_id) && !one('SELECT id FROM usuarios WHERE email=?', demoAdmin.email)) {
          createUser({ ...demoAdmin, senha: DEMO_PASSWORD });
        }
        run("INSERT INTO meta(chave,valor) VALUES('demo_admin_inicializado','1')");
      });
    }
    for (const row of options.recover === false ? [] : all('SELECT dados FROM consultas')) {
      const c = vault.unpack(row.dados, 'consultas');
      if (c.status === 'em_processamento') {
        // Interrupted consultations are fully refunded; no partial result was finalized.
        for (const item of Object.values(c.itens)) {
          const uncertain = providers.real && item.status === 'pendente' && !item.cache;
          c.itens[item.produto] = {
            produto: item.produto, preco_centavos: item.preco_centavos,
            ...(item.comercial ? { comercial: item.comercial } : {}),
            ...(item.acesso_restrito !== undefined ? { acesso_restrito: item.acesso_restrito } : {}),
            status: uncertain ? 'em_verificacao' : 'falhou',
            erro: uncertain
              ? 'Consulta interrompida pela reinicialização. O fornecedor será verificado; nenhum valor foi cobrado.'
              : 'Consulta interrompida pela reinicialização. Nenhum valor foi cobrado.',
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
      if (config.contrato === 2 && config.faturamento.limite_credito_centavos == null) return null;
      return Math.max(0, config.faturamento.limite_credito_centavos - w.pospago_usado - w.pospago_reservado);
    }
    return w.saldo;
  }

  function requireConfig(companyId) {
    const config = currentConfig(companyId);
    if (!config) fail(403, 'SEM_CONFIGURACAO', globalMode
      ? 'Aguardando a configuração global dos serviços no ERP AHR.'
      : 'Aguardando a configuração de faturamento do ERP AHR.');
    if (!config.ativo) fail(403, 'PORTAL_SUSPENSO', 'O portal desta empresa está suspenso no ERP AHR.');
    return config;
  }

  function fingerprint(r) {
    return sha256(JSON.stringify([
      r.fonte, r.numero, r.filial ?? null, r.documento, r.uf ?? null,
      r.data_nascimento ?? null, r.inscricao_estadual ?? null,
    ]));
  }

  function cacheKey(product, r, commercial = null) {
    const base = knownProduct(product) ? catalog[product].base ?? product : product;
    const custom = knownProduct(product) && !productExists(product) && !catalog[product].base;
    return sha256(JSON.stringify([
      providers.real ? 'v2-real' : 'v1', product, r.documento, r.uf ?? null,
      base === 'receita_cpf' || custom ? r.data_nascimento ?? null : null,
      base === 'sintegra' || custom ? r.inscricao_estadual ?? null : null,
      ...(commercial ? ['global', commercial.fornecedor, commercial.fornecedor_alternativo ?? null] : []),
    ]));
  }

  function commercialSnapshot(config, p) {
    return {
      versao: config.versao,
      fornecedor: p.fornecedor,
      fornecedor_alternativo: p.fornecedor_alternativo ?? null,
      custo_centavos: p.custo_centavos,
      ...(Object.hasOwn(p, 'custo_alternativo_centavos') ? { custo_alternativo_centavos: p.custo_alternativo_centavos } : {}),
      preco_centavos: p.preco_centavos,
      participacao_acesys_percentual: p.participacao_acesys_percentual,
      ...(p.fiscal ? { fiscal: structuredClone(p.fiscal) } : {}),
    };
  }

  function commercialFor(companyId, product) {
    if (!globalMode) return null;
    const config = currentConfig(companyId);
    const p = config?.produtos.find((x) => x.produto === product);
    return p ? commercialSnapshot(config, p) : null;
  }

  function cached(companyId, product, r, commercial = commercialFor(companyId, product)) {
    if (globalMode && !commercial) return null;
    const row = one('SELECT dados,expira FROM cache WHERE empresa_id=? AND chave=?', companyId, cacheKey(product, r, commercial));
    if (!row || row.expira <= Date.parse(now())) return null;
    const result = vault.unpack(row.dados, 'cache');
    if (providers.real && result.simulado) return null;
    if (globalMode) {
      if (!result.armazenamento_id) return null;
      if (result.referencia_externa) {
        const loaded = requestCache.getStore()?.get(`${companyId}:${result.armazenamento_id}`);
        if (!loaded) return null;
        return { ...result, ...loaded, cache: true };
      }
    }
    return { ...result, cache: true };
  }

  async function preloadCache(company, products, r) {
    if (!globalMode) return;
    const ids = [];
    for (const product of products) {
      const commercial = commercialFor(company.id, product);
      if (!commercial) continue;
      const row = one('SELECT dados,expira FROM cache WHERE empresa_id=? AND chave=?',
        company.id, cacheKey(product, r, commercial));
      if (!row || row.expira <= Date.parse(now())) continue;
      const result = vault.unpack(row.dados, 'cache');
      if (result.referencia_externa && result.armazenamento_id) ids.push(result.armazenamento_id);
    }
    if (!ids.length) return;
    const values = await storage.readResults(company, ids);
    let store = requestCache.getStore();
    if (!store) {
      store = new Map();
      requestCache.enterWith(store);
    }
    for (const [id, value] of values) store.set(`${company.id}:${id}`, value);
  }

  function putCache(companyId, product, r, result, commercial = null) {
    const ttl = product === 'receita_cnpj_base' ? 7 * 24 * 3600_000 : 24 * 3600_000;
    const disabled = String(env.PORTAL_CACHE_DISABLED ?? '').split(',').map((s) => s.trim());
    if (disabled.includes(product) || disabled.includes('todos')) return;
    run(`INSERT INTO cache(empresa_id,chave,expira,dados) VALUES(?,?,?,?)
      ON CONFLICT(empresa_id,chave) DO UPDATE SET expira=excluded.expira,dados=excluded.dados`,
      companyId, cacheKey(product, r, commercial), Date.parse(result.consultado_em) + ttl, vault.pack(result, 'cache'));
  }

  function checkProduct(product, r, config, user) {
    if (!knownProduct(product)) fail(400, 'ENTRADA_INVALIDA', 'Tipo de consulta inválido.');
    const p = { ...catalog[product], nome: productName(product) };
    const base = p.base ?? product;
    if (!permitted(product, user)) fail(403, 'SEM_PERMISSAO', 'Seu usuário não tem permissão para consultas de crédito.');
    const configured = config.produtos.find((x) => x.produto === product);
    if (!configured) fail(403, 'SEM_PERMISSAO', `${p.nome} não está liberado para esta empresa.`);
    const type = documentType(r.documento);
    if (!type) fail(422, 'DADOS_COMPLEMENTARES_AUSENTES', 'O cadastro no Acesys não possui CNPJ ou CPF válido.');
    if (p.tipo && p.tipo !== type) fail(400, 'ENTRADA_INVALIDA', `${p.nome} não se aplica a este documento.`);
    if (base === 'sintegra' && !r.uf) fail(422, 'DADOS_COMPLEMENTARES_AUSENTES', 'O cadastro no Acesys não possui UF para consultar o Sintegra.');
    if (base === 'receita_cpf' && !r.data_nascimento) fail(422, 'DADOS_COMPLEMENTARES_AUSENTES', 'O cadastro no Acesys não possui data de nascimento para consultar o CPF.');
    if (providers.real && !providers.available(product, r, user.empresa_id, ...(globalMode ? [configured] : [])) &&
        !cached(user.empresa_id, product, r)) {
      fail(503, 'FORNECEDOR_INDISPONIVEL', `${p.nome} está indisponível para este documento. Nenhum valor foi cobrado.`);
    }
    return configured;
  }

  function usageSince(companyId, start, userId = null) {
    const rows = all('SELECT dados FROM consultas WHERE empresa_id=? AND criado>=?', companyId, start);
    let total = 0;
    const products = {};
    for (const row of rows) {
      const c = vault.unpack(row.dados, 'consultas');
      if (userId && c.usuario_id !== userId) continue;
      if (c.estornada) continue;
      for (const item of Object.values(c.itens)) {
        const value = c.status === 'em_processamento' ? item.preco_centavos : (item.cobrado_centavos ?? 0);
        total += value;
        products[item.produto] = (products[item.produto] ?? 0) + value;
      }
    }
    return { total, products };
  }

  function monthlyUsage(companyId, userId = null) {
    return usageSince(companyId, monthStart(new Date(now())), userId);
  }
  function dailyUsage(companyId, userId = null) {
    return usageSince(companyId, startOfDay(localDay(now())), userId);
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
      consumo_diario_centavos: dailyUsage(companyId).total,
      limite_diario_centavos: config?.limite_diario_centavos ?? null,
      divida_estorno_centavos: billing.adjustments(companyId).divida,
      bloqueado: billing.adjustments(companyId).divida > 0,
      alertas: billing.alerts(companyId),
    };
  }

  function canView(c, user) {
    if (user.cadastro_restrito && (c.cadastro_id !== user.cadastro_restrito || c.usuario_id !== user.id)) return false;
    return fullAccess(user) || !Object.entries(c.itens).some(([p, item]) =>
      productExists(p) ? PRODUCTS[p].credito : Boolean(item.acesso_restrito) || !permitted(p, user));
  }

  function isOperator(user) {
    if (!user || user.cadastro_restrito) return false;
    const emails = String(env.PORTAL_ACESYS_OPERADORES ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (emails.includes(String(user.email).toLowerCase())) return true;
    return demo && user.email === demoAdmin.email;
  }

  async function hydrate(c) {
    const refs = Object.values(c.itens).flatMap((i) => [
      i.armazenamento_id && i.dados === undefined ? i.armazenamento_id : null,
      i.anterior?.armazenamento_id && i.anterior.dados === undefined ? i.anterior.armazenamento_id : null,
    ]).filter(Boolean);
    const archived = c.dados_excluidos && c.contrato === 2 && c.orcamento_id;
    if (c.dados_excluidos && !archived) return c;
    if (!refs.length && !archived) return c;
    const values = await storage.readResults(companies.get(c.empresa_id), refs);
    const out = structuredClone(c);
    if (archived) {
      const saved = await storage.readConsultationRecord(companies.get(c.empresa_id), c);
      if (saved?.cadastro) {
        out.cadastro = {
          ...saved.cadastro,
          documento: saved.cadastro.documento ? displayDocument(normalizeDocument(saved.cadastro.documento)) : '',
        };
        out.usuario = saved.usuario ?? null;
        out.finalidade = saved.finalidade ?? c.finalidade;
        if (saved.modo) out.modo = saved.modo;
        for (const item of saved.itens ?? []) {
          const target = out.itens[item.produto];
          if (!target) continue;
          if (item.comercial) target.comercial = item.comercial;
          if (item.fornecedor) target.fornecedor_id = item.fornecedor;
          if (item.fornecedor_nome) target.fornecedor = item.fornecedor_nome;
          if (item.consultado_em) target.consultado_em = item.consultado_em;
          if (item.erro) target.erro = item.erro;
          if (item.simulado !== undefined) target.simulado = item.simulado;
        }
      }
    }
    for (const item of Object.values(out.itens)) {
      for (const target of [item, item.anterior].filter(Boolean)) {
        if (!target.armazenamento_id || target.dados !== undefined) continue;
        const value = values.get(target.armazenamento_id);
        if (value) {
          // Preserve the consultation's own delivery metadata.
          for (const k of ['dados', 'fonte', 'atualizado_na_fonte_em', 'atualidade']) {
            if (value[k] !== undefined) target[k] = structuredClone(value[k]);
          }
          if (archived) {
            for (const k of ['fornecedor', 'consultado_em', 'simulado']) {
              if (target[k] === undefined && value[k] !== undefined) target[k] = value[k];
            }
          }
        } else {
          target.resultado_indisponivel = true;
        }
      }
    }
    return out;
  }

  function consultationView(c, user) {
    const out = structuredClone(c);
    delete out.empresa_id;
    delete out.usuario_id;
    delete out.fingerprint;
    delete out.registro_acesys;
    if (globalMode && !isOperator(user)) {
      for (const item of Object.values(out.itens)) {
        for (const target of [item, item.anterior, item.resultado_cache].filter(Boolean)) {
          delete target.comercial;
          delete target.consulta_origem;
          delete target.produto_origem;
        }
      }
    }
    if (out.cadastro && !fullAccess(user)) delete out.cadastro.referencias_bancarias;
    return out;
  }

  function configAt(cid, instant) {
    if (globalMode) return global ? global.effective(cid, global.at(instant), instant) : null;
    const row = one(
      'SELECT dados FROM configuracoes WHERE empresa_id=? AND vigente_desde<=? ORDER BY versao DESC LIMIT 1',
      cid, instant,
    );
    return row ? JSON.parse(row.dados) : null;
  }

  let billing;
  try {
    billing = createBilling({
      one, all, run, transaction, companies, vault, env, demo, erpSecret,
      currentConfig, configAt, wallet, ledger, readConsultation,
      writeConsultation: saveConsultation, consultations, now, fetch: options.erpFetch,
      local: globalMode,
      onConsultationRefund(c, motivo, consumption) {
        if (c.contrato === 2) storage.refund(c, motivo, consumption);
      },
    });
  } catch (err) {
    db.close();
    throw err;
  }

  for (const cid of companies.keys()) billing.initialize(cid);

  async function getRecord(company, id, user) {
    if (user.cadastro_restrito && id !== user.cadastro_restrito) {
      fail(404, 'NAO_ENCONTRADO', 'Cadastro não encontrado nesta empresa.');
    }
    if (typeof id === 'string' && id.startsWith('avulso_')) {
      const config = requireConfig(company.id);
      if (!config.permitir_nao_cadastrados || user.cadastro_restrito) {
        fail(403, 'SEM_PERMISSAO', 'A consulta de documentos não cadastrados não está liberada.');
      }
      const row = one('SELECT * FROM documentos_avulsos WHERE id=? AND empresa_id=? AND usuario_id=?', id, company.id, user.id);
      if (!row) fail(404, 'NAO_ENCONTRADO', 'Cadastro não encontrado nesta empresa.');
      const r = vault.unpack(row.dados, 'documentos_avulsos');
      // Confirm that the company's Acesys installation is available before using an external document.
      const found = await acesys.search(company, { tipo: 'documento', valor: r.documento }, user);
      if (found.resultados.length) {
        fail(409, 'CADASTRO_ALTERADO', 'Este documento agora está cadastrado no Acesys. Busque novamente o cadastro.');
      }
      return r;
    }
    return acesys.get(company, id, user);
  }

  function signedDemo(event) {
    const raw = Buffer.from(JSON.stringify(event));
    const timestamp = new Date().toISOString();
    return receiveEvent(raw, timestamp, sign(erpSecret, timestamp, raw));
  }

  function receiveEvent(raw, timestamp, signature) {
    if (!erpSecret) fail(503, 'INTEGRACAO_DESATIVADA', 'Integração com o ERP AHR não configurada.');
    if (!verifySignature(erpSecret, timestamp, raw, signature)) {
      fail(401, 'NAO_AUTENTICADO', 'Assinatura inválida ou mensagem expirada.');
    }
    const e = parseJson(raw);
    if (e.contrato !== undefined || e.tipo === 'global.configuracao_alterada') {
      if (!globalMode) fail(400, 'ENTRADA_INVALIDA', 'Integração global desativada.');
      return global.receive(e, raw);
    }
    if (!validString(e.evento_id, 120) || !validString(e.erp_cliente_id, 120)) {
      fail(400, 'ENTRADA_INVALIDA', 'Identificadores do evento inválidos.');
    }
    if (globalMode && e.tipo === 'cliente.configuracao_alterada') {
      return { status: 'ignorado', motivo: 'configuracao_global' };
    }
    const company = [...companies.values()].find((c) => c.erp_cliente_id === e.erp_cliente_id);
    if (!company) fail(404, 'NAO_ENCONTRADO', 'Cliente do ERP não vinculado a uma empresa do portal.');
    const hash = sha256(raw);
    if (e.tipo === 'conciliacao.consultar') return billing.reconcile(company.id, e);

    return transaction(() => {
      const previous = one('SELECT * FROM eventos WHERE id=?', e.evento_id);
      if (previous) {
        if (previous.hash !== hash || previous.empresa_id !== company.id) {
          fail(409, 'EVENTO_CONFLITANTE', 'Este identificador de evento já foi usado com outro conteúdo.');
        }
        return { ...JSON.parse(previous.resposta), duplicado: true };
      }

      let response;
      if (globalMode && e.tipo === 'cliente.configuracao_alterada') {
        response = { status: 'ignorado', motivo: 'configuracao_global' };
      } else if (globalMode && e.tipo === 'consulta.estornada' &&
                 readConsultation(company.id, e.consulta_id)?.contrato === 2) {
        fail(410, 'INTEGRACAO_ANTERIOR', 'A Acesys administra os estornos das consultas dos clientes finais.');
      } else if (e.tipo === 'cliente.configuracao_alterada') {
        const config = validateConfig(e);
        const latest = one('SELECT MAX(versao) AS versao FROM configuracoes WHERE empresa_id=?', company.id)?.versao ?? 0;
        if (config.versao <= latest) {
          response = { status: 'ignorado', motivo: 'versao_antiga', versao: config.versao, ultima_versao: latest };
        } else {
          saveConfig(company.id, config);
          if (currentConfig(company.id)) billing.initialize(company.id);
          response = {
            status: config.vigente_desde > now() ? 'agendado' : 'aplicado',
            versao: config.versao,
          };
        }
      } else {
        response = billing.receive(company.id, e);
      }
      run('INSERT INTO eventos(id,empresa_id,hash,resposta,criado) VALUES(?,?,?,?,?)',
        e.evento_id, company.id, hash, JSON.stringify(response), now());
      return response;
    });
  }

  const inFlight = new Map();

  async function processConsultation(c, r) {
    const companyId = c.empresa_id;
    const execute = async (product) => {
      const item = c.itens[product];
      try {
        let result;
        const commercial = item.comercial ?? null;
        if (item.cache) {
          result = item.resultado_cache;
        } else {
          const key = `${companyId}:${cacheKey(product, r, commercial)}`;
          const shared = c.modo !== 'atualizar' ? inFlight.get(key) : null;
          if (shared) {
            result = { ...structuredClone(await shared), cache: true };
          } else {
            const promise = Promise.resolve().then(async () => {
              const value = await providers.consultar(product, r, {
                empresa_id: companyId, consulta_id: c.id,
                ...(commercial ? { comercial: commercial } : {}),
              });
              if (!commercial || !isObject(value)) return value;
              return {
                ...value,
                fornecedor_id: value.fornecedor_id ?? providerId(value.fornecedor ?? commercial.fornecedor),
                armazenamento_id: storage.resultId(companyId, c.id, product),
                consulta_origem: c.id, produto_origem: product,
              };
            });
            if (c.modo !== 'atualizar') inFlight.set(key, promise);
            try {
              result = await promise;
            } finally {
              if (inFlight.get(key) === promise) inFlight.delete(key);
            }
          }
          if (!success(result) || !isObject(result.dados)) throw new Error('Resposta inválida.');
          if (providers.real && result.simulado) throw new Error('Resposta simulada não permitida.');
          if (!result.cache) putCache(companyId, product, r, result, commercial);
        }
        delete item.resultado_cache;
        Object.assign(item, structuredClone(result), commercial ? { comercial: commercial } : {});
      } catch (err) {
        delete item.resultado_cache;
        const uncertain = err?.kind === 'incerto';
        item.status = uncertain ? 'em_verificacao' : 'falhou';
        item.erro = uncertain
          ? 'Não foi possível confirmar o resultado do fornecedor. Este bloco não será cobrado e não será repetido automaticamente.'
          : 'O fornecedor não entregou este resultado. Este bloco não será cobrado.';
        const previous = cached(companyId, product, r, item.comercial ?? null);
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
            if (c.contrato === 2) {
              Object.assign(included, {
                armazenamento_id: storage.resultId(companyId, c.id, 'protestos'),
                consulta_origem: c.id, produto_origem: 'protestos',
              });
            }
            Object.assign(c.itens.protestos, included);
            putCache(companyId, 'protestos', r, included, c.itens.protestos.comercial ?? null);
            saveConsultation(c);
          } else if (c.itens.serasa.status === 'em_verificacao') {
            delete c.itens.protestos.resultado_cache;
            c.itens.protestos.status = 'em_verificacao';
            c.itens.protestos.erro = 'O resultado do Serasa está em verificação. Os protestos não foram consultados novamente e não serão cobrados.';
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
      return;
    }
    if (c.contrato === 2) await persistStorage(companyId);
  }

  async function persistStorage(cid) {
    try {
      await storage.flush(cid);
    } catch {
      console.error('Falha ao gravar dados no Acesys; a fila será reenviada.');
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
    if (!s || t - s.ultimo > 30 * 60_000 || t - s.criado > 8 * 3600_000 || !companies.has(s.empresa_id) ||
        !accounts.extras(s.id).ativo) {
      if (s) run('DELETE FROM sessoes WHERE token=?', hash);
      fail(401, 'NAO_AUTENTICADO', 'Sua sessão expirou. Entre novamente.');
    }
    const expected = req.headers['x-portal-empresa'];
    if (expected && expected !== s.empresa_id) {
      fail(409, 'SESSAO_ALTERADA', 'A sessão foi alterada em outra aba. Entre novamente.');
    }
    run('UPDATE sessoes SET ultimo=? WHERE token=?', t, hash);
    return accounts.enrich({ id: s.id, empresa_id: s.empresa_id, email: s.email, nome: s.nome, perfil: s.perfil });
  }

  const accounts = createAccounts({
    one, all, run, transaction, vault, companies, now, demo, production, rateLimit,
    getRegistered: (company, id, user) => acesys.get(company, id, user),
  });

  function retention() {
    return transaction(() => {
      const t = Date.parse(now());
      const cutoff = new Date(t - 90 * 24 * 3600_000).toISOString();
      const auditDate = new Date(t);
      auditDate.setUTCMonth(auditDate.getUTCMonth() - 12);
      let removed = 0;
      for (const row of all('SELECT id,empresa_id,orcamento_id,dados FROM consultas WHERE criado<?', cutoff)) {
        const c = vault.unpack(row.dados, 'consultas');
        if (c.status === 'em_processamento' || c.dados_excluidos) continue;
        // Keep local data until every pending write to Acesys has completed.
        if (c.contrato === 2) {
          const jobs = all(`SELECT status FROM fila_acesys WHERE empresa_id=? AND status='pendente'
            AND tipo IN ('resultado','estorno') AND referencia=?`, c.empresa_id, c.id);
          const tracked = one('SELECT consulta_id FROM consultas_armazenamento WHERE consulta_id=?', c.id);
          if (jobs.length || tracked) continue;
        }
        const retained = {
          id: c.id, empresa_id: c.empresa_id, usuario_id: c.usuario_id,
          criado_em: c.criado_em, finalizado_em: c.finalizado_em,
          status: c.status, modalidade: c.modalidade,
          versao_configuracao: c.versao_configuracao,
          cobranca: c.cobranca, dados_excluidos: true,
          cadastro: { nome: 'Dados excluídos após o período de retenção', documento: '', numero: '' },
          itens: Object.fromEntries(Object.entries(c.itens).map(([p, i]) => [p, {
            produto: p, status: i.status, preco_centavos: i.preco_centavos,
            cobrado_centavos: i.cobrado_centavos ?? 0,
            ...(i.cache ? { cache: true } : {}),
            ...(i.incluido_no_serasa ? { incluido_no_serasa: true } : {}),
            ...(i.franquia ? { franquia: true, franquia_utilizada: Boolean(i.franquia_utilizada) } : {}),
          }])),
          ...(c.fechamento_id ? { fechamento_id: c.fechamento_id } : {}),
          ...(c.estornada ? { estornada: true, estorno: c.estorno } : {}),
          ...(c.pago_legado_centavos ? { pago_legado_centavos: c.pago_legado_centavos } : {}),
        };
        if (c.contrato === 2) {
          retained.contrato = 2;
          retained.orcamento_id = c.orcamento_id ?? row.orcamento_id;
          retained.cadastro_id = c.cadastro_id;
          retained.finalidade = c.finalidade;
          retained.armazenamento = c.armazenamento;
          for (const [p, i] of Object.entries(c.itens)) {
            if (i.armazenamento_id) retained.itens[p].armazenamento_id = i.armazenamento_id;
            if (i.anterior?.armazenamento_id) {
              retained.itens[p].anterior = {
                armazenamento_id: i.anterior.armazenamento_id,
                consultado_em: i.anterior.consultado_em,
                desatualizado: true,
              };
            }
          }
        }
        saveConsultation(retained);
        run('UPDATE orcamentos SET dados=? WHERE id=?', vault.pack({ expira_em: cutoff, dados_excluidos: true }, 'orcamentos'), row.orcamento_id);
        removed++;
      }
      run('DELETE FROM cache WHERE expira<=?', t);
      run('DELETE FROM documentos_avulsos WHERE criado<?', cutoff);
      run('DELETE FROM auditoria WHERE criado<?', auditDate.toISOString());
      run('DELETE FROM convites WHERE expira<=?', t);
      run('DELETE FROM sessoes WHERE ultimo<? OR criado<?', t - 30 * 60_000, t - 8 * 3600_000);
      run('DELETE FROM sessoes_mfa WHERE token NOT IN (SELECT token FROM sessoes)');
      for (const row of all('SELECT id,dados FROM orcamentos WHERE id NOT IN (SELECT orcamento_id FROM consultas)')) {
        const q = vault.unpack(row.dados, 'orcamentos');
        if (!q.expira_em || q.expira_em < now()) run('DELETE FROM orcamentos WHERE id=?', row.id);
      }
      return { consultas_excluidas: removed };
    });
  }

  function setCookie(res, value, maxAge) {
    res.setHeader('Set-Cookie', `portal_sessao=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${options.secureCookies ? '; Secure' : ''}`);
  }

  const staticFiles = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/style.css': ['style.css', 'text/css; charset=utf-8'],
    '/gestao.js': ['gestao.js', 'text/javascript; charset=utf-8'],
    '/acesys.js': ['acesys.js', 'text/javascript; charset=utf-8'],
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
      if (method === 'GET' && (path === '/api/v1/health' || path === '/health')) {
        try {
          one('SELECT 1 AS ok');
          return send(200, { status: 'ok' });
        } catch {
          return send(503, { status: 'indisponivel' });
        }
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
        if (!user || !valid || !companies.has(user.empresa_id) || !accounts.extras(user.id).ativo) {
          if (user) accounts.audit(user.empresa_id, user.id, 'login.falhou');
          fail(401, 'NAO_AUTENTICADO', 'E-mail ou senha incorretos.');
        }
        limits.delete(`login:${req.socket.remoteAddress}:${email}`);
        accounts.audit(user.empresa_id, user.id, 'login.senha_verificada');
        const old = cookieToken(req);
        if (old) run('DELETE FROM sessoes WHERE token=?', sha256(old));
        const token = randomBytes(32).toString('hex');
        const t = Date.now();
        run('DELETE FROM sessoes WHERE ultimo<? OR criado<?', t - 30 * 60_000, t - 8 * 3600_000);
        run('INSERT INTO sessoes(token,usuario_id,criado,ultimo) VALUES(?,?,?,?)', sha256(token), user.id, t, t);
        setCookie(res, token, 8 * 3600);
        return send(200, { ok: true });
      }

      if (method === 'POST' && path === '/api/v1/auth/convite') {
        rateLimit(`convite:${req.socket.remoteAddress}`, 20, 5 * 60_000);
        return send(200, accounts.acceptInvitation(body));
      }

      if (method === 'POST' && path === '/api/v1/auth/logout') {
        const token = cookieToken(req);
        if (token) {
          const session = one('SELECT s.usuario_id,u.empresa_id FROM sessoes s JOIN usuarios u ON u.id=s.usuario_id WHERE s.token=?', sha256(token));
          if (session) accounts.audit(session.empresa_id, session.usuario_id, 'logout');
          run('DELETE FROM sessoes WHERE token=?', sha256(token));
          run('DELETE FROM sessoes_mfa WHERE token=?', sha256(token));
        }
        setCookie(res, '', 0);
        return send(200, { ok: true });
      }

      const user = authenticate(req);
      const company = companies.get(user.empresa_id);
      const cid = company.id;
      const tokenHash = sha256(cookieToken(req));

      if (path === '/api/v1/auth/mfa' || path.startsWith('/api/v1/auth/mfa/')) {
        const rotate = () => {
          const token = randomBytes(32).toString('hex');
          const hash = sha256(token);
          transaction(() => {
            const session = one('SELECT * FROM sessoes WHERE token=?', tokenHash);
            if (!session) fail(401, 'NAO_AUTENTICADO', 'Sua sessão expirou. Entre novamente.');
            run('DELETE FROM sessoes WHERE token=?', tokenHash);
            run('DELETE FROM sessoes_mfa WHERE token=?', tokenHash);
            run('INSERT INTO sessoes(token,usuario_id,criado,ultimo) VALUES(?,?,?,?)', hash, user.id, session.criado, Date.now());
            run('INSERT INTO sessoes_mfa(token,verificado) VALUES(?,1)', hash);
          });
          setCookie(res, token, 8 * 3600);
        };
        return send(200, accounts.mfaRoute(user, method, path, body, tokenHash, rotate));
      }
      if (accounts.mfaStatus(user, tokenHash).pendente) {
        fail(403, 'MFA_NECESSARIO', 'Confirme ou configure a autenticação em duas etapas para continuar.');
      }

      const accountResponse = await accounts.userRoute(user, company, method, path, body);
      if (accountResponse !== undefined) return send(200, accountResponse);

      const requireFinance = () => {
        if (!financialAccess(user)) fail(403, 'SEM_PERMISSAO', 'Seu usuário não tem permissão para acessar os dados financeiros da empresa.');
      };
      const dispatch = () => {
        if (billing.enabled && options.background !== false) {
          // Delivery is also retried by the server timer.
          const task = Promise.resolve().then(() => billing.flush()).catch(() => {
            console.error('Falha ao enviar eventos ao ERP AHR.');
          });
          deliveries.add(task);
          task.finally(() => deliveries.delete(task));
        }
      };

      if (globalMode && (path.startsWith('/api/v1/acesys/') || path.startsWith('/api/v1/armazenamento'))) {
        const operator = isOperator(user);
        const requireOperator = () => {
          if (!operator) fail(403, 'SEM_PERMISSAO', 'Somente a equipe da Acesys pode realizar esta operação.');
        };

        if (method === 'GET' && path === '/api/v1/armazenamento') {
          requireFinance();
          const month = validMonth(url.searchParams.get('mes') ?? localMonth(now()));
          let rows = null;
          let error = null;
          if (storage.configured(company)) {
            try { rows = await storage.readMonth(company, month); }
            catch { error = 'Não foi possível ler o consumo mensal no Acesys.'; }
          }
          if (rows && !operator) rows = rows.map(({ custo_centavos, ...r }) => r);
          return send(200, { mes: month, ...storage.status(cid), itens: rows, erro: error });
        }
        if (method === 'POST' && path === '/api/v1/armazenamento/reenviar') {
          if (!operator && !(user.perfil === 'administrador' && !user.cadastro_restrito)) {
            fail(403, 'SEM_PERMISSAO', 'Somente o administrador pode repetir a gravação.');
          }
          storage.retry(cid);
          await storage.flush(cid, { force: true });
          accounts.audit(cid, user.id, 'armazenamento.reenvio');
          return send(200, storage.status(cid));
        }

        requireOperator();
        if (method === 'GET' && path === '/api/v1/acesys/painel') {
          const month = validMonth(url.searchParams.get('mes') ?? localMonth(now()));
          const g = global.at();
          const items = global.localItems(month);
          return send(200, {
            mes: month,
            configuracao: g ? {
              versao: g.versao, vigente_desde: g.vigente_desde, ativo: g.ativo,
              pagador: { nome: g.pagador.nome ?? 'Acesys' },
              faturamento: g.faturamento,
              ...(fiscalPeriod(g, now()) ? { vigencia_fiscal: fiscalPeriod(g, now()) } : {}),
              produtos: g.produtos.map((p) => ({
                produto: p.produto, nome: productName(p.produto),
                ativo: Boolean(p.ativo && supportsProduct(p)),
                suportado: supportsProduct(p),
                fornecedor: p.fornecedor ?? null,
                fornecedor_alternativo: p.fornecedor_alternativo ?? null,
                custo_centavos: p.custo_centavos ?? null,
                custo_alternativo_centavos: p.custo_alternativo_centavos ?? null,
                fiscal: fiscalFor(g, p, now()),
                preco_centavos: p.preco_centavos ?? null,
                participacao_acesys_percentual: p.participacao_acesys_percentual ?? null,
                franquia_mensal: p.franquia_mensal ?? 0,
              })),
            } : null,
            agendadas: global.future().map((c) => ({ versao: c.versao, vigente_desde: c.vigente_desde })),
            resumo: { itens: items, calculo: global.calculate(items, month) },
            faturamento: global.overview(),
            cobrancas_clientes: [...companies.values()].flatMap((co) =>
              billing.overview(co.id, month).cobrancas
                .filter((c) => c.local)
                .map((c) => ({ ...c, empresa_id: co.id, empresa: co.nome }))),
            empresas: [...companies.values()].map((co) => ({ id: co.id, nome: co.nome, armazenamento: storage.status(co.id) })),
          });
        }
        if (method === 'POST' && path === '/api/v1/acesys/sincronizar') {
          const result = await global.sync();
          accounts.audit(cid, user.id, 'configuracao.sincronizacao');
          return send(200, result);
        }
        if (method === 'POST' && path === '/api/v1/acesys/faturamento') {
          const month = validMonth(body.mes);
          const result = await global.prepare(month, {
            final: body.reabrir === true || month < localMonth(now()),
            reopen: body.reabrir === true,
          });
          await global.flush({ force: true });
          accounts.audit(cid, user.id, 'faturamento.acesys', month);
          return send(200, { ...result, status: global.monthRecord(month)?.status ?? result.status });
        }
        if (method === 'POST' && path === '/api/v1/acesys/reenviar') {
          global.retry();
          await global.flush({ force: true });
          accounts.audit(cid, user.id, 'faturamento.acesys.reenvio');
          return send(200, { ok: true });
        }
        if (method === 'POST' && path === '/api/v1/acesys/pagamentos') {
          const target = body.empresa_id;
          if (!companies.has(target)) fail(404, 'NAO_ENCONTRADO', 'Empresa não encontrada.');
          let result;
          if (body.acao === 'cancelar') {
            result = billing.cancelLocalCharge(target, body.referencia, body.motivo || 'Cancelamento pela Acesys');
          } else {
            result = billing.confirmLocalPayment(target, body.referencia, body.pagamento_id);
          }
          accounts.audit(target, user.id, body.acao === 'cancelar' ? 'pagamento.local.cancelado' : 'pagamento.local.confirmado', body.referencia);
          return send(200, result);
        }
        if (method === 'POST' && path === '/api/v1/acesys/estornos') {
          const target = body.empresa_id ?? cid;
          const result = await refundConsultation(target, body.consulta_id, body.motivo);
          accounts.audit(target, user.id, 'consulta.estornada', body.consulta_id);
          await persistStorage(target);
          return send(200, result);
        }
        if (demo && method === 'POST' && path === '/api/v1/acesys/demo') {
          if (env.PORTAL_ERP_URL && body.acao !== 'falha_armazenamento') {
            fail(409, 'INTEGRACAO_ATIVA', 'O portal está integrado ao ERP AHR. Faça esta operação no ERP.');
          }
          if (body.acao === 'falha_armazenamento') {
            storage.setDemoFailure(cid, body.ativo === true);
            return send(200, storage.status(cid));
          }
          if (body.acao === 'configurar') {
            const base = global.at() ?? demoGlobal();
            const event = structuredClone(base);
            event.evento_id = randomUUID();
            event.versao = (global.latest()?.versao ?? 0) + 1;
            event.vigente_desde = now();
            if (body.produto !== undefined) {
              const product = event.produtos.find((x) => x.produto === body.produto);
              if (!product) fail(400, 'ENTRADA_INVALIDA', 'Produto inválido.');
              if (typeof body.ativo === 'boolean') {
                product.ativo = body.ativo;
                if (body.ativo && !productComplete(product)) {
                  product.fornecedor = product.fornecedor ?? 'getbyte';
                  product.custo_centavos = product.custo_centavos ?? 0;
                  product.preco_centavos = product.preco_centavos ?? PRODUCTS[product.produto]?.preco ?? 0;
                  product.participacao_acesys_percentual = product.participacao_acesys_percentual ?? 15;
                }
              }
              if (body.preco_centavos !== undefined) product.preco_centavos = body.preco_centavos;
              if (body.participacao_acesys_percentual !== undefined) {
                product.participacao_acesys_percentual = body.participacao_acesys_percentual;
              }
              delete product.valor_acesys_centavos;
              delete product.valor_ahr_centavos;
            } else if (typeof body.ativo === 'boolean') {
              event.ativo = body.ativo;
            } else {
              fail(400, 'ENTRADA_INVALIDA', 'Informe a alteração simulada.');
            }
            return send(200, signedDemo(event));
          }
          fail(400, 'ENTRADA_INVALIDA', 'Ação de demonstração inválida.');
        }
        fail(404, 'NAO_ENCONTRADO', 'Recurso não encontrado.');
      }

      if (method === 'GET' && path === '/api/v1/faturamento') {
        requireFinance();
        const data = billing.overview(cid, url.searchParams.get('mes') ?? localMonth(now()));
        // Supplier costs are internal operating information for the ERP.
        delete data.resumo.custos;
        return send(200, data);
      }
      if (method === 'POST' && path === '/api/v1/carteira/recargas') {
        requireFinance();
        rateLimit(`recarga:${user.id}`, 20);
        const result = billing.requestTopup(cid, user, body, req.headers['idempotency-key']);
        accounts.audit(cid, user.id, 'recarga.solicitada', result.id);
        dispatch();
        return send(201, result);
      }
      const topup = path.match(/^\/api\/v1\/carteira\/recargas\/([^/]+)$/);
      if (method === 'GET' && topup) {
        requireFinance();
        const c = billing.getCharge(cid, topup[1]);
        if (c.tipo !== 'recarga') fail(404, 'NAO_ENCONTRADO', 'Recarga não encontrada.');
        return send(200, billing.view(c));
      }
      if (method === 'POST' && path === '/api/v1/faturamento/fechamentos') {
        requireFinance();
        const result = billing.manualClose(cid, body.periodo);
        accounts.audit(cid, user.id, 'fechamento.solicitado', result.fechamento.id);
        dispatch();
        return send(200, result);
      }
      if (method === 'POST' && path === '/api/v1/faturamento/resumo') {
        requireFinance();
        const result = billing.sendSummary(cid, body.mes);
        delete result.resumo.custos;
        accounts.audit(cid, user.id, 'resumo.enviado', result.evento_id);
        dispatch();
        return send(200, result);
      }
      if (method === 'POST' && path === '/api/v1/faturamento/reenviar') {
        if (user.perfil !== 'administrador') fail(403, 'SEM_PERMISSAO', 'Somente o administrador pode reenviar eventos.');
        billing.retry(cid);
        accounts.audit(cid, user.id, 'integracao.reenvio');
        dispatch();
        return send(200, { ok: true });
      }

      if (demo && billing.enabled && (!globalMode || path !== '/api/v1/demo/cobranca') && method === 'POST' &&
          ['/api/v1/demo/cobranca', '/api/v1/demo/documentos', '/api/v1/demo/erp'].includes(path)) {
        fail(409, 'INTEGRACAO_ATIVA', 'O portal está integrado ao ERP AHR. Faça esta operação no ERP.');
      }

      if (demo && method === 'POST' && path === '/api/v1/demo/cobranca') {
        requireFinance();
        const c = billing.getCharge(cid, body.referencia);
        if (globalMode && c.local) {
          if (body.acao === 'pagar') return send(200, billing.confirmLocalPayment(cid, c.id, randomUUID()));
          if (body.acao === 'cancelar') return send(200, billing.cancelLocalCharge(cid, c.id, 'Cancelamento fictício'));
          fail(400, 'ENTRADA_INVALIDA', 'Ação de demonstração indisponível para cobranças da Acesys.');
        }
        let e;
        const common = { evento_id: randomUUID(), erp_cliente_id: company.erp_cliente_id };
        if (body.acao === 'pagar') {
          e = {
            ...common, tipo: 'pagamento.confirmado', pagamento_id: randomUUID(),
            valor_pago_centavos: c.valor_centavos - (c.pago_centavos ?? 0),
            modalidade: c.modalidade, referencia: c.id,
          };
        } else if (body.acao === 'cancelar') {
          e = { ...common, tipo: 'cobranca.cancelada', referencia: c.id, motivo: 'Cancelamento fictício' };
        } else if (body.acao === 'nfse') {
          e = { ...common, tipo: 'nfse.emitida', referencia: c.id, numero: `DEMO-${c.id.slice(0, 8)}`, valor_centavos: c.valor_centavos };
        } else if (body.acao === 'estornar') {
          const rows = all("SELECT pagamento_id,dados FROM pagamentos WHERE empresa_id=?", cid);
          const payment = rows.find((r) => JSON.parse(r.dados).referencia === c.id);
          if (!payment) fail(409, 'PAGAMENTO_INVALIDO', 'Pagamento não encontrado.');
          e = {
            ...common, tipo: 'pagamento.estornado', estorno_id: randomUUID(),
            pagamento_id: payment.pagamento_id, referencia: c.id,
            valor_centavos: JSON.parse(payment.dados).valor, motivo: 'Estorno fictício',
          };
        } else {
          fail(400, 'ENTRADA_INVALIDA', 'Ação de demonstração inválida.');
        }
        const raw = Buffer.from(JSON.stringify(e));
        const timestamp = new Date().toISOString();
        return send(200, receiveEvent(raw, timestamp, sign(erpSecret, timestamp, raw)));
      }

      if (demo && method === 'POST' && path === '/api/v1/demo/documentos') {
        requireFinance();
        if (globalMode) {
          if (!isOperator(user)) fail(403, 'SEM_PERMISSAO', 'Somente a equipe da Acesys pode simular alterações globais.');
          const event = structuredClone(global.at() ?? demoGlobal());
          Object.assign(event, {
            evento_id: randomUUID(), versao: (global.latest()?.versao ?? 0) + 1,
            vigente_desde: now(), permitir_nao_cadastrados: body.permitir === true,
          });
          return send(200, signedDemo(event));
        }
        const latest = one('SELECT dados FROM configuracoes WHERE empresa_id=? ORDER BY versao DESC LIMIT 1', cid);
        const config = latest ? JSON.parse(latest.dados) : demoConfig(company);
        const e = {
          ...config, evento_id: randomUUID(), versao: config.versao + 1, vigente_desde: now(),
          permitir_nao_cadastrados: body.permitir === true,
        };
        const raw = Buffer.from(JSON.stringify(e));
        const timestamp = new Date().toISOString();
        return send(200, receiveEvent(raw, timestamp, sign(erpSecret, timestamp, raw)));
      }

      if (method === 'GET' && path === '/api/v1/me') {
        const config = currentConfig(cid);
        const future = globalMode ? global.future() :
          all('SELECT dados FROM configuracoes WHERE empresa_id=? AND vigente_desde>? ORDER BY versao DESC', cid, now())
          .map((r) => JSON.parse(r.dados))
          .filter((c) => !config || c.versao > config.versao);
        const finance = financialAccess(user);
        let visibleConfig = config;
        if (globalMode && config && !isOperator(user)) {
          visibleConfig = {
            ...config,
            ...(config.vigencia_fiscal ? { vigencia_fiscal: {
              inicio: config.vigencia_fiscal.inicio,
              cbs_efetivo: config.vigencia_fiscal.cbs_efetivo,
              cbs_percentual: config.vigencia_fiscal.cbs_percentual,
              ibs_percentual: config.vigencia_fiscal.ibs_percentual,
            } } : {}),
            produtos: config.produtos.map(({ custo_centavos, custo_alternativo_centavos, participacao_acesys_percentual, fiscal, ...p }) => ({
              ...p,
              ...(fiscal ? { fiscal: Object.fromEntries(Object.entries(fiscal).filter(([k]) =>
                !['credito_acesys_estimado_centavos', 'regime_ahr', 'regime_acesys'].includes(k))) } : {}),
            })),
          };
        }
        if (config && !finance) {
          visibleConfig = {
            versao: config.versao, ativo: config.ativo, vigente_desde: config.vigente_desde,
            produtos: config.produtos.map(({ produto, preco_centavos }) => ({ produto, preco_centavos })),
            faturamento: { modalidade: config.faturamento.modalidade, meio: config.faturamento.meio },
            permitir_nao_cadastrados: Boolean(config.permitir_nao_cadastrados && !user.cadastro_restrito),
          };
        }
        return send(200, {
          usuario: {
            id: user.id, nome: user.nome, email: user.email, perfil: user.perfil,
            cadastro_restrito: user.cadastro_restrito,
            limite_diario_centavos: user.limite_diario_centavos,
            limite_mensal_centavos: user.limite_mensal_centavos,
          },
          empresa: { id: cid, nome: company.nome, fonte: company.fonte.tipo },
          demo,
          integracao_erp: billing.enabled,
          ...(globalMode ? {
            contrato: 2, operador_acesys: isOperator(user),
            armazenamento: storage.status(cid),
          } : {}),
          fornecedores: providers.real ? 'real' : 'simulado',
          acesso_financeiro: finance,
          configuracao: visibleConfig,
          configuracoes_agendadas: finance ? future.map((c) => ({ versao: c.versao, vigente_desde: c.vigente_desde })) : [],
          carteira: finance ? walletView(cid) : {
            restrita: true, modalidade: config?.faturamento.modalidade ?? null,
          },
          ...(globalMode ? { nomes_produtos: historicalProductNames() } : {}),
          produtos: Object.entries(catalog).map(([id, p]) => {
            const configured = config?.produtos.find((x) => x.produto === id);
            return {
              id, nome: productName(id), descricao: p.descricao, tipo: p.tipo ?? null,
              credito: Boolean(p.credito || (!productExists(id) && configured?.fiscal?.classificacao === 'credito')),
              liberado: Boolean(config?.ativo && configured && permitted(id, user) &&
                (!globalMode || storage.configured(company))),
              ...(globalMode ? {
                motivo_indisponivel: !config ? 'Aguardando configuração global do ERP AHR.'
                  : !config.ativo ? 'Consultas suspensas no ERP AHR.'
                  : !configured ? 'Serviço não configurado ou desativado.'
                  : !storage.configured(company) ? 'Armazenamento no Acesys não configurado.'
                  : !permitted(id, user) ? 'Seu usuário não tem permissão para esta consulta.' : null,
              } : {}),
              preco_centavos: configured?.preco_centavos ?? null,
              franquia_restante: config?.franquias?.[id] ? billing.franchiseAvailable(cid, id, config) : 0,
            };
          }),
          ...(demo && company.fonte.tipo === 'demo' ? {
            exemplos: company.fonte.registros
              .filter((r) => !user.cadastro_restrito || encodeId(r) === user.cadastro_restrito)
              .map((r) => ({
              numero: r.numero, nome: r.nome, cadastro: r.cadastro,
              documento: publicRecord(r, user).documento,
              falha: Boolean(r.falha_simulada),
            })),
          } : {}),
        });
      }

      if (method === 'POST' && path === '/api/v1/cadastros/busca') {
        rateLimit(`busca:${user.id}`, options.searchLimit ?? 60);
        rateLimit(`busca-empresa:${cid}`, options.companySearchLimit ?? 600);
        const config = requireConfig(cid);
        let result;
        if (user.cadastro_restrito) {
          const criteria = parseSearch(body);
          const r = await acesys.get(company, user.cadastro_restrito, user);
          const matches = (!criteria.cadastro || criteria.cadastro === r.cadastro) &&
            (criteria.tipo === 'documento' ? normalizeDocument(r.documento) === criteria.valor : String(r.numero) === criteria.valor);
          result = { resultados: matches ? [r] : [], limite_atingido: false };
        } else {
          result = await acesys.search(company, body, user);
        }
        accounts.audit(cid, user.id, 'cadastro.busca');
        if (!result.resultados.length && body.tipo === 'documento' && config.permitir_nao_cadastrados && !user.cadastro_restrito) {
          const documento = normalizeDocument(body.valor);
          const uf = body.uf ? String(body.uf).trim().toUpperCase() : null;
          const nascimento = body.data_nascimento || null;
          if (uf && !UFS.includes(uf)) fail(400, 'ENTRADA_INVALIDA', 'UF inválida.');
          if (nascimento && (!validDay(nascimento) || nascimento > localDay(now()))) {
            fail(400, 'ENTRADA_INVALIDA', 'Data de nascimento inválida.');
          }
          const r = {
            fonte: 'nao_cadastrado', cadastro: 'nao_cadastrado', numero: '', filial: null,
            documento, nome: 'Documento não cadastrado no Acesys', uf,
            data_nascimento: nascimento, inscricao_estadual: null,
            referencias_comerciais: [], referencias_bancarias: [],
          };
          const id = `avulso_${randomUUID()}`;
          run('INSERT INTO documentos_avulsos(id,empresa_id,usuario_id,dados,criado) VALUES(?,?,?,?,?)',
            id, cid, user.id, vault.pack(r, 'documentos_avulsos'), now());
          return send(200, {
            resultados: [{ ...publicRecord(r, user), cadastro_id: id, nao_cadastrado: true }],
            limite_atingido: false,
          });
        }
        return send(200, {
          resultados: result.resultados.map((r) => publicRecord(r, user)),
          limite_atingido: result.limite_atingido,
        });
      }

      if (method === 'POST' && path === '/api/v1/orcamentos') {
        rateLimit(`busca:${user.id}`, options.searchLimit ?? 60);
        requireConfig(cid);
        const products = body.produtos;
        if (!Array.isArray(products) || !products.length || products.length > Object.keys(catalog).length ||
            new Set(products).size !== products.length || !products.every((p) => knownProduct(p) ||
              (globalMode && validProductCode(p) && global.at()?.produtos.some((x) => x.produto === p)))) {
          fail(400, 'ENTRADA_INVALIDA', 'Selecione ao menos uma consulta válida.');
        }
        for (const product of products) {
          if (!knownProduct(product)) {
            fail(403, 'SERVICO_INDISPONIVEL', `${productName(product)} não possui integração compatível no portal. Nenhum valor foi cobrado.`);
          }
        }
        const modo = body.modo ?? 'usar_cache';
        if (!['usar_cache', 'atualizar'].includes(modo)) fail(400, 'ENTRADA_INVALIDA', 'Modo de consulta inválido.');
        const purposes = ['analise_credito', 'atualizacao_cadastral', 'execucao_contrato'];
        if (!purposes.includes(body.finalidade)) fail(400, 'ENTRADA_INVALIDA', 'Selecione a finalidade da consulta.');
        const r = await getRecord(company, body.cadastro_id, user);
        if (globalMode) {
          const initial = requireConfig(cid);
          for (const product of products) {
            if (!initial.produtos.some((x) => x.produto === product)) {
              fail(403, 'SERVICO_INDISPONIVEL', `${productName(product)} não está configurado ou está desativado no ERP AHR.`);
            }
          }
          await storage.check(company);
          await preloadCache(company, products, r);
        }
        const config = requireConfig(cid);
        const items = products.map((product) => {
          const p = checkProduct(product, r, config, user);
          const hit = modo === 'usar_cache' ? cached(cid, product, r) : null;
          const franchise = !hit && billing.franchiseAvailable(cid, product, config) > 0;
          return {
            produto: product,
            origem_prevista: hit ? 'cache' : 'nova',
            preco_centavos: hit || franchise ? 0 : p.preco_centavos,
            ...(globalMode ? { comercial: commercialSnapshot(config, p) } : {}),
            ...(franchise ? { franquia: true } : {}),
            ...(hit ? { consultado_em: hit.consultado_em } : {}),
          };
        });
        const quote = {
          orcamento_id: randomUUID(),
          cadastro_id: body.cadastro_id,
          fingerprint: fingerprint(r),
          versao_configuracao: config.versao,
          ...(globalMode ? { contrato: 2 } : {}),
          modalidade: config.faturamento.modalidade,
          modo,
          finalidade: body.finalidade,
          expira_em: new Date(Date.parse(now()) + 10 * 60_000).toISOString(),
          itens: items,
          total_maximo_centavos: items.reduce((s, i) => s + i.preco_centavos, 0),
        };
        for (const row of all('SELECT id,dados FROM orcamentos WHERE empresa_id=? AND id NOT IN (SELECT orcamento_id FROM consultas)', cid)) {
          const old = vault.unpack(row.dados, 'orcamentos');
          if (!old.expira_em || old.expira_em < now()) run('DELETE FROM orcamentos WHERE id=?', row.id);
        }
        if (globalMode) await storage.saveQuote(company, quote);
        run('INSERT INTO orcamentos(id,empresa_id,usuario_id,dados) VALUES(?,?,?,?)',
          quote.orcamento_id, cid, user.id, vault.pack(quote, 'orcamentos'));
        const { fingerprint: _, ...visible } = quote;
        if (globalMode) {
          visible.itens = visible.itens.map(({ comercial, ...item }) => ({
            ...item,
            ...(isOperator(user) ? { comercial } : {}),
          }));
        }
        return send(201, {
          ...visible,
          ...(financialAccess(user) ? { saldo_disponivel_centavos: available(cid, config) } : {}),
        });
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
            return vault.unpack(row.dados, 'consultas');
          }
          const used = one('SELECT * FROM consultas WHERE empresa_id=? AND orcamento_id=?', cid, body.orcamento_id);
          if (used) {
            if (used.usuario_id !== user.id) fail(409, 'ORCAMENTO_UTILIZADO', 'Este orçamento já foi utilizado.');
            return vault.unpack(used.dados, 'consultas');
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
        const quote = vault.unpack(row.dados, 'orcamentos');
        if (Date.parse(quote.expira_em) <= Date.parse(now())) fail(409, 'ORCAMENTO_EXPIRADO', 'O orçamento expirou. Gere um novo orçamento.');
        requireConfig(cid);
        if (globalMode && quote.contrato !== 2) fail(409, 'CONFIGURACAO_ALTERADA', 'As condições de faturamento mudaram. Gere um novo orçamento.');
        const r = await getRecord(company, quote.cadastro_id, user);
        if (globalMode) {
          try {
            await storage.check(company);
            await preloadCache(company, quote.itens.map((i) => i.produto), r);
          } catch (err) {
            const repeated = existing();
            if (repeated) return respond(repeated);
            throw err;
          }
        }

        const c = transaction(() => {
          const repeated = existing();
          if (repeated) return { repeated };
          const config = requireConfig(cid);
          if (Date.parse(quote.expira_em) <= Date.parse(now())) fail(409, 'ORCAMENTO_EXPIRADO', 'O orçamento expirou. Gere um novo orçamento.');
          if (fingerprint(r) !== quote.fingerprint) fail(409, 'CADASTRO_ALTERADO', 'O cadastro mudou no Acesys. Busque novamente e gere outro orçamento.');
          if (config.versao !== quote.versao_configuracao ||
              (globalMode && config.faturamento.modalidade !== quote.modalidade)) {
            fail(409, 'CONFIGURACAO_ALTERADA', 'As condições de faturamento mudaram. Gere um novo orçamento.');
          }

          const items = {};
          for (const q of quote.itens) {
            const currentProduct = checkProduct(q.produto, r, config, user);
            const hit = quote.modo === 'usar_cache' ? cached(cid, q.produto, r) : null;
            if (q.origem_prevista === 'cache' && !hit) {
              fail(409, 'ORCAMENTO_EXPIRADO', 'Um resultado armazenado expirou. Gere um novo orçamento.');
            }
            if (!hit && q.franquia && billing.franchiseAvailable(cid, q.produto, config) <= 0) {
              fail(409, 'FRANQUIA_ESGOTADA', 'A franquia deste produto foi utilizada. Gere um novo orçamento.');
            }
            items[q.produto] = {
              produto: q.produto, status: 'pendente',
              preco_centavos: hit ? 0 : q.preco_centavos,
              cache: Boolean(hit),
              ...(!hit && q.franquia ? { franquia: true } : {}),
              ...(hit ? { resultado_cache: hit } : {}),
              ...(globalMode ? {
                comercial: {
                  ...q.comercial,
                  ...(currentProduct.fiscal ? { fiscal: structuredClone(currentProduct.fiscal) } : {}),
                },
              } : {}),
              ...(globalMode && !productExists(q.produto) ? {
                acesso_restrito: Boolean(catalog[q.produto].credito || currentProduct.fiscal?.classificacao === 'credito'),
              } : {}),
            };
          }
          const total = Object.values(items).reduce((s, i) => s + i.preco_centavos, 0);
          if (total > 0 && billing.adjustments(cid).divida > 0) {
            fail(402, 'CARTEIRA_BLOQUEADA', 'Há uma dívida decorrente de estorno. Regularize-a para realizar novas consultas pagas.');
          }
          const funds = available(cid, config);
          if (funds !== null && funds < total) fail(402, 'SALDO_INSUFICIENTE', 'Saldo ou limite de crédito insuficiente para esta consulta.');
          const freshUser = accounts.extras(user.id);
          if (!freshUser.ativo) fail(403, 'SEM_PERMISSAO', 'Usuário desativado.');
          for (const [limit, usage, code, label] of [
            [config.limite_diario_centavos, () => dailyUsage(cid), 'LIMITE_DIARIO', 'limite diário de gastos da empresa'],
            [freshUser.limite_diario_centavos, () => dailyUsage(cid, user.id), 'LIMITE_USUARIO', 'limite diário do usuário'],
            [freshUser.limite_mensal_centavos, () => monthlyUsage(cid, user.id), 'LIMITE_USUARIO', 'limite mensal do usuário'],
          ]) {
            if (limit != null && total > 0 && usage().total + total > limit) {
              fail(402, code, `Esta consulta excede o ${label}.`);
            }
          }
          const usage = monthlyUsage(cid);
          if (config.limite_mensal_centavos !== null && usage.total + total > config.limite_mensal_centavos) {
            fail(402, 'LIMITE_MENSAL', 'Esta consulta excede o limite mensal de gastos da empresa.');
          }
          for (const item of Object.values(items)) {
            const p = config.produtos.find((x) => x.produto === item.produto);
            if (p.limite_mensal_centavos != null && (usage.products[item.produto] ?? 0) + item.preco_centavos > p.limite_mensal_centavos) {
              fail(402, 'LIMITE_MENSAL', `Esta consulta excede o limite mensal de ${productName(item.produto)}.`);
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
            ...(globalMode ? {
              contrato: 2, orcamento_id: quote.orcamento_id,
              registro_acesys: {
                fonte: r.fonte == null ? null : String(r.fonte).slice(0, 100),
                numero: r.numero == null ? null : String(r.numero).slice(0, 100),
                filial: r.filial == null ? null : String(r.filial).slice(0, 100),
                documento: r.documento == null ? null : normalizeDocument(r.documento),
              },
            } : {}),
            usuario: user.nome, cadastro_id: quote.cadastro_id,
            cadastro: publicRecord(r, user),
            criado_em: now(), status: 'em_processamento',
            finalidade: quote.finalidade, modalidade,
            versao_configuracao: config.versao,
            modo: quote.modo,
            itens: items,
            cobranca: { reservado_centavos: total, cobrado_centavos: 0, liberado_centavos: 0 },
          };
          run('INSERT INTO consultas(id,empresa_id,usuario_id,orcamento_id,chave,criado,dados) VALUES(?,?,?,?,?,?,?)',
            consultation.id, cid, user.id, quote.orcamento_id, key, consultation.criado_em, vault.pack(consultation, 'consultas'));
          if (total) ledger(cid, 'reserva', total, modalidade, consultation.id, 'Reserva para consulta');
          if (globalMode) billing.initialize(cid);
          accounts.audit(cid, user.id, 'consulta.criada', consultation.id);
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
        const visible = rows.map((r) => vault.unpack(r.dados, 'consultas')).filter((c) => canView(c, user));
        const start = (page - 1) * 20;
        const selected = visible.slice(start, start + 20);
        const archived = selected.filter((c) => c.dados_excluidos && c.contrato === 2 && c.orcamento_id);
        const saved = archived.length ? await storage.readConsultationRecords(company, archived) : new Map();
        return send(200, {
          consultas: selected.map((c) => {
            const v = consultationView(c, user);
            const record = saved.get(c.id);
            if (record?.cadastro) {
              v.cadastro = {
                nome: record.cadastro.nome ?? '',
                documento: record.cadastro.documento ? displayDocument(normalizeDocument(record.cadastro.documento)) : '',
                numero: record.cadastro.numero ?? '',
              };
            }
            return {
              id: v.id, criado_em: v.criado_em, status: v.status,
              cadastro: { nome: v.cadastro.nome, documento: v.cadastro.documento, numero: v.cadastro.numero },
              produtos: Object.keys(v.itens), cobranca: v.cobranca,
              ...(v.estornada ? { estornada: true } : {}),
            };
          }),
          pagina: page,
          tem_mais: visible.length > start + 20,
        });
      }

      const detail = path.match(/^\/api\/v1\/consultas\/([^/]+)$/);
      if (method === 'GET' && detail) {
        const row = one('SELECT dados FROM consultas WHERE id=? AND empresa_id=?', detail[1], cid);
        const c = row ? vault.unpack(row.dados, 'consultas') : null;
        if (!c || !canView(c, user)) fail(404, 'NAO_ENCONTRADO', 'Consulta não encontrada.');
        if (c.status !== 'em_processamento') accounts.audit(cid, user.id, 'consulta.visualizada', c.id);
        const v = consultationView(await hydrate(c), user);
        for (const item of Object.values(v.itens)) delete item.resultado_cache;
        return send(200, v);
      }

      if (method === 'GET' && path === '/api/v1/carteira') {
        requireFinance();
        return send(200, walletView(cid));
      }
      if (method === 'GET' && path === '/api/v1/carteira/lancamentos') {
        requireFinance();
        return send(200, {
          lancamentos: all('SELECT id,tipo,valor,modalidade,consulta_id,descricao,criado FROM lancamentos WHERE empresa_id=? ORDER BY id DESC LIMIT 100', cid),
        });
      }

      if (demo && method === 'POST' && path === '/api/v1/demo/erp') {
        if (!financialAccess(user)) fail(403, 'SEM_PERMISSAO', 'Seu usuário não pode simular alterações do ERP.');
        let event;
        if (globalMode) {
          if (body.acao === 'creditar') {
            const config = requireConfig(cid);
            if (config.faturamento.modalidade === 'pos_pago') {
              fail(409, 'MODALIDADE_INVALIDA', 'Registre o pagamento de uma cobrança pós-paga no painel da Acesys.');
            }
            const result = transaction(() => {
              const charge = billing.requestTopup(cid, user, { valor_centavos: 5000 }, randomUUID());
              return billing.confirmLocalPayment(cid, charge.id, randomUUID());
            });
            return send(200, result);
          }
          fail(400, 'ENTRADA_INVALIDA', 'Use o painel da Acesys para simular alterações da configuração global.');
        }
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

  const server = http.createServer((req, res) => { void requestCache.run(new Map(), () => handle(req, res)); });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  let timer = null;
  let maintenanceRunning = false;
  let lastRetention = 0;
  let lastSync = 0;
  let maintenanceTask = null;
  async function maintenance() {
    if (maintenanceRunning) return;
    maintenanceRunning = true;
    maintenanceTask = (async () => {
    try {
      billing.tick();
      if (Date.now() - lastRetention >= 3600_000) {
        retention();
        lastRetention = Date.now();
      }
      await billing.flush();
      if (globalMode) {
        if (Date.now() - lastSync >= 60_000) {
          lastSync = Date.now();
          await global.sync();
        }
        await storage.flush();
        await global.tick();
      }
    } catch (err) {
      console.error('Falha na manutenção do portal:', err?.name ?? 'Error');
    } finally {
      maintenanceRunning = false;
    }
    })();
    await maintenanceTask;
  }

  async function refundConsultation(cid, consultationId, motivo) {
    if (!companies.has(cid)) fail(404, 'NAO_ENCONTRADO', 'Empresa não encontrada.');
    const c = readConsultation(cid, consultationId);
    if (!c) fail(404, 'NAO_ENCONTRADO', 'Consulta não encontrada nesta empresa.');
    if (!c.estornada && !(c.cobranca?.cobrado_centavos > 0)) {
      fail(409, 'SEM_COBRANCA', 'Esta consulta não teve valor cobrado.');
    }
    const consumption = c.contrato === 2 && !c.estornada && c.status !== 'em_processamento'
      ? await storage.readConsumption(companies.get(cid), c) : null;
    return transaction(() => billing.refundConsultation(cid, {
      evento_id: randomUUID(), tipo: 'consulta.estornada',
      erp_cliente_id: wallet(cid).erp_cliente_id,
      consulta_id: consultationId, motivo,
    }, consumption));
  }

  return {
    server, db, createUser, billing, retention, global, storage, refundConsultation,
    startBackground() {
      if (timer) return;
      void maintenance();
      timer = setInterval(() => { void maintenance(); }, 15_000);
      timer.unref();
    },
    setSecret(name, value) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(name ?? '')) throw new Error('Nome de segredo inválido.');
      if (!vault.enabled) throw new Error('Defina PORTAL_ENCRYPTION_KEY.');
      if (value === null) {
        run('DELETE FROM segredos WHERE nome=?', name);
      } else {
        if (typeof value !== 'string' || !value) throw new Error('Segredo vazio.');
        run('INSERT INTO segredos(nome,dados) VALUES(?,?) ON CONFLICT(nome) DO UPDATE SET dados=excluded.dados',
          name, vault.encrypt(value, `segredos:${name}`));
      }
      accounts.audit(null, null, value === null ? 'segredo.removido' : 'segredo.gravado', name);
    },
    async idle() {
      await Promise.all([...pending]);
      await Promise.all([...deliveries]);
      await storage.idle();
    },
    async close() {
      if (timer) clearInterval(timer);
      timer = null;
      if (server.listening) {
        await new Promise((resolve) => {
          server.close(resolve);
          server.closeIdleConnections?.();
        });
      }
      await Promise.all([...pending]);
      await Promise.all([...deliveries]);
      if (maintenanceTask) await maintenanceTask;
      await global.close();
      await storage.close();
      await billing.close();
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
