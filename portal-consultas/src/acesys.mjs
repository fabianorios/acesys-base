import Firebird from 'node-firebird';
import { fail, documentType, normalizeDocument, formatDocument, displayDocument, isObject } from './util.mjs';

const required = ['numero', 'documento', 'nome'];
const fields = [
  'numero', 'documento', 'nome', 'filial', 'uf', 'inscricao_estadual',
  'data_nascimento', 'referencias_comerciais', 'referencias_bancarias',
  'ultima_consulta_serasa', 'ultima_consulta_sintegra',
];

function ident(value) {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_$]{0,62}$/.test(value)) {
    throw new Error(`Identificador Firebird inválido: ${String(value)}`);
  }
  return value.toUpperCase();
}

function text(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (Buffer.isBuffer(value)) return value.toString('utf8').trim() || null;
  const s = String(value).trim();
  return s || null;
}

function upper(row) {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toUpperCase(), v]));
}

export function encodeId(r) {
  return Buffer.from(JSON.stringify([r.fonte, r.numero, r.filial ?? null])).toString('base64url');
}

function decodeId(id) {
  try {
    if (typeof id !== 'string' || id.length > 1000) throw new Error();
    const a = JSON.parse(Buffer.from(id, 'base64url').toString('utf8'));
    if (!Array.isArray(a) || a.length !== 3 || typeof a[0] !== 'string' || typeof a[1] !== 'string' ||
        !(a[2] === null || typeof a[2] === 'string')) throw new Error();
    return { fonte: a[0], numero: a[1], filial: a[2] };
  } catch {
    fail(404, 'NAO_ENCONTRADO', 'Cadastro não encontrado nesta empresa.');
  }
}

export function parseSearch(body) {
  const { tipo, valor, cadastro } = body;
  if (!['documento', 'numero_cadastro'].includes(tipo) || typeof valor !== 'string' || !valor.trim() || valor.length > 64) {
    fail(400, 'ENTRADA_INVALIDA', 'Informe o tipo de busca e o valor a pesquisar.');
  }
  if (cadastro !== undefined && cadastro !== null && cadastro !== '' && !['cliente', 'fornecedor'].includes(cadastro)) {
    fail(400, 'ENTRADA_INVALIDA', 'Tipo de cadastro inválido.');
  }
  if (tipo === 'documento') {
    const d = normalizeDocument(valor);
    if (!documentType(d)) fail(400, 'ENTRADA_INVALIDA', 'CNPJ ou CPF inválido. Confira o documento informado.');
    return { tipo, valor: d, cadastro: cadastro || null };
  }
  const n = valor.trim();
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(n)) fail(400, 'ENTRADA_INVALIDA', 'Número de cadastro inválido.');
  return { tipo, valor: n, cadastro: cadastro || null };
}

export function publicRecord(r, user) {
  const out = {
    cadastro_id: encodeId(r),
    cadastro: r.cadastro,
    numero: r.numero,
    filial: r.filial ?? null,
    nome: r.nome,
    documento: displayDocument(r.documento),
    tipo_documento: documentType(r.documento),
    uf: r.uf ?? null,
    inscricao_estadual: r.inscricao_estadual ?? null,
    referencias_comerciais: r.referencias_comerciais ?? [],
    ultima_consulta_registrada_acesys: {
      serasa: r.ultima_consulta_serasa ?? null,
      sintegra: r.ultima_consulta_sintegra ?? null,
    },
  };
  if (['completo','administrador'].includes(user.perfil)) out.referencias_bancarias = r.referencias_bancarias ?? [];
  return out;
}

function validateFilters(filters = {}) {
  if (!isObject(filters)) throw new Error('Filtros Firebird inválidos.');
  for (const [k, v] of Object.entries(filters)) {
    ident(k);
    if (!['string', 'number'].includes(typeof v)) throw new Error('Valor de filtro Firebird inválido.');
  }
}

