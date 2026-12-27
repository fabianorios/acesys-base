import Firebird from 'node-firebird';
import { fail, isObject, sha256 } from './util.mjs';
import { localMonth } from './time.mjs';

const envName = /^[A-Z_][A-Z0-9_]*$/;
const ident = (v) => {
  if (typeof v !== 'string' || !/^[A-Za-z][A-Za-z0-9_$]{0,62}$/.test(v)) throw new Error('Identificador Firebird inválido.');
  return v.toUpperCase();
};
const upper = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toUpperCase(), v]));
const str = (v) => v == null ? null : Buffer.isBuffer(v) ? v.toString('utf8').trim() : String(v).trim();
const round4 = (v) => Math.round(Number(v) * 10000) / 10000;
const success = (i) => i && ['sucesso', 'nada_consta'].includes(i.status);

export const RESULT_COLUMNS = [
  'ID', 'EMPRESA_ID', 'CONSULTA_ID', 'TIPO', 'CADASTRO_FONTE', 'CADASTRO_NUMERO',
  'CADASTRO_FILIAL', 'DOCUMENTO', 'NOME', 'FORNECEDOR', 'STATUS', 'VERSAO_CONFIG', 'CONSULTADO_EM',
  'RESULTADO',
];
export const MONTH_KEY = ['EMPRESA_ID', 'MES', 'TIPO', 'VERSAO_CONFIG', 'FORNECEDOR'];
export const MONTH_VALUES = [
  'QUANTIDADE', 'FRANQUIA', 'QTD_ESTORNADA', 'QTD_CACHE', 'QTD_FALHAS',
  'VALOR_CLIENTE', 'VALOR_ESTORNADO', 'CUSTO_FORNECEDOR', 'REVISAO', 'ATUALIZADO_EM',
];
export const DETAIL_COLUMNS = [
  'ID', 'EMPRESA_ID', 'CONSULTA_ID', 'MES', 'TIPO', 'VERSAO_CONFIG', 'FORNECEDOR', 'EVENTO',
  'QUANTIDADE', 'FRANQUIA', 'QTD_ESTORNADA', 'QTD_CACHE', 'QTD_FALHAS',
  'VALOR_CLIENTE', 'VALOR_ESTORNADO', 'CUSTO_FORNECEDOR', 'CRIADO_EM',
];
const insert = (table, cols) => `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;

export const SQL = {
  insertResult: insert('PORTAL_RESULTADOS', RESULT_COLUMNS),
  findResult: 'SELECT ID FROM PORTAL_RESULTADOS WHERE ID = ? AND EMPRESA_ID = ?',
  insertMonth: insert('PORTAL_CONSUMO_MENSAL', [...MONTH_KEY, ...MONTH_VALUES]),
  findMonth: `SELECT REVISAO FROM PORTAL_CONSUMO_MENSAL WHERE ${MONTH_KEY.map((c) => `${c} = ?`).join(' AND ')}`,
  updateMonth: `UPDATE PORTAL_CONSUMO_MENSAL SET ${MONTH_VALUES.map((c) => `${c} = ?`).join(', ')} WHERE ${MONTH_KEY.map((c) => `${c} = ?`).join(' AND ')} AND REVISAO < ?`,
  readMonth: `SELECT ${[...MONTH_KEY.slice(2), ...MONTH_VALUES].join(', ')} FROM PORTAL_CONSUMO_MENSAL WHERE EMPRESA_ID = ? AND MES = ? ORDER BY TIPO, VERSAO_CONFIG, FORNECEDOR`,
  insertDetail: insert('PORTAL_CONSUMO_DETALHADO', DETAIL_COLUMNS),
  findDetail: 'SELECT ID FROM PORTAL_CONSUMO_DETALHADO WHERE ID = ? AND EMPRESA_ID = ?',
  readDetails: `SELECT ${DETAIL_COLUMNS.join(', ')} FROM PORTAL_CONSUMO_DETALHADO WHERE EMPRESA_ID = ? AND CONSULTA_ID = ?`,
  insertVersion: insert('PORTAL_VERSOES', ['ID', 'EMPRESA_ID', 'TIPO', 'ORCAMENTO_ID', 'CONSULTA_ID', 'VERSAO_CONFIG', 'CRIADO_EM', 'DADOS']),
  findVersion: 'SELECT ID FROM PORTAL_VERSOES WHERE ID = ? AND EMPRESA_ID = ?',
  readVersion: 'SELECT ID, DADOS FROM PORTAL_VERSOES WHERE ID = ? AND EMPRESA_ID = ?',
  privileges: `SELECT TRIM(p.RDB$USER) AS USUARIO, TRIM(p.RDB$RELATION_NAME) AS TABELA,
    TRIM(p.RDB$PRIVILEGE) AS PERMISSAO, p.RDB$OBJECT_TYPE AS TIPO
    FROM RDB$USER_PRIVILEGES p
    LEFT JOIN RDB$RELATIONS r ON r.RDB$RELATION_NAME = p.RDB$RELATION_NAME
    WHERE (p.RDB$USER = ? OR p.RDB$USER = 'PUBLIC')
      AND COALESCE(r.RDB$SYSTEM_FLAG, 0) = 0`,
  owners: `SELECT TRIM(RDB$RELATION_NAME) AS TABELA FROM RDB$RELATIONS
    WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND RDB$OWNER_NAME = ?`,
};

const contentFields = ['dados', 'fonte', 'atualizado_na_fonte_em', 'atualidade'];

export function validateStorage(company) {
  const s = company.fonte?.armazenamento;
  if (s === undefined) return;
  if (!isObject(s)) throw new Error(`Armazenamento Acesys inválido para ${company.id}.`);
  for (const k of Object.keys(s)) {
    if (!['usuario_env', 'senha_env'].includes(k)) throw new Error(`Campo de armazenamento desconhecido: ${k}.`);
  }
  for (const k of ['usuario_env', 'senha_env']) {
    if (typeof s[k] !== 'string' || !envName.test(s[k])) throw new Error(`Configure armazenamento.${k} para ${company.id}.`);
  }
  const c = company.fonte.conexao;
  if (s.usuario_env === c.usuario_env || s.senha_env === c.senha_env) {
    throw new Error(`Use credenciais separadas para leitura e gravação em ${company.id}.`);
  }
}

export function initStorage(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS consumo_acesys (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      consulta_id TEXT NOT NULL, mes TEXT NOT NULL, produto TEXT NOT NULL,
      versao INTEGER NOT NULL, fornecedor TEXT NOT NULL,
      quantidade INTEGER NOT NULL DEFAULT 0, franquia INTEGER NOT NULL DEFAULT 0,
      estornada INTEGER NOT NULL DEFAULT 0, cache INTEGER NOT NULL DEFAULT 0,
      falhas INTEGER NOT NULL DEFAULT 0, valor INTEGER NOT NULL DEFAULT 0,
      valor_estornado INTEGER NOT NULL DEFAULT 0, custo REAL NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS consumo_acesys_mes ON consumo_acesys(mes, empresa_id);
    CREATE TABLE IF NOT EXISTS consumo_agregado (
      empresa_id TEXT NOT NULL REFERENCES empresas(id), mes TEXT NOT NULL,
      produto TEXT NOT NULL, versao INTEGER NOT NULL, fornecedor TEXT NOT NULL,
      quantidade INTEGER NOT NULL DEFAULT 0, franquia INTEGER NOT NULL DEFAULT 0,
      estornada INTEGER NOT NULL DEFAULT 0, cache INTEGER NOT NULL DEFAULT 0,
      falhas INTEGER NOT NULL DEFAULT 0, valor INTEGER NOT NULL DEFAULT 0,
      valor_estornado INTEGER NOT NULL DEFAULT 0, custo REAL NOT NULL DEFAULT 0,
      PRIMARY KEY(empresa_id, mes, produto, versao, fornecedor)
    );
    CREATE TABLE IF NOT EXISTS demo_acesys_detalhes (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      consulta_id TEXT NOT NULL, dados TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meses_acesys (
      empresa_id TEXT NOT NULL REFERENCES empresas(id), mes TEXT NOT NULL,
      revisao INTEGER NOT NULL, PRIMARY KEY(empresa_id, mes)
    );
    CREATE TABLE IF NOT EXISTS fila_acesys (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      tipo TEXT NOT NULL, referencia TEXT NOT NULL, dados TEXT,
      status TEXT NOT NULL, revisao INTEGER NOT NULL DEFAULT 1,
      tentativas INTEGER NOT NULL DEFAULT 0, proxima INTEGER NOT NULL DEFAULT 0,
      erro TEXT, criado TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS fila_acesys_status ON fila_acesys(status, empresa_id);
    CREATE TABLE IF NOT EXISTS demo_acesys_resultados (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      expira TEXT NOT NULL, dados TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS demo_acesys_versoes (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      expira TEXT NOT NULL, dados TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS demo_acesys_consumo (
      empresa_id TEXT NOT NULL REFERENCES empresas(id), mes TEXT NOT NULL,
      chave TEXT NOT NULL, dados TEXT NOT NULL,
      PRIMARY KEY(empresa_id, mes, chave)
    );
  `);
}

function monthRow(row) {
  const r = upper(row);
  return {
    produto: str(r.TIPO),
    versao_configuracao: Number(r.VERSAO_CONFIG),
    fornecedor: str(r.FORNECEDOR),
    quantidade: Number(r.QUANTIDADE),
    franquia: Number(r.FRANQUIA),
    quantidade_estornada: Number(r.QTD_ESTORNADA),
    cache: Number(r.QTD_CACHE),
    falhas: Number(r.QTD_FALHAS),
    valor_cliente_centavos: Number(r.VALOR_CLIENTE),
    valor_estornado_centavos: Number(r.VALOR_ESTORNADO),
    custo_centavos: round4(r.CUSTO_FORNECEDOR),
    revisao: Number(r.REVISAO),
  };
}

async function blobText(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (typeof value === 'function') {
    return new Promise((resolve, reject) => {
      value((err, name, event) => {
        if (err) return reject(err);
        const chunks = [];
        event.on('data', (c) => chunks.push(Buffer.from(c)));
        event.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        event.on('error', reject);
      });
    });
  }
  throw new Error('Resultado Firebird inválido.');
}

export function createStorage(ctx) {
  const {
    db, one, all, run, transaction, companies, vault, env, demo, now,
    readConsultation, writeConsultation,
  } = ctx;
  const driver = ctx.driver ?? Firebird;
  const timeoutMs = ctx.timeoutMs ?? 10000;
  const locks = new Map();
  const tasks = new Set();
  let closed = false;

  const simulated = (company) => demo && company?.fonte?.tipo === 'demo';
  function configured(company) {
    return Boolean(company && (simulated(company) || (company.fonte?.tipo === 'firebird' && company.fonte.armazenamento)));
  }

  function serial(cid, work) {
    const previous = locks.get(cid) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    locks.set(cid, next);
    const tracked = next.catch(() => {});
    tasks.add(tracked);
    tracked.finally(() => {
      tasks.delete(tracked);
      if (locks.get(cid) === next) locks.delete(cid);
    });
    return next;
  }

  function checkPrivileges(rows, owners, writer, reader) {
    for (const row of rows) {
      const user = str(row.USUARIO);
      const table = str(row.TABELA);
      const p = str(row.PERMISSAO);
      if (p === 'M') throw new Error('Usuário Firebird possui papel administrativo ou adicional.');
      if (p === 'S') continue;
      if (!writer) throw new Error('O usuário de leitura possui permissões além de SELECT.');
      const allowed =
        (['PORTAL_RESULTADOS', 'PORTAL_VERSOES', 'PORTAL_CONSUMO_DETALHADO'].includes(table) && p === 'I') ||
        (table === 'PORTAL_CONSUMO_MENSAL' && ['I', 'U'].includes(p));
      if (!allowed) throw new Error('O usuário de gravação possui permissões fora das novas tabelas.');
    }
    if (owners.length) throw new Error('Os usuários do portal não podem ser proprietários de tabelas Firebird.');
  }

  async function connect(company, writer, work) {
    if (!configured(company)) throw new Error('Armazenamento Acesys não configurado.');
    const c = company.fonte.conexao;
    const s = company.fonte.armazenamento;
    const readerUser = env[c.usuario_env];
    const writerUser = env[s.usuario_env];
    if (!readerUser || !writerUser || !env[c.senha_env] || !env[s.senha_env]) {
      throw new Error('Credenciais Firebird ausentes.');
    }
    const ro = readerUser.trim().toUpperCase();
    const rw = writerUser.trim().toUpperCase();
    if ([ro, rw].includes('SYSDBA') || ro === rw) throw new Error('Separe os usuários de leitura e gravação do Firebird.');
    const user = writer ? writerUser : readerUser;
    let dbc;
    let tx;
    let ended = false;
    let timer;

    const operation = (async () => {
      const connected = await driver.attachAsync({
        host: c.host, port: c.port ?? 3050, database: c.database,
        user, password: env[writer ? s.senha_env : c.senha_env],
        encoding: 'UTF8', lowercase_keys: false, blobAsText: true,
        blobChunkSize: 65535, blobReadChunkSize: 65535,
        connectTimeout: timeoutMs, socketTimeout: timeoutMs,
      });
      if (ended) {
        try { await connected.detachAsync(true); } catch {}
        throw new Error('Tempo esgotado.');
      }
      dbc = connected;
      const t = await dbc.transactionAsync({ readOnly: !writer, wait: false });
      if (ended) {
        try { await t.rollbackAsync(); } catch {}
        throw new Error('Tempo esgotado.');
      }
      tx = t;
      const allowedWrites = new Set([
        SQL.insertResult, SQL.insertMonth, SQL.updateMonth, SQL.insertVersion, SQL.insertDetail,
      ]);
      const query = async (sql, params = []) => {
        if (ended) throw new Error('Tempo esgotado.');
        if (!/^SELECT\s/i.test(sql) && !(writer && allowedWrites.has(sql))) {
          throw new Error('Comando Firebird não permitido.');
        }
        const rows = await tx.queryAsync(sql, params);
        return Array.isArray(rows) ? rows.map(upper) : [];
      };
      const identity = company.fonte.mapeamento.identidade;
      const ids = await query(`SELECT FIRST 2 ${ident(identity.coluna)} AS PORTAL_ID FROM ${ident(identity.tabela)}`);
      if (ids.length !== 1 || str(ids[0].PORTAL_ID) !== String(identity.valor)) {
        throw new Error('Identidade da instalação Firebird divergente.');
      }
      const current = writer ? rw : ro;
      const privileges = await query(SQL.privileges, [current]);
      const owners = await query(SQL.owners, [current]);
      checkPrivileges(privileges, owners, writer);
      const result = await work(query);
      if (ended) throw new Error('Tempo esgotado.');
      if (writer) await tx.commitAsync();
      else await tx.rollbackAsync();
      tx = null;
      return result;
    })();

    try {
      return await Promise.race([
        operation,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Tempo esgotado.')), timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timer);
      ended = true;
      const cleanup = (async () => {
        if (tx) { try { await tx.rollbackAsync(); } catch {} }
        if (dbc) { try { await dbc.detachAsync(true); } catch {} }
      })();
      await Promise.race([cleanup, new Promise((r) => setTimeout(r, 500).unref())]);
    }
  }

  async function check(company) {
    try {
      if (!configured(company)) throw new Error('Armazenamento não configurado.');
      if (simulated(company)) return;
      if (!vault.enabled) throw new Error('Criptografia obrigatória para armazenar resultados no Acesys.');
      await connect(company, true, async (q) => {
        await q('SELECT FIRST 1 ID FROM PORTAL_RESULTADOS');
        await q('SELECT FIRST 1 ID FROM PORTAL_CONSUMO_DETALHADO');
        await q('SELECT FIRST 1 ID FROM PORTAL_VERSOES');
        await q('SELECT FIRST 1 MES FROM PORTAL_CONSUMO_MENSAL');
      });
      await connect(company, false, async (q) => {
        await q('SELECT FIRST 1 ID FROM PORTAL_RESULTADOS');
        await q('SELECT FIRST 1 ID FROM PORTAL_CONSUMO_DETALHADO');
        await q('SELECT FIRST 1 MES FROM PORTAL_CONSUMO_MENSAL');
      });
    } catch {
      fail(503, 'ARMAZENAMENTO_INDISPONIVEL',
        'O armazenamento de consultas no Acesys está indisponível ou não foi configurado. Nenhuma consulta foi realizada e nenhum valor foi cobrado.');
    }
  }

  const resultId = (cid, consultationId, product) => sha256(JSON.stringify([cid, consultationId, product]));
  const context = (cid, id) => `acesys:${cid}:${id}`;
  const decodeStored = (cid, id, value) => JSON.stringify(vault.unpack(value, context(cid, id)));

  // Previous development versions queued automatic deletions. Never execute them.
  run("DELETE FROM fila_acesys WHERE tipo='exclusao'");

  function enqueue(cid, tipo, referencia, dados = null) {
    const id = `${tipo}:${cid}:${referencia}`;
    run(`INSERT INTO fila_acesys(id,empresa_id,tipo,referencia,dados,status,revisao,tentativas,proxima,criado)
      VALUES(?,?,?,?,?,'pendente',1,0,0,?)
      ON CONFLICT(id) DO UPDATE SET status='pendente',revisao=fila_acesys.revisao+1,
        dados=excluded.dados,proxima=0`,
    id, cid, tipo, referencia, dados == null ? null : vault.pack(dados, 'fila_acesys'), now());
  }

  function markMonth(cid, month) {
    run(`INSERT INTO meses_acesys(empresa_id,mes,revisao) VALUES(?,?,1)
      ON CONFLICT(empresa_id,mes) DO UPDATE SET revisao=meses_acesys.revisao+1`, cid, month);
    enqueue(cid, 'consumo', month);
  }

  function detailRow(r, created) {
    const refunded = String(r.id).startsWith('estorno:');
    return {
      ID: sha256(JSON.stringify([r.empresa_id, r.id])),
      EMPRESA_ID: r.empresa_id, CONSULTA_ID: r.consulta_id, MES: r.mes,
      TIPO: r.produto, VERSAO_CONFIG: Number(r.versao), FORNECEDOR: r.fornecedor,
      EVENTO: refunded ? 'estorno' : 'consulta',
      QUANTIDADE: Number(r.quantidade), FRANQUIA: Number(r.franquia),
      QTD_ESTORNADA: Number(r.estornada), QTD_CACHE: Number(r.cache), QTD_FALHAS: Number(r.falhas),
      VALOR_CLIENTE: Number(r.valor), VALOR_ESTORNADO: Number(r.valor_estornado),
      CUSTO_FORNECEDOR: round4(r.custo), CRIADO_EM: created,
    };
  }

  function addAggregate(r) {
    run(`INSERT INTO consumo_agregado
      (empresa_id,mes,produto,versao,fornecedor,quantidade,franquia,estornada,cache,falhas,valor,valor_estornado,custo)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(empresa_id,mes,produto,versao,fornecedor) DO UPDATE SET
        quantidade=consumo_agregado.quantidade+excluded.quantidade,
        franquia=consumo_agregado.franquia+excluded.franquia,
        estornada=consumo_agregado.estornada+excluded.estornada,
        cache=consumo_agregado.cache+excluded.cache,
        falhas=consumo_agregado.falhas+excluded.falhas,
        valor=consumo_agregado.valor+excluded.valor,
        valor_estornado=consumo_agregado.valor_estornado+excluded.valor_estornado,
        custo=consumo_agregado.custo+excluded.custo`,
    r.empresa_id, r.mes, r.produto, Number(r.versao), r.fornecedor,
    Number(r.quantidade), Number(r.franquia), Number(r.estornada), Number(r.cache),
    Number(r.falhas), Number(r.valor), Number(r.valor_estornado), Number(r.custo));
  }

  function extract(item) {
    const out = {};
    for (const k of [...contentFields, 'fornecedor', 'consultado_em', 'simulado']) {
      if (item[k] !== undefined) out[k] = structuredClone(item[k]);
    }
    return out;
  }

  function strip(item) {
    for (const k of contentFields) delete item[k];
  }

  function versionRow(cid, tipo, quoteId, consultationId, version, created, data) {
    const id = sha256(JSON.stringify([cid, tipo, consultationId ?? quoteId]));
    return {
      ID: id, EMPRESA_ID: cid, TIPO: tipo, ORCAMENTO_ID: quoteId,
      CONSULTA_ID: consultationId ?? null, VERSAO_CONFIG: version,
      CRIADO_EM: created,
      DADOS: JSON.stringify(data),
    };
  }
  const versionColumns = ['ID', 'EMPRESA_ID', 'TIPO', 'ORCAMENTO_ID', 'CONSULTA_ID', 'VERSAO_CONFIG', 'CRIADO_EM', 'DADOS'];

  async function insertVersions(q, rows) {
    for (const r of rows) {
      const found = await q(SQL.findVersion, [r.ID, r.EMPRESA_ID]);
      if (!found.length) await q(SQL.insertVersion, versionColumns.map((k) => r[k] ?? null));
    }
  }
  function insertDemoVersions(rows) {
    for (const r of rows) {
      run('INSERT OR IGNORE INTO demo_acesys_versoes(id,empresa_id,expira,dados) VALUES(?,?,?,?)',
        r.ID, r.EMPRESA_ID, '', vault.pack(r, 'demo_acesys_versoes'));
    }
  }

  async function saveQuote(company, quote) {
    const row = versionRow(company.id, 'orcamento', quote.orcamento_id, null, quote.versao_configuracao, now(), {
      itens: quote.itens.map((i) => ({
        produto: i.produto, preco_centavos: i.preco_centavos, origem_prevista: i.origem_prevista,
        comercial: i.comercial,
      })),
      total_maximo_centavos: quote.total_maximo_centavos,
      expira_em: quote.expira_em,
    });
    try {
      if (simulated(company)) {
        insertDemoVersions([row]);
      } else {
        await connect(company, true, (q) => insertVersions(q, [row]));
      }
    } catch {
      fail(503, 'ARMAZENAMENTO_INDISPONIVEL',
        'Não foi possível registrar o orçamento no Acesys. Nenhuma consulta foi realizada e nenhum valor foi cobrado.');
    }
  }

  // Called inside the same transaction that settles the consultation.
  function record(c) {
    const cid = c.empresa_id;
    const month = localMonth(c.finalizado_em);
    if (one('SELECT id FROM fila_acesys WHERE id=?', `resultado:${cid}:${c.id}`)) return;
    const results = [];
    const details = [];
    const attempts = all('SELECT id,fornecedor,produto,status,custo,protocolo,duracao,criado FROM tentativas_fornecedor WHERE empresa_id=? AND consulta_id=?', cid, c.id);
    let recorded = false;

    for (const [product, item] of Object.entries(c.itens)) {
      const snap = item.comercial;
      if (!snap) continue;
      const delivered = success(item);
      const fresh = delivered && !item.cache && !item.incluido_no_serasa;
      const groups = new Map();
      const group = (provider) => {
        if (!groups.has(provider)) {
          groups.set(provider, {
            fornecedor: provider, quantidade: 0, franquia: 0, cache: 0, falhas: 0,
            valor: 0, custo: 0,
          });
        }
        return groups.get(provider);
      };
      const provider = item.fornecedor_id ?? snap.fornecedor;
      const main = group(provider);
      if (fresh) {
        if (item.franquia_utilizada) main.franquia = 1;
        else main.quantidade = 1;
        main.valor = item.cobrado_centavos ?? 0;
      } else if (delivered) {
        main.cache = 1;
      } else {
        main.falhas = 1;
      }

      const itemAttempts = attempts.filter((a) => a.produto === product);
      if (itemAttempts.length) {
        for (const a of itemAttempts) {
          const id = ctx.providerId(a.fornecedor);
          group(id).custo += Number(a.custo) || 0;
        }
      } else if (fresh && !ctx.realProviders()) {
        main.custo = snap.custo_centavos;
      }

      for (const g of groups.values()) {
        const r = {
          id: `${c.id}:${product}:${g.fornecedor}`, empresa_id: cid, consulta_id: c.id,
          mes: month, produto: product, versao: snap.versao, fornecedor: g.fornecedor,
          quantidade: g.quantidade, franquia: g.franquia, estornada: 0, cache: g.cache,
          falhas: g.falhas, valor: g.valor, valor_estornado: 0, custo: round4(g.custo),
        };
        addAggregate(r);
        details.push(detailRow(r, c.finalizado_em));
        recorded = true;
      }

      if (delivered) {
        if (!item.armazenamento_id) item.armazenamento_id = resultId(cid, c.id, product);
        const existing = item.armazenamento_id;
        const own = existing === resultId(cid, c.id, product);
        if (own) {
          const consulted = item.consultado_em && Number.isFinite(Date.parse(item.consultado_em))
            ? new Date(item.consultado_em).toISOString() : c.finalizado_em;
          results.push({
            ID: existing, EMPRESA_ID: cid, CONSULTA_ID: c.id, TIPO: product,
            CADASTRO_FONTE: c.registro_acesys?.fonte ?? null,
            CADASTRO_NUMERO: c.registro_acesys?.numero ?? null,
            CADASTRO_FILIAL: c.registro_acesys?.filial ?? null,
            DOCUMENTO: c.registro_acesys?.documento ?? c.cadastro?.documento ?? null,
            NOME: c.cadastro?.nome == null ? null : String(c.cadastro.nome).slice(0, 200),
            FORNECEDOR: provider, STATUS: item.status, VERSAO_CONFIG: snap.versao,
            CONSULTADO_EM: consulted,
            RESULTADO: JSON.stringify(extract(item)),
          });
        }
      }
    }
    const consultedDocument = c.registro_acesys?.documento ?? c.cadastro?.documento ?? null;
    delete c.registro_acesys;
    const versions = [versionRow(cid, 'consulta', c.orcamento_id, c.id, c.versao_configuracao, c.finalizado_em, {
      status: c.status,
      mes: month,
      criado_em: c.criado_em,
      finalidade: c.finalidade ?? null,
      usuario_id: c.usuario_id ?? null,
      usuario: c.usuario ?? null,
      cadastro: {
        ...c.cadastro,
        nome: c.cadastro?.nome ?? null,
        documento: consultedDocument,
        numero: c.cadastro?.numero ?? null,
        filial: c.cadastro?.filial ?? null,
        uf: c.cadastro?.uf ?? null,
      },
      modo: c.modo ?? null,
      tentativas: attempts.map((a) => ({ ...a })),
      cobranca: c.cobranca,
      itens: Object.values(c.itens).map((i) => ({
        produto: i.produto, status: i.status, preco_centavos: i.preco_centavos,
        cobrado_centavos: i.cobrado_centavos ?? 0,
        cache: Boolean(i.cache), incluido_no_serasa: Boolean(i.incluido_no_serasa),
        franquia_utilizada: Boolean(i.franquia_utilizada), comercial: i.comercial ?? null,
        fornecedor: i.fornecedor_id ?? i.comercial?.fornecedor ?? null,
        armazenamento_id: i.armazenamento_id ?? null,
        ...(i.erro ? { erro: i.erro } : {}),
        ...(i.consultado_em ? { consultado_em: i.consultado_em } : {}),
        ...(i.fornecedor ? { fornecedor_nome: i.fornecedor } : {}),
        ...(i.simulado !== undefined ? { simulado: i.simulado } : {}),
      })),
    })];
    enqueue(cid, 'resultado', c.id, { resultados: results, versoes: versions, detalhes: details });
    run('DELETE FROM tentativas_fornecedor WHERE empresa_id=? AND consulta_id=?', cid, c.id);
    if (recorded) markMonth(cid, month);
    c.armazenamento = { status: 'pendente' };
  }

  function detailFromRemote(row) {
    const r = upper(row);
    return {
      produto: str(r.TIPO), versao: Number(r.VERSAO_CONFIG), fornecedor: str(r.FORNECEDOR),
      evento: str(r.EVENTO), quantidade: Number(r.QUANTIDADE), valor: Number(r.VALOR_CLIENTE),
      id: str(r.ID),
    };
  }

  async function readConsumption(company, c) {
    const cid = company.id;
    const jobs = all(`SELECT dados FROM fila_acesys WHERE empresa_id=? AND status='pendente'
      AND tipo IN ('resultado','estorno','detalhe') AND dados IS NOT NULL`, cid);
    const found = new Map();
    for (const job of jobs) {
      const payload = vault.unpack(job.dados, 'fila_acesys');
      for (const d of Array.isArray(payload) ? [] : (payload.detalhes ?? [])) {
        if (d.CONSULTA_ID === c.id) found.set(d.ID, detailFromRemote(d));
      }
    }
    try {
      let rows;
      if (simulated(company)) {
        rows = all('SELECT dados FROM demo_acesys_detalhes WHERE empresa_id=? AND consulta_id=?', cid, c.id)
          .map((r) => vault.unpack(r.dados, 'demo_acesys_detalhes'));
      } else {
        rows = await connect(company, false, (q) => q(SQL.readDetails, [cid, c.id]));
      }
      for (const row of rows) {
        const d = detailFromRemote(row);
        found.set(d.id, d);
      }
    } catch {
      // A pending original write contains the complete consumption of this consultation.
      const pending = one("SELECT dados FROM fila_acesys WHERE id=? AND status='pendente'", `resultado:${cid}:${c.id}`);
      const payload = pending?.dados ? vault.unpack(pending.dados, 'fila_acesys') : null;
      if (!payload || Array.isArray(payload) || !payload.detalhes) {
        fail(503, 'ARMAZENAMENTO_INDISPONIVEL', 'Não foi possível ler o consumo no Acesys. O estorno não foi realizado.');
      }
    }
    return [...found.values()];
  }

  function refund(c, motivo = null, details = null) {
    const cid = c.empresa_id;
    if (!Array.isArray(details)) {
      fail(503, 'ARMAZENAMENTO_INDISPONIVEL', 'Não foi possível ler o consumo no Acesys. O estorno não foi realizado.');
    }
    const month = localMonth(c.estorno?.criado_em ?? now());
    const created = c.estorno?.criado_em ?? now();
    const refunds = [];
    for (const r of details) {
      if (r.evento !== 'consulta' || (!Number(r.quantidade) && !Number(r.valor))) continue;
      const row = {
        id: `estorno:${c.id}:${r.produto}:${r.fornecedor}`, empresa_id: cid, consulta_id: c.id,
        mes: month, produto: r.produto, versao: r.versao, fornecedor: r.fornecedor,
        quantidade: 0, franquia: 0, estornada: Number(r.quantidade), cache: 0, falhas: 0,
        valor: 0, valor_estornado: Number(r.valor), custo: 0,
      };
      addAggregate(row);
      refunds.push(detailRow(row, created));
    }
    const total = refunds.reduce((sum, r) => sum + r.VALOR_ESTORNADO, 0);
    if (total !== Number(c.estorno?.valor_centavos ?? 0)) {
      fail(409, 'CONSUMO_DIVERGENTE', 'O consumo no Acesys difere do valor cobrado. O estorno não foi realizado.');
    }
    if (refunds.length) {
      markMonth(cid, month);
      enqueue(cid, 'estorno', c.id, {
        resultados: [],
        detalhes: refunds,
        versoes: c.orcamento_id && c.versao_configuracao != null
          ? [versionRow(cid, 'estorno', c.orcamento_id, c.id, c.versao_configuracao, created, {
            mes: month, motivo: motivo ?? null, estorno: c.estorno ?? null,
          })] : [],
      });
    }
  }

  function localMonthRows(cid, month) {
    return all(`SELECT produto,versao,fornecedor,
        SUM(quantidade) AS quantidade,SUM(franquia) AS franquia,SUM(estornada) AS estornada,
        SUM(cache) AS cache,SUM(falhas) AS falhas,SUM(valor) AS valor,
        SUM(valor_estornado) AS valor_estornado,SUM(custo) AS custo
      FROM consumo_agregado WHERE empresa_id=? AND mes=?
      GROUP BY produto,versao,fornecedor ORDER BY produto,versao,fornecedor`, cid, month);
  }

  function snapshot(cid, month) {
    const revision = Number(one('SELECT revisao FROM meses_acesys WHERE empresa_id=? AND mes=?', cid, month)?.revisao ?? 0);
    return localMonthRows(cid, month).map((r) => ({
      EMPRESA_ID: cid, MES: month, TIPO: r.produto, VERSAO_CONFIG: Number(r.versao), FORNECEDOR: r.fornecedor,
      QUANTIDADE: Number(r.quantidade), FRANQUIA: Number(r.franquia), QTD_ESTORNADA: Number(r.estornada),
      QTD_CACHE: Number(r.cache), QTD_FALHAS: Number(r.falhas),
      VALOR_CLIENTE: Number(r.valor), VALOR_ESTORNADO: Number(r.valor_estornado),
      CUSTO_FORNECEDOR: round4(r.custo), REVISAO: revision, ATUALIZADO_EM: now(),
    }));
  }

  async function write(company, job) {
    const cid = company.id;
    if (job.tipo === 'exclusao') return;
    const payload = ['resultado', 'estorno', 'detalhe'].includes(job.tipo) && job.dados ? vault.unpack(job.dados, 'fila_acesys') : [];
    // Convert entries queued by the previous encrypted format before writing them.
    const results = (Array.isArray(payload) ? payload : payload.resultados).map(({ EXPIRA_EM, ...r }) => ({
      ...r, RESULTADO: decodeStored(cid, r.ID, r.RESULTADO),
    }));
    const versions = (Array.isArray(payload) ? [] : payload.versoes).map(({ EXPIRA_EM, ...r }) => ({
      ...r, DADOS: decodeStored(cid, r.ID, r.DADOS),
    }));
    const details = Array.isArray(payload) ? [] : (payload.detalhes ?? []);
    const months = job.tipo === 'consumo' ? snapshot(cid, job.referencia) : [];

    if (simulated(company)) {
      if (demoFailures.has(cid)) throw new Error('Falha simulada de gravação.');
      transaction(() => {
        for (const r of results) {
          run('INSERT OR IGNORE INTO demo_acesys_resultados(id,empresa_id,expira,dados) VALUES(?,?,?,?)',
            r.ID, cid, '', vault.pack(r, 'demo_acesys_resultados'));
        }
        for (const m of months) {
          const key = JSON.stringify(MONTH_KEY.slice(2).map((k) => m[k]));
          run(`INSERT INTO demo_acesys_consumo(empresa_id,mes,chave,dados) VALUES(?,?,?,?)
            ON CONFLICT(empresa_id,mes,chave) DO UPDATE SET dados=excluded.dados`,
          cid, m.MES, key, JSON.stringify(m));
        }
        insertDemoVersions(versions);
        for (const d of details) {
          run('INSERT OR IGNORE INTO demo_acesys_detalhes(id,empresa_id,consulta_id,dados) VALUES(?,?,?,?)',
            d.ID, cid, d.CONSULTA_ID, vault.pack(d, 'demo_acesys_detalhes'));
        }
      });
      return;
    }

    await connect(company, true, async (q) => {
      for (const r of results) {
        const found = await q(SQL.findResult, [r.ID, cid]);
        if (!found.length) await q(SQL.insertResult, RESULT_COLUMNS.map((k) => r[k] ?? null));
      }
      for (const m of months) {
        const key = MONTH_KEY.map((k) => m[k]);
        const found = await q(SQL.findMonth, key);
        if (!found.length) {
          await q(SQL.insertMonth, [...key, ...MONTH_VALUES.map((k) => m[k])]);
        } else {
          const remote = Number(found[0].REVISAO);
          if (remote > m.REVISAO) throw new Error('Consumo no Acesys mais recente que o registro do portal.');
          if (remote < m.REVISAO) await q(SQL.updateMonth, [...MONTH_VALUES.map((k) => m[k]), ...key, m.REVISAO]);
        }
      }
      await insertVersions(q, versions);
      for (const d of details) {
        const found = await q(SQL.findDetail, [d.ID, cid]);
        if (!found.length) await q(SQL.insertDetail, DETAIL_COLUMNS.map((k) => d[k] ?? null));
      }
    });
  }

  const demoFailures = new Set();

  function removeLocalCopies(cid, consultationId) {
    const c = readConsultation(cid, consultationId);
    if (!c) return;
    if (c.dados_excluidos) return;
    for (const item of Object.values(c.itens)) {
      if (item.armazenamento_id && isStored(cid, item.armazenamento_id)) strip(item);
      if (item.anterior?.armazenamento_id && isStored(cid, item.anterior.armazenamento_id)) {
        item.anterior = {
          armazenamento_id: item.anterior.armazenamento_id,
          consultado_em: item.anterior.consultado_em,
          desatualizado: true,
        };
      }
    }
    const monthJob = one('SELECT status FROM fila_acesys WHERE id=?', `consumo:${cid}:${localMonth(c.finalizado_em ?? c.criado_em)}`);
    const own = one('SELECT status FROM fila_acesys WHERE id=?', `resultado:${cid}:${c.id}`);
    const done = (!monthJob || monthJob.status === 'concluido') && (!own || own.status === 'concluido');
    c.armazenamento = done ? { status: 'gravado', gravado_em: c.armazenamento?.gravado_em ?? now() } : { status: 'pendente' };
    writeConsultation(c);

    for (const row of all('SELECT chave,dados FROM cache WHERE empresa_id=?', cid)) {
      const cached = vault.unpack(row.dados, 'cache');
      if (cached.armazenamento_id && cached.dados !== undefined && isStored(cid, cached.armazenamento_id)) {
        run('UPDATE cache SET dados=? WHERE empresa_id=? AND chave=?',
          vault.pack(cacheReference(cached), 'cache'), cid, row.chave);
      }
    }
  }

  function cacheReference(cached) {
    return {
      armazenamento_id: cached.armazenamento_id,
      status: cached.status,
      consultado_em: cached.consultado_em,
      fornecedor: cached.fornecedor,
      fornecedor_id: cached.fornecedor_id,
      simulado: Boolean(cached.simulado),
      ...(cached.incluido_no_serasa ? { incluido_no_serasa: true } : {}),
      referencia_externa: true,
    };
  }

  function isStored(cid, id) {
    const row = one(`SELECT f.status,f.dados FROM fila_acesys f
      JOIN resultados_acesys r ON r.fila_id=f.id
      WHERE r.id=? AND r.empresa_id=?`, id, cid);
    return row?.status === 'concluido';
  }

  async function processJob(job) {
    const company = companies.get(job.empresa_id);
    if (!company) return;
    try {
      await write(company, job);
      transaction(() => {
        const current = one('SELECT revisao FROM fila_acesys WHERE id=?', job.id);
        if (!current) return;
        if (Number(current.revisao) === Number(job.revisao)) {
          run("UPDATE fila_acesys SET status='concluido',dados=NULL,erro=NULL,tentativas=tentativas+1 WHERE id=?", job.id);
        }
        if (job.tipo === 'resultado') removeLocalCopies(job.empresa_id, job.referencia);
        if (['resultado', 'consumo'].includes(job.tipo)) finishPendingConsultations(job.empresa_id);
      });
    } catch (err) {
      if (closed && /closed|not open/i.test(String(err?.message))) return;
      const attempts = Number(job.tentativas) + 1;
      const delay = Math.min(3600_000, 5000 * (2 ** Math.min(attempts - 1, 10)));
      transaction(() => {
        run("UPDATE fila_acesys SET status='pendente',tentativas=?,proxima=?,erro=? WHERE id=?",
          attempts, Date.parse(now()) + delay, 'FALHA_GRAVACAO_ACESYS', job.id);
        if (job.tipo === 'resultado') {
          const c = readConsultation(job.empresa_id, job.referencia);
          if (c && !c.dados_excluidos) {
            c.armazenamento = { status: 'falhou', tentativas: attempts };
            writeConsultation(c);
          }
        }
      });
    }
  }

  function finishPendingConsultations(cid) {
    const rows = all(`SELECT c.id,c.dados FROM consultas c
      JOIN consultas_armazenamento a ON a.consulta_id=c.id
      WHERE c.empresa_id=?`, cid);
    for (const row of rows) {
      const c = vault.unpack(row.dados, 'consultas');
      if (c.dados_excluidos) {
        run('DELETE FROM consultas_armazenamento WHERE consulta_id=?', c.id);
        continue;
      }
      const resultJob = one('SELECT status FROM fila_acesys WHERE id=?', `resultado:${cid}:${c.id}`);
      if (resultJob && resultJob.status !== 'concluido') continue;
      const month = localMonth(c.finalizado_em ?? c.criado_em);
      const monthJob = one('SELECT status FROM fila_acesys WHERE id=?', `consumo:${cid}:${month}`);
      if (monthJob && monthJob.status !== 'concluido') continue;

      // A cached result can depend on another consultation's pending write.
      const refs = Object.values(c.itens).flatMap((i) => [i.armazenamento_id, i.anterior?.armazenamento_id]).filter(Boolean);
      if (refs.some((id) => {
        const r = one('SELECT f.status FROM resultados_acesys r JOIN fila_acesys f ON f.id=r.fila_id WHERE r.id=? AND r.empresa_id=?', id, cid);
        return r && r.status !== 'concluido';
      })) continue;

      removeLocalCopies(cid, c.id);
      run('DELETE FROM consultas_armazenamento WHERE consulta_id=?', c.id);
      const current = readConsultation(cid, c.id);
      if (current?.contrato === 2) compactConsultation(current);
    }
  }

  // Keep only access control, idempotency and the values needed for wallet and billing.
  function compactConsultation(c) {
    const compact = {
      id: c.id, empresa_id: c.empresa_id, usuario_id: c.usuario_id,
      contrato: 2, orcamento_id: c.orcamento_id, cadastro_id: c.cadastro_id,
      criado_em: c.criado_em, finalizado_em: c.finalizado_em,
      status: c.status, modalidade: c.modalidade,
      versao_configuracao: c.versao_configuracao,
      cobranca: c.cobranca, dados_excluidos: true,
      cadastro: { nome: '', documento: '', numero: '' },
      armazenamento: c.armazenamento,
      itens: Object.fromEntries(Object.entries(c.itens).map(([p, i]) => [p, {
        produto: p, status: i.status, preco_centavos: i.preco_centavos,
        cobrado_centavos: i.cobrado_centavos ?? 0,
        ...(i.acesso_restrito !== undefined ? { acesso_restrito: i.acesso_restrito } : {}),
        ...(i.cache ? { cache: true } : {}),
        ...(i.incluido_no_serasa ? { incluido_no_serasa: true } : {}),
        ...(i.franquia ? { franquia: true, franquia_utilizada: Boolean(i.franquia_utilizada) } : {}),
        ...(i.armazenamento_id ? { armazenamento_id: i.armazenamento_id } : {}),
        ...(i.anterior?.armazenamento_id ? { anterior: {
          armazenamento_id: i.anterior.armazenamento_id, desatualizado: true,
        } } : {}),
      }])),
      ...(c.fechamento_id ? { fechamento_id: c.fechamento_id } : {}),
      ...(c.estornada ? { estornada: true, estorno: c.estorno } : {}),
      ...(c.pago_legado_centavos ? { pago_legado_centavos: c.pago_legado_centavos } : {}),
    };
    writeConsultation(compact);
    run('UPDATE orcamentos SET dados=? WHERE id=? AND empresa_id=?',
      vault.pack({ expira_em: c.criado_em, dados_excluidos: true }, 'orcamentos'), c.orcamento_id, c.empresa_id);
  }

  async function flush(cid = null, { force = false } = {}) {
    if (closed) return;
    const ids = cid ? [cid] : [...companies.keys()];
    await Promise.all(ids.map((id) => serial(id, async () => {
      if (closed) return;
      let more = true;
      while (more && !closed) {
        const jobs = all(`SELECT * FROM fila_acesys WHERE empresa_id=? AND status='pendente'
          ${force ? '' : 'AND proxima<=?'}
          ORDER BY CASE tipo WHEN 'resultado' THEN 0 WHEN 'consumo' THEN 1 ELSE 2 END, criado, id LIMIT 100`,
        id, ...(force ? [] : [Date.parse(now())]));
        more = jobs.length === 100;
        for (const job of jobs) {
          if (closed) break;
          const current = one('SELECT * FROM fila_acesys WHERE id=?', job.id);
          if (!current || current.status !== 'pendente') continue;
          await processJob(current);
          const after = one('SELECT status FROM fila_acesys WHERE id=?', job.id);
          // Avoid waiting for every queued item when the installation is offline.
          if (after?.status === 'pendente') { more = false; break; }
        }
      }
      transaction(() => finishPendingConsultations(id));
    })));
  }

  function track(c) {
    run('INSERT OR IGNORE INTO consultas_armazenamento(consulta_id,empresa_id) VALUES(?,?)', c.id, c.empresa_id);
    for (const [product, item] of Object.entries(c.itens)) {
      if (item.armazenamento_id === resultId(c.empresa_id, c.id, product)) {
        run('INSERT OR IGNORE INTO resultados_acesys(id,empresa_id,fila_id) VALUES(?,?,?)',
          item.armazenamento_id, c.empresa_id, `resultado:${c.empresa_id}:${c.id}`);
      }
    }
  }

  async function readResults(company, ids) {
    const unique = [...new Set(ids.filter(Boolean))];
    const out = new Map();
    if (!unique.length) return out;
    const cid = company.id;
    const missing = [];

    // Pending writes remain available from the durable local queue.
    for (const id of unique) {
      const row = one(`SELECT f.dados,f.status FROM resultados_acesys r
        JOIN fila_acesys f ON f.id=r.fila_id WHERE r.id=? AND r.empresa_id=?`, id, cid);
      if (row?.status === 'pendente' && row.dados) {
        const payload = vault.unpack(row.dados, 'fila_acesys');
        const found = (Array.isArray(payload) ? payload : payload.resultados).find((r) => r.ID === id);
        if (found) {
          out.set(id, vault.unpack(found.RESULTADO, context(cid, id)));
          continue;
        }
      }
      missing.push(id);
    }
    if (!missing.length) return out;

    const decode = async (rows) => {
      for (const row of rows) {
        const id = str(row.ID);
        const value = await blobText(row.RESULTADO);
        out.set(id, vault.unpack(value, context(cid, id)));
      }
    };
    if (simulated(company)) {
      for (const id of missing) {
        const row = one('SELECT dados FROM demo_acesys_resultados WHERE id=? AND empresa_id=?', id, cid);
        if (row) await decode([vault.unpack(row.dados, 'demo_acesys_resultados')]);
      }
      return out;
    }
    try {
      await connect(company, false, async (q) => {
        const rows = await q(
          `SELECT ID, RESULTADO FROM PORTAL_RESULTADOS WHERE EMPRESA_ID = ? AND ID IN (${missing.map(() => '?').join(', ')})`,
          [cid, ...missing],
        );
        await decode(rows);
      });
    } catch {
      fail(503, 'ARMAZENAMENTO_INDISPONIVEL', 'Não foi possível ler os resultados armazenados no Acesys. Tente novamente.');
    }
    return out;
  }

  async function readConsultationRecord(company, c) {
    const cid = company.id;
    const id = sha256(JSON.stringify([cid, 'consulta', c.id]));
    const job = one('SELECT dados,status FROM fila_acesys WHERE id=?', `resultado:${cid}:${c.id}`);
    if (job?.status === 'pendente' && job.dados) {
      const payload = vault.unpack(job.dados, 'fila_acesys');
      const found = (Array.isArray(payload) ? [] : payload.versoes).find((v) => v.ID === id);
      if (found) return vault.unpack(found.DADOS, context(cid, id));
    }
    if (simulated(company)) {
      const row = one('SELECT dados FROM demo_acesys_versoes WHERE id=? AND empresa_id=?', id, cid);
      return row ? vault.unpack(vault.unpack(row.dados, 'demo_acesys_versoes').DADOS, context(cid, id)) : null;
    }
    try {
      return await connect(company, false, async (q) => {
        const rows = await q(SQL.readVersion, [id, cid]);
        return rows.length ? vault.unpack(await blobText(rows[0].DADOS), context(cid, id)) : null;
      });
    } catch {
      fail(503, 'ARMAZENAMENTO_INDISPONIVEL', 'Não foi possível ler os resultados armazenados no Acesys. Tente novamente.');
    }
  }

  async function readMonth(company, month) {
    if (simulated(company)) {
      return all('SELECT dados FROM demo_acesys_consumo WHERE empresa_id=? AND mes=?', company.id, month)
        .map((r) => monthRow(JSON.parse(r.dados)));
    }
    return connect(company, false, async (q) => (await q(SQL.readMonth, [company.id, month])).map(monthRow));
  }

  function pendingForMonth(month) {
    let count = 0;
    for (const job of all("SELECT * FROM fila_acesys WHERE status='pendente'")) {
      if (job.tipo === 'consumo') {
        if (job.referencia === month) count++;
        continue;
      }
      let related = false;
      const payload = job.dados ? vault.unpack(job.dados, 'fila_acesys') : null;
      if (payload && !Array.isArray(payload)) {
        related = (payload.detalhes ?? []).some((d) => d.MES === month);
      }
      if (!related && job.tipo === 'resultado') {
        const c = readConsultation(job.empresa_id, job.referencia);
        related = Boolean(c && localMonth(c.finalizado_em ?? c.criado_em) === month);
      }
      if (related) count++;
    }
    return count;
  }

  function retry(cid) {
    run("UPDATE fila_acesys SET proxima=0 WHERE empresa_id=? AND status='pendente'", cid);
  }

  function status(cid) {
    const rows = all("SELECT tipo,tentativas,erro,criado FROM fila_acesys WHERE empresa_id=? AND status='pendente' ORDER BY criado", cid);
    return {
      configurado: configured(companies.get(cid)),
      simulado: simulated(companies.get(cid)),
      pendentes: rows.length,
      falhas: rows.filter((r) => r.erro).length,
      simulando_falha: demoFailures.has(cid),
    };
  }

  // Move details left by the previous version into the durable queue.
  transaction(() => {
    const legacy = all('SELECT * FROM consumo_acesys ORDER BY empresa_id, mes, id');
    const groups = new Map();
    for (const r of legacy) {
      addAggregate(r);
      const key = JSON.stringify([r.empresa_id, r.mes]);
      if (!groups.has(key)) groups.set(key, []);
      const c = readConsultation(r.empresa_id, r.consulta_id);
      const refunded = String(r.id).startsWith('estorno:');
      const created = (refunded ? c?.estorno?.criado_em : c?.finalizado_em) ?? c?.criado_em ?? now();
      groups.get(key).push(detailRow(r, created));
    }
    for (const [key, rows] of groups) {
      const [cid, month] = JSON.parse(key);
      for (let i = 0; i < rows.length; i += 100) {
        const chunk = rows.slice(i, i + 100);
        enqueue(cid, 'detalhe', `${month}:${sha256(JSON.stringify(chunk.map((r) => r.ID)))}`, {
          resultados: [], versoes: [], detalhes: chunk,
        });
      }
    }
    if (legacy.length) run('DELETE FROM consumo_acesys');
    if (!one("SELECT valor FROM meta WHERE chave='consultas_acesys_compactadas'")) {
      for (const row of all('SELECT id,empresa_id,dados FROM consultas')) {
        const c = vault.unpack(row.dados, 'consultas');
        if (c.contrato === 2 && c.status !== 'em_processamento' && !c.dados_excluidos) {
          run('INSERT OR IGNORE INTO consultas_armazenamento(consulta_id,empresa_id) VALUES(?,?)', row.id, row.empresa_id);
        }
      }
      run("INSERT INTO meta(chave,valor) VALUES('consultas_acesys_compactadas','1')");
    }
  });

  transaction(() => {
    for (const cid of companies.keys()) {
      if (one('SELECT consulta_id FROM consultas_armazenamento WHERE empresa_id=? LIMIT 1', cid)) {
        finishPendingConsultations(cid);
      }
    }
  });

  async function readConsultationRecords(company, list) {
    const cid = company.id;
    const out = new Map();
    const ids = new Map();
    for (const c of list) {
      const id = sha256(JSON.stringify([cid, 'consulta', c.id]));
      const job = one("SELECT dados FROM fila_acesys WHERE id=? AND status='pendente'", `resultado:${cid}:${c.id}`);
      if (job?.dados) {
        const payload = vault.unpack(job.dados, 'fila_acesys');
        const found = (Array.isArray(payload) ? [] : payload.versoes).find((v) => v.ID === id);
        if (found) {
          out.set(c.id, vault.unpack(found.DADOS, context(cid, id)));
          continue;
        }
      }
      ids.set(id, c.id);
    }
    if (!ids.size) return out;
    const keys = [...ids.keys()];
    try {
      if (simulated(company)) {
        for (const id of keys) {
          const row = one('SELECT dados FROM demo_acesys_versoes WHERE id=? AND empresa_id=?', id, cid);
          if (row) out.set(ids.get(id), vault.unpack(vault.unpack(row.dados, 'demo_acesys_versoes').DADOS, context(cid, id)));
        }
      } else {
        await connect(company, false, async (q) => {
          const rows = await q(`SELECT ID, DADOS FROM PORTAL_VERSOES WHERE EMPRESA_ID = ? AND ID IN (${keys.map(() => '?').join(', ')})`, [cid, ...keys]);
          for (const row of rows) {
            const id = str(row.ID);
            out.set(ids.get(id), vault.unpack(await blobText(row.DADOS), context(cid, id)));
          }
        });
      }
    } catch {
      fail(503, 'ARMAZENAMENTO_INDISPONIVEL', 'Não foi possível ler o histórico armazenado no Acesys. Tente novamente.');
    }
    return out;
  }

  return {
    configured, check, saveQuote, record, track, refund, readConsumption, readConsultationRecords, flush, readResults, readConsultationRecord, readMonth,
    pendingForMonth, retry, status, resultId,
    localMonthRows, snapshot,
    setDemoFailure(cid, enabled) {
      if (!demo) throw new Error('Somente demonstração.');
      if (enabled) demoFailures.add(cid); else demoFailures.delete(cid);
    },
    async idle() {
      while (tasks.size) await Promise.all([...tasks]);
    },
    async close() {
      await this.idle();
      closed = true;
    },
  };
}

export function initStorageTracking(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS resultados_acesys (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id),
      fila_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS consultas_armazenamento (
      consulta_id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL REFERENCES empresas(id)
    );
  `);
}