export function validateFirebird(source) {
  const c = source.conexao;
  const m = source.mapeamento;
  if (!isObject(c) || !isObject(m)) throw new Error('Configure a conexão e o mapeamento Firebird.');
  if (typeof c.host !== 'string' || !c.host || typeof c.database !== 'string' || !c.database) {
    throw new Error('Informe host e database do Firebird.');
  }
  if (c.port !== undefined && (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535)) {
    throw new Error('Porta Firebird inválida.');
  }
  for (const k of ['usuario_env', 'senha_env']) {
    if (typeof c[k] !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(c[k])) throw new Error(`Configure ${k} do Firebird.`);
  }
  if (!isObject(m.identidade) || !['string', 'number'].includes(typeof m.identidade.valor)) {
    throw new Error('O mapeamento Firebird exige a identificação esperada da instalação.');
  }
  ident(m.identidade.tabela);
  ident(m.identidade.coluna);
  if (!Array.isArray(m.fontes) || !m.fontes.length) throw new Error('O mapeamento precisa de ao menos uma fonte.');
  const ids = new Set();
  for (const f of m.fontes) {
    if (!isObject(f) || typeof f.id !== 'string' || !f.id || ids.has(f.id)) throw new Error('Fonte Firebird inválida ou duplicada.');
    ids.add(f.id);
    if (!['cliente', 'fornecedor'].includes(f.cadastro)) throw new Error('Cadastro da fonte deve ser cliente ou fornecedor.');
    ident(f.tabela);
    if (!isObject(f.campos)) throw new Error('Campos do mapeamento ausentes.');
    for (const k of required) if (!f.campos[k]) throw new Error(`Campo obrigatório ausente: ${k}`);
    for (const [k, v] of Object.entries(f.campos)) {
      if (!fields.includes(k)) throw new Error(`Campo desconhecido no mapeamento: ${k}`);
      ident(v);
    }
    if (f.documento_busca) ident(f.documento_busca);
    if (f.formato_documento && !['normalizado', 'formatado', 'ambos'].includes(f.formato_documento)) {
      throw new Error('formato_documento deve ser normalizado, formatado ou ambos.');
    }
    if (f.numero_tipo && !['texto', 'inteiro'].includes(f.numero_tipo)) throw new Error('numero_tipo inválido.');
    validateFilters(f.filtros);
    for (const key of ['referencias_comerciais', 'referencias_bancarias']) {
      const rel = f[key];
      if (!rel) continue;
      ident(rel.tabela);
      if (!isObject(rel.vinculos) || !Object.keys(rel.vinculos).length || !isObject(rel.campos) || !Object.keys(rel.campos).length) {
        throw new Error(`Mapeamento inválido para ${key}.`);
      }
      for (const [col, field] of Object.entries(rel.vinculos)) {
        ident(col);
        if (!f.campos[field]) throw new Error(`Vínculo de referência inválido: ${field}`);
      }
      Object.values(rel.campos).forEach(ident);
      validateFilters(rel.filtros);
    }
  }
}

function numberParam(f, value) {
  if (f.numero_tipo !== 'inteiro') return value;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return null;
  return Number(value);
}

function where(conditions, params) {
  return { sql: conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '', params };
}

function addFilters(filters, conditions, params) {
  for (const [col, value] of Object.entries(filters ?? {})) {
    conditions.push(`${ident(col)} = ?`);
    params.push(value);
  }
}

export function createAcesys({ env = process.env, driver = Firebird, timeoutMs = 5000 } = {}) {
  const active = new Map();

  async function withFirebird(company, work) {
    const count = active.get(company.id) ?? 0;
    if (count >= 2) fail(429, 'LIMITE_EXCEDIDO', 'Há outras leituras do Acesys em andamento. Tente novamente.');
    active.set(company.id, count + 1);

    const source = company.fonte;
    const c = source.conexao;
    let db;
    let tx;
    let closed = false;
    let timer;

    const cleanup = async () => {
      if (closed) return;
      closed = true;
      const currentDb = db;
      const currentTx = tx;
      if (currentTx) {
        try { await currentTx.rollbackAsync(); } catch { /* connection may be closed */ }
      }
      if (currentDb) {
        try { await currentDb.detachAsync(); } catch { /* connection may be closed */ }
      }
    };

    const operation = (async () => {
      const user = env[c.usuario_env];
      const password = env[c.senha_env];
      if (!user || !password) throw new Error('Credenciais Firebird ausentes.');
      if (user.trim().toUpperCase() === 'SYSDBA') throw new Error('Use um usuário Firebird somente leitura.');
      const connected = await driver.attachAsync({
        host: c.host, port: c.port ?? 3050, database: c.database, user, password,
        encoding: c.encoding ?? 'UTF8', lowercase_keys: false,
        dateStrings: true, connectTimeout: timeoutMs, socketTimeout: timeoutMs,
      });
      if (closed) {
        try { await connected.detachAsync(true); } catch {}
        throw new Error('Tempo esgotado.');
      }
      db = connected;
      const transaction = await db.transactionAsync({ readOnly: true, wait: false });
      if (closed) {
        try { await transaction.rollbackAsync(); } catch {}
        try { await db.detachAsync(true); } catch {}
        throw new Error('Tempo esgotado.');
      }
      tx = transaction;
      const query = async (sql, params = []) => {
        if (closed) throw new Error('Tempo esgotado.');
        if (!/^SELECT\s/i.test(sql)) throw new Error('Somente leitura permitida.');
        const rows = await tx.queryAsync(sql, params);
        return (rows ?? []).map(upper);
      };

      const identity = source.mapeamento.identidade;
      const rows = await query(
        `SELECT FIRST 2 ${ident(identity.coluna)} AS PORTAL_ID FROM ${ident(identity.tabela)}`,
      );
      if (rows.length !== 1 || text(rows[0].PORTAL_ID) !== String(identity.valor)) {
        throw new Error('Identidade da instalação Firebird divergente.');
      }
      return work(query);
    })();

    try {
      const result = await Promise.race([
        operation,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Tempo esgotado.')), timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      // Bound cleanup as well, so a broken connection cannot hold the request.
      await Promise.race([cleanup(), new Promise((r) => setTimeout(r, 500).unref())]);
      return result;
    } catch (err) {
      clearTimeout(timer);
      closed = true;
      if (db) {
        try { Promise.resolve(db.detachAsync(true)).catch(() => {}); } catch {}
      }
      if (err?.status) throw err;
      fail(503, 'ACESYS_INDISPONIVEL', 'Não foi possível acessar o Acesys da sua empresa. Nenhuma cobrança foi feita.');
    } finally {
      clearTimeout(timer);
      const remaining = (active.get(company.id) ?? 1) - 1;
      if (remaining) active.set(company.id, remaining);
      else active.delete(company.id);
    }
  }

  async function readFirebird(company, criteria, user) {
    return withFirebird(company, async (query) => {
      const results = [];
      for (const f of company.fonte.mapeamento.fontes) {
        if (criteria.cadastro && f.cadastro !== criteria.cadastro) continue;
        if (criteria.fonte && f.id !== criteria.fonte) continue;

        const conditions = [];
        const params = [];
        addFilters(f.filtros, conditions, params);

        if (criteria.tipo === 'documento') {
          const col = ident(f.documento_busca ?? f.campos.documento);
          const format = f.formato_documento ?? 'normalizado';
          const values = format === 'formatado' ? [formatDocument(criteria.valor)]
            : format === 'ambos' ? [criteria.valor, formatDocument(criteria.valor)]
            : [criteria.valor];
          conditions.push(values.length === 1 ? `${col} = ?` : `${col} IN (?, ?)`);
          params.push(...values);
        } else {
          const n = numberParam(f, criteria.valor);
          if (n === null) continue;
          conditions.push(`${ident(f.campos.numero)} = ?`);
          params.push(n);
        }
        if (criteria.byId && f.campos.filial && criteria.filial !== null) {
          conditions.push(`${ident(f.campos.filial)} = ?`);
          params.push(criteria.filial);
        }

        const selected = Object.entries(f.campos)
          .filter(([key]) => key !== 'referencias_bancarias' || ['completo','administrador'].includes(user.perfil))
          .map(([key, col]) => `${ident(col)} AS P_${key.toUpperCase()}`);
        const w = where(conditions, params);
        const rows = await query(
          `SELECT FIRST 21 ${selected.join(', ')} FROM ${ident(f.tabela)}${w.sql} ORDER BY ${ident(f.campos.numero)}`,
          w.params,
        );

        for (const row of rows) {
          const r = { fonte: f.id, cadastro: f.cadastro };
          for (const key of Object.keys(f.campos)) r[key] = text(row[`P_${key.toUpperCase()}`]);
          if (criteria.byId && (r.numero !== criteria.valor || (r.filial ?? null) !== criteria.filial)) continue;
          if (r.numero === null) throw new Error('Cadastro sem número.');
          r.documento = normalizeDocument(r.documento);
          for (const [key, label] of [
            ['referencias_comerciais', 'Referência'],
            ['referencias_bancarias', 'Referência'],
          ]) {
            if (key === 'referencias_bancarias' && !['completo','administrador'].includes(user.perfil)) {
              delete r[key];
              continue;
            }
            r[key] = r[key] ? [{ [label]: r[key] }] : [];
            const rel = f[key];
            if (rel && results.length < 20) {
              const rc = [];
              const rp = [];
              addFilters(rel.filtros, rc, rp);
              for (const [col, field] of Object.entries(rel.vinculos)) {
                rc.push(`${ident(col)} = ?`);
                rp.push(row[`P_${field.toUpperCase()}`]);
              }
              const entries = Object.entries(rel.campos);
              const cols = entries.map(([, col], i) => `${ident(col)} AS R_${i}`);
              const refs = await query(
                `SELECT FIRST 10 ${cols.join(', ')} FROM ${ident(rel.tabela)}${where(rc, rp).sql}`,
                rp,
              );
              r[key].push(...refs.map((ref) => Object.fromEntries(entries.map(([name], i) => [name, text(ref[`R_${i}`])]))));
            }
          }
          results.push(r);
          if (results.length > 20) return results;
        }
      }
      return results;
    });
  }

  async function read(company, criteria, user) {
    if (company.fonte.tipo === 'firebird') return readFirebird(company, criteria, user);
    if (company.fonte.tipo === 'demo') {
      return company.fonte.registros.filter((r) =>
        (!criteria.cadastro || r.cadastro === criteria.cadastro) &&
        (!criteria.fonte || r.fonte === criteria.fonte) &&
        (criteria.tipo === 'documento' ? normalizeDocument(r.documento) === criteria.valor : r.numero === criteria.valor) &&
        (!criteria.byId || (r.filial ?? null) === criteria.filial),
      ).map((r) => structuredClone(r));
    }
    fail(503, 'ACESYS_INDISPONIVEL', 'Fonte de dados do Acesys não configurada.');
  }

  return {
    async search(company, body, user) {
      const results = await read(company, parseSearch(body), user);
      return { resultados: results.slice(0, 20), limite_atingido: results.length > 20 };
    },
    async get(company, id, user) {
      const key = decodeId(id);
      const results = await read(company, {
        tipo: 'numero_cadastro', valor: key.numero, fonte: key.fonte,
        filial: key.filial, byId: true,
      }, user);
      if (results.length !== 1) fail(404, 'NAO_ENCONTRADO', 'Cadastro não encontrado de forma única nesta empresa.');
      return results[0];
    },
  };
}
