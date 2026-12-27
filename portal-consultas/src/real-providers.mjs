import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PRODUCTS, newProducts } from './providers.mjs';
import { documentType, isObject, normalizeDocument } from './util.mjs';

export class ProviderError extends Error {
  constructor(kind, code) {
    super(code);
    this.name = 'ProviderError';
    this.kind = kind; // antes_processamento, falhou, incerto, indisponivel
    this.code = code;
  }
}

const before = (code) => { throw new ProviderError('antes_processamento', code); };
const invalid = () => { throw new ProviderError('incerto', 'RESPOSTA_INVALIDA'); };

export const UFS = ['AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'];

function dateValue(v) {
  if (typeof v !== 'string' || !v) return null;
  let d = v;
  const br = v.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (br) d = `${br[3]}-${br[2]}-${br[1]}`;
  else d = v.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d.startsWith('0001-')) return null;
  const t = Date.parse(`${d}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d ? d : null;
}

function cents(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) invalid();
    return Math.round(v * 100);
  }
  if (typeof v !== 'string') invalid();
  let s = v.replace(/R\$|\s/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(s)) invalid();
  return Math.round(Number(s) * 100);
}

function count(v) {
  if (typeof v === 'string' && /^\d+$/.test(v)) v = Number(v);
  if (!Number.isSafeInteger(v) || v < 0) invalid();
  return v;
}

function text(v) {
  if (typeof v !== 'string' || !v.trim()) invalid();
  return v.trim();
}

function sameDocument(value, expected) {
  if (value != null && normalizeDocument(value) !== expected) invalid();
}

function getPath(obj, path) {
  if (typeof path !== 'string' || !path) return undefined;
  let current = obj;
  for (const key of path.split('.')) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) return undefined;
    if (current === null || current === undefined || !Object.hasOwn(Object(current), key)) return undefined;
    current = current[key];
  }
  return current;
}

const definitions = {
  minhareceita: {
    nome: 'Minha Receita', produtos: ['receita_cnpj_base'], secrets: [], alfanumerico: true,
    custos: { receita_cnpj_base: 0 },
  },
  opencnpj: {
    nome: 'OpenCNPJ', produtos: ['receita_cnpj_base'], secrets: [], alfanumerico: true,
    custos: { receita_cnpj_base: 0 },
  },
  bigdatacorp: {
    nome: 'BigDataCorp', produtos: ['receita_cnpj', 'receita_cpf', 'sintegra', 'quod', 'boa_vista'],
    secrets: ['PORTAL_BIGDATACORP_ACCESS_TOKEN', 'PORTAL_BIGDATACORP_TOKEN_ID'],
    custos: { receita_cnpj: 4, receita_cpf: 6, sintegra: 10, quod: 241, boa_vista: 1302 },
  },
  getbyte: {
    nome: 'getByte', produtos: ['serasa', 'quod', 'boa_vista', 'protestos'],
    secrets: ['PORTAL_GETBYTE_API_KEY'],
    custos: { serasa: 790, quod: 290, protestos: 390 },
  },
  directdata: {
    nome: 'Direct Data', produtos: ['protestos'], secrets: ['PORTAL_DIRECTDATA_TOKEN'],
    custos: { protestos: 350 },
  },
  apibrasil: {
    nome: 'APIBrasil', produtos: ['spc'], secrets: ['PORTAL_APIBRASIL_TOKEN'],
    custos: { spc: 1380 },
  },
};

const defaultOrder = {
  receita_cnpj_base: ['minhareceita', 'opencnpj'],
  receita_cnpj: ['bigdatacorp'],
  receita_cpf: ['bigdatacorp'],
  sintegra: ['bigdatacorp'],
  serasa: ['getbyte'],
  protestos: ['directdata', 'getbyte'],
  spc: ['apibrasil'],
  boa_vista: ['getbyte', 'bigdatacorp'],
  quod: ['getbyte', 'bigdatacorp'],
};

function renderTemplate(value, vars) {
  if (typeof value === 'string') {
    const exact = value.match(/^\$\{([a-z_]+)\}$/);
    if (exact && Object.hasOwn(vars, exact[1])) return vars[exact[1]];
    return value.replace(/\$\{([a-z_]+)\}/g, (_, k) => {
      if (!Object.hasOwn(vars, k)) throw new Error('Variável desconhecida no mapeamento do fornecedor.');
      return String(vars[k] ?? '');
    });
  }
  if (Array.isArray(value)) return value.map((v) => renderTemplate(v, vars));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderTemplate(v, vars)]));
  return value;
}

function validateCustom(custom, catalog = PRODUCTS) {
  if (!isObject(custom)) throw new Error('Mapeamento de fornecedores inválido.');
  for (const [id, p] of Object.entries(custom)) {
    if (!/^[a-z][a-z0-9_]*$/.test(id) || Object.hasOwn(definitions, id) || !isObject(p)) {
      throw new Error(`Fornecedor configurável inválido: ${id}.`);
    }
    if (typeof p.nome !== 'string' || !isObject(p.consultas)) throw new Error(`Configure nome e consultas de ${id}.`);
    for (const [product, q] of Object.entries(p.consultas)) {
      if (!Object.hasOwn(catalog, product) || !isObject(q)) throw new Error(`Produto inválido em ${id}.`);
      const variants = q.cpf || q.cnpj ? [q.cpf, q.cnpj].filter(Boolean) : [q];
      for (const v of variants) {
        let url;
        try { url = new URL(String(v.url).replace(/\$\{[a-z_]+\}/g, 'x')); } catch {}
        if (!url || url.protocol !== 'https:' || url.username || url.password) {
          throw new Error(`A URL de ${id}/${product} deve usar HTTPS.`);
        }
        if (!['GET', 'POST'].includes(v.metodo ?? 'GET')) throw new Error(`Método inválido em ${id}.`);
        if (!isObject(v.resposta) || !isObject(v.resposta.campos) || !Object.keys(v.resposta.campos).length ||
            !isObject(v.resposta.sucesso) || typeof v.resposta.sucesso.caminho !== 'string' ||
            !Array.isArray(v.resposta.sucesso.valores)) {
          throw new Error(`Configure resposta.sucesso e resposta.campos em ${id}/${product}.`);
        }
        for (const h of Object.values(v.cabecalhos_env ?? {})) {
          if (typeof h !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(h)) throw new Error(`Credencial inválida em ${id}.`);
        }
        if (!['consulta_atual', 'base_periodica'].includes(v.atualidade)) {
          throw new Error(`Informe atualidade em ${id}/${product}.`);
        }
        if (['receita_cnpj', 'receita_cpf', 'sintegra'].includes(product) && v.atualidade !== 'consulta_atual') {
          throw new Error(`${id}/${product} deve fornecer consulta atual.`);
        }
      }
    }
  }
}

export function providerMode(env = {}, demo = false) {
  if (demo) return 'simulado';
  const production = env.PORTAL_ENV === 'production' || env.NODE_ENV === 'production';
  const mode = env.PORTAL_PROVIDER_MODE;
  if (mode && !['real', 'simulado'].includes(mode)) throw new Error('PORTAL_PROVIDER_MODE deve ser real ou simulado.');
  if (production) {
    if (mode === 'simulado') throw new Error('Fornecedores simulados não são permitidos em produção.');
    return 'real';
  }
  if (mode) return mode;
  if (env.PORTAL_PROVIDERS !== undefined || env.PORTAL_PROVIDERS_CONFIG) return 'real';
  // Compatibility with the existing non-production pilot.
  return 'simulado';
}

export function createRealProviders({ env = {}, secret = (name) => env[name], recordAttempt = () => {}, finishAttempt = () => {}, fetch: fetchImpl = globalThis.fetch, now = () => new Date().toISOString() } = {}) {
  const custom = env.PORTAL_PROVIDERS_CONFIG
    ? JSON.parse(readFileSync(env.PORTAL_PROVIDERS_CONFIG, 'utf8'))
    : {};
  const customProviders = custom.fornecedores ?? {};
  const extra = newProducts(custom);
  const catalog = { ...PRODUCTS, ...extra };
  validateCustom(customProviders, catalog);
  const defs = { ...definitions };
  for (const [id, d] of Object.entries(definitions)) {
    const aliases = Object.keys(extra).filter((p) => extra[p].base && d.produtos.includes(extra[p].base));
    if (aliases.length) {
      defs[id] = {
        ...d,
        produtos: [...d.produtos, ...aliases],
        custos: { ...d.custos, ...Object.fromEntries(aliases.map((p) => [p, d.custos[extra[p].base]])) },
      };
    }
  }
  const integrationProduct = (id, product) => {
    const base = Object.hasOwn(extra, product) ? extra[product].base : null;
    if (!base) return product;
    const d = Object.hasOwn(defs, id) ? defs[id] : null;
    if (d?.custom) {
      if (Object.hasOwn(d.custom.consultas, product)) return product;
      if (Object.hasOwn(d.custom.consultas, base)) return base;
      return product;
    }
    return base;
  };
  for (const [id, p] of Object.entries(customProviders)) {
    const aliases = Object.keys(extra).filter((product) => extra[product].base &&
      !Object.hasOwn(p.consultas, product) && Object.hasOwn(p.consultas, extra[product].base));
    defs[id] = {
      nome: p.nome, produtos: [...Object.keys(p.consultas), ...aliases], secrets: [],
      custos: aliases.length ? {
        ...Object.fromEntries(aliases.filter((product) => p.custos_centavos?.[extra[product].base] !== undefined)
          .map((product) => [product, p.custos_centavos[extra[product].base]])),
        ...(p.custos_centavos ?? {}),
      } : p.custos_centavos ?? {},
      custom: p,
      alfanumerico: p.aceita_cnpj_alfanumerico === true,
    };
  }
  const enabled = new Set(String(env.PORTAL_PROVIDERS ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  for (const id of enabled) if (!Object.hasOwn(defs, id)) throw new Error(`Fornecedor desconhecido em PORTAL_PROVIDERS: ${id}.`);

  const costs = env.PORTAL_PROVIDER_COSTS ? JSON.parse(env.PORTAL_PROVIDER_COSTS) : {};
  if (!isObject(costs)) throw new Error('PORTAL_PROVIDER_COSTS deve ser um objeto JSON.');
  for (const [id, values] of Object.entries(costs)) {
    if (!Object.hasOwn(defs, id) || !isObject(values)) throw new Error('PORTAL_PROVIDER_COSTS contém fornecedor inválido.');
    for (const [p, value] of Object.entries(values)) {
      if (!Object.hasOwn(catalog, p) || typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new Error('Custo de fornecedor inválido.');
      }
    }
  }

  const routing = custom.ordem ?? {};
  if (!isObject(routing)) throw new Error('ordem de fornecedores inválida.');
  function validateOrder(order) {
    if (!isObject(order)) throw new Error('ordem de fornecedores inválida.');
    for (const [product, list] of Object.entries(order)) {
      if (!Object.hasOwn(catalog, product) || !Array.isArray(list) ||
          list.some((id) => !Object.hasOwn(defs, id) || !defs[id].produtos.includes(product))) {
        throw new Error(`Ordem inválida para ${product}.`);
      }
    }
  }
  validateOrder(routing);
  for (const group of ['empresas', 'ufs']) {
    if (custom[group] !== undefined) {
      if (!isObject(custom[group])) throw new Error(`${group} inválido no mapeamento.`);
      Object.values(custom[group]).forEach(validateOrder);
    }
  }

  const states = new Map();
  function state(id) {
    if (!states.has(id)) states.set(id, { failures: 0, until: 0, active: 0 });
    return states.get(id);
  }

  function cost(id, product) {
    const base = integrationProduct(id, product);
    const value = costs[id]?.[product] ?? (base !== product ? costs[id]?.[base] : undefined) ?? defs[id].custos?.[product];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  }

  function customRequest(id, product, r) {
    const q = defs[id].custom.consultas[product];
    const type = documentType(r.documento);
    return q.cpf || q.cnpj ? q[type] : q;
  }

  function supports(id, product, r) {
    return supportsIntegration(id, integrationProduct(id, product), r);
  }
  function supportsIntegration(id, product, r) {
    const d = defs[id];
    if (!d || !d.produtos.includes(product)) return false;
    const type = documentType(r.documento);
    if (!type) return false;
    if (type === 'cnpj' && /[A-Z]/.test(r.documento) && !d.alfanumerico) return false;
    if (id === 'getbyte' && product === 'boa_vista' && type !== 'cpf') return false;
    if (product === 'sintegra' && !UFS.includes(r.uf)) return false;
    if (product === 'receita_cpf' && !dateValue(r.data_nascimento)) return false;
    if (d.custom) {
      const q = customRequest(id, product, r);
      if (!q) return false;
      if (q.ufs && !q.ufs.includes(r.uf)) return false;
    }
    return true;
  }

  function credentials(id, product, r) {
    return credentialsIntegration(id, integrationProduct(id, product), r);
  }
  function credentialsIntegration(id, product, r) {
    const d = defs[id];
    const names = [...d.secrets];
    if (d.custom) names.push(...Object.values(customRequest(id, product, r)?.cabecalhos_env ?? {}));
    const result = {};
    for (const name of names) {
      const value = secret(name);
      if (!value) return null;
      result[name] = value;
    }
    return result;
  }

  function order(product, r, companyId) {
    return custom.empresas?.[companyId]?.[product] ??
      custom.ufs?.[r.uf]?.[product] ??
      routing[product] ?? defaultOrder[product] ?? [];
  }

  function selected(product, r, companyId, commercial) {
    if (!commercial) return order(product, r, companyId);
    return [commercial.fornecedor, commercial.fornecedor_alternativo].filter(Boolean);
  }
  function selectedCost(id, product, commercial) {
    if (commercial && id === commercial.fornecedor) return commercial.custo_centavos;
    if (commercial && id === commercial.fornecedor_alternativo && Object.hasOwn(commercial, 'custo_alternativo_centavos')) {
      return commercial.custo_alternativo_centavos ?? null;
    }
    return cost(id, product);
  }
  function available(product, r, companyId, commercial = null) {
    return selected(product, r, companyId, commercial).some((id) =>
      enabled.has(id) && supports(id, product, r) && credentials(id, product, r) && selectedCost(id, product, commercial) !== null);
  }

  function build(id, product, r, creds) {
    return buildIntegration(id, integrationProduct(id, product), r, creds);
  }
  function buildIntegration(id, product, r, creds) {
    const doc = r.documento;
    const type = documentType(doc);
    const json = (url, body, headers = {}) => ({
      url, method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    if (id === 'minhareceita') return { url: `https://minhareceita.org/${encodeURIComponent(doc)}`, method: 'GET', headers: { Accept: 'application/json' } };
    if (id === 'opencnpj') return { url: `https://api.opencnpj.org/${encodeURIComponent(doc)}`, method: 'GET', headers: { Accept: 'application/json' } };
    if (id === 'bigdatacorp') {
      let dataset;
      let q = `doc{${doc}}`;
      let endpoint = 'ondemand';
      if (product === 'receita_cnpj') dataset = 'ondemand_rf_status_company';
      if (product === 'receita_cpf') {
        dataset = 'ondemand_rf_status_person';
        const [y, m, d] = dateValue(r.data_nascimento).split('-');
        q += `,birthdate{${d}/${m}/${y}},dateformat{dd/MM/yyyy}`;
      }
      if (product === 'sintegra') {
        dataset = type === 'cpf' ? 'ondemand_sintegra_person' : 'ondemand_sintegra_company';
        q += `,uf{${r.uf}}`;
      }
      if (product === 'quod') {
        endpoint = 'marketplace';
        dataset = type === 'cpf' ? 'partner_quod_credit_risk_details_person' : 'partner_quod_credit_risk_details_company';
      }
      if (product === 'boa_vista') {
        endpoint = 'marketplace';
        dataset = type === 'cpf' ? 'partner_boavista_credit_score_person' : 'partner_boavista_credit_score_company';
      }
      return json(`https://plataforma.bigdatacorp.com.br/${endpoint}`, { Datasets: dataset, q, Limit: 1 }, {
        AccessToken: creds.PORTAL_BIGDATACORP_ACCESS_TOKEN,
        TokenId: creds.PORTAL_BIGDATACORP_TOKEN_ID,
      });
    }
    if (id === 'getbyte') {
      const paths = {
        serasa: 'credito/serasa', quod: 'credito/quod',
        boa_vista: 'credito/boa-vista', protestos: 'protestos',
      };
      return json(`https://gateway.getbyte.co/api/v1/${paths[product]}`,
        product === 'boa_vista' ? { cpf: doc } : { document: doc },
        { Authorization: `Bearer ${creds.PORTAL_GETBYTE_API_KEY}` });
    }
    if (id === 'directdata') {
      const url = new URL('https://apiv3.directd.com.br/api/ProtestosOnline');
      url.searchParams.set(type === 'cpf' ? 'CPF' : 'CNPJ', doc);
      url.searchParams.set('TOKEN', creds.PORTAL_DIRECTDATA_TOKEN);
      return { url: url.toString(), method: 'GET', headers: { Accept: 'application/json' } };
    }
    if (id === 'apibrasil') {
      return json(`https://gateway.apibrasil.io/api/v2/consulta/${type}/credits`,
        { tipo: type === 'cpf' ? 'spc-terceiros-pf' : 'spc-terceiros-pj', [type]: doc },
        { Authorization: `Bearer ${creds.PORTAL_APIBRASIL_TOKEN}` });
    }
    const q = customRequest(id, product, r);
    const vars = {
      documento: doc, tipo_documento: type, uf: r.uf ?? '',
      data_nascimento: r.data_nascimento ?? '', inscricao_estadual: r.inscricao_estadual ?? '',
    };
    let url = q.url;
    for (const [k, v] of Object.entries(vars)) url = url.replaceAll(`\${${k}}`, encodeURIComponent(v));
    const parsed = new URL(url);
    for (const [k, v] of Object.entries(renderTemplate(q.parametros ?? {}, vars))) parsed.searchParams.set(k, String(v));
    const headers = { Accept: 'application/json' };
    for (const [h, name] of Object.entries(q.cabecalhos_env ?? {})) {
      headers[h] = `${q.prefixos_cabecalhos?.[h] ?? ''}${creds[name]}`;
    }
    if ((q.metodo ?? 'GET') === 'POST') return json(parsed.toString(), renderTemplate(q.corpo ?? {}, vars), headers);
    return { url: parsed.toString(), method: 'GET', headers };
  }

  function parse(id, product, r, body) {
    return parseIntegration(id, integrationProduct(id, product), r, body);
  }
  function parseIntegration(id, product, r, body) {
    if (!isObject(body)) invalid();
    const type = documentType(r.documento);
    const result = (dados, extra = {}) => ({
      status: 'sucesso', fonte: 'Receita Federal',
      atualidade: product === 'receita_cnpj_base' ? 'base_periodica' : 'consulta_atual',
      atualizado_na_fonte_em: null, dados, ...extra,
    });

    if (id === 'minhareceita' || id === 'opencnpj') {
      sameDocument(body.cnpj, r.documento);
      if (!body.cnpj) invalid();
      return result({
        situacao: text(id === 'minhareceita' ? body.descricao_situacao_cadastral : body.situacao_cadastral).toUpperCase(),
        nome: text(body.razao_social),
        data_situacao: dateValue(body.data_situacao_cadastral),
        uf: typeof body.uf === 'string' ? body.uf : null,
      });
    }

    if (id === 'bigdatacorp') {
      if (!isObject(body.Status)) invalid();
      const statuses = Object.values(body.Status).flat();
      if (!statuses.length || statuses.some((s) => !isObject(s) || s.Code !== 0)) {
        throw new ProviderError('incerto', 'ERRO_FORNECEDOR');
      }
      const row = Array.isArray(body.Result) ? body.Result[0] : null;
      if (!isObject(row)) throw new ProviderError('falhou', 'SEM_RESULTADO');
      if (product === 'receita_cnpj' || product === 'receita_cpf') {
        const c = row.OnlineCertificates?.[0];
        if (!isObject(c)) invalid();
        const a = c.AdditionalOutputData ?? {};
        return result({
          situacao: text(c.BaseStatus),
          nome: a.OfficialName || a.Name || null,
          data_situacao: dateValue(a.StatusDate),
        });
      }
      if (product === 'sintegra') {
        const s = row.SintegraData;
        if (!isObject(s) || !Array.isArray(s.Entries)) invalid();
        const uf = String(s.State ?? '').slice(0, 2).toUpperCase();
        if (uf !== r.uf) invalid();
        const entries = s.Entries.map((e) => {
          if (!isObject(e)) invalid();
          return { uf, ie: e.StateRegistration ?? null, situacao: text(e.Status) };
        });
        return result({
          situacao: entries.length ? entries.map((e) => e.situacao).join(', ') : 'Sem inscrição estadual',
          uf, inscricao_estadual: entries.map((e) => e.ie).filter(Boolean).join(', ') || null,
          inscricoes: entries,
        }, { fonte: String(s.State).includes('CCC') ? `CCC-${uf}` : `Sintegra-${uf}` });
      }
      if (product === 'quod') {
        const q = row[type === 'cpf' ? 'QUODCreditRiskPerson' : 'QUODCreditRiskCompany'];
        if (!isObject(q) || typeof q.HasNegativeIndicator !== 'boolean') invalid();
        return result({
          possui_restricao: q.HasNegativeIndicator,
          quantidade_pendencias: count(q.TotalActiveNegativeAppointments),
          valor_total_centavos: cents(q.TotalIndebtednessValue),
        }, { fonte: 'Quod', status: q.HasNegativeIndicator ? 'sucesso' : 'nada_consta' });
      }
      if (product === 'boa_vista') {
        const q = Array.isArray(row.CreditData) ? row.CreditData[0] : null;
        if (!isObject(q) || q.Origin !== 'BoaVista') invalid();
        const n = count(q.TotalCount);
        const score = q.Score?.Score;
        return result({
          possui_restricao: n > 0,
          quantidade_pendencias: n,
          valor_total_centavos: cents(q.TotalDebts),
          ...(score != null && score !== '' && Number.isFinite(Number(score)) ? { score: Number(score) } : {}),
        }, { fonte: 'Boa Vista', status: n > 0 ? 'sucesso' : 'nada_consta' });
      }
    }

    if (id === 'getbyte') {
      if (body.error || body.erro) throw new ProviderError('incerto', 'ERRO_FORNECEDOR');
      const d = body.data;
      if (!isObject(d)) invalid();
      if (product === 'protestos') {
        sameDocument(d.documento, r.documento);
        if (typeof d.consta !== 'boolean' || !Array.isArray(d.estados)) invalid();
        const titulos = [];
        for (const e of d.estados) {
          if (!isObject(e) || !Array.isArray(e.cartorios)) invalid();
          for (const c of e.cartorios) {
            if (!isObject(c) || !Array.isArray(c.titulos)) invalid();
            for (const t of c.titulos) {
              if (!isObject(t)) invalid();
              titulos.push({ data: null, valor_centavos: cents(t.valor), cartorio: c.nome ?? null, uf: e.uf ?? null });
            }
          }
        }
        const n = count(d.total_titulos);
        if (d.consta !== (n > 0)) invalid();
        return result({
          possui_protestos: d.consta, quantidade: n,
          valor_total_centavos: cents(d.valor_total) ?? (n === 0 ? 0 : null),
          data_ultimo_protesto: null, cobertura: 'nao_informada', titulos,
        }, { fonte: 'Protestos', status: n ? 'sucesso' : 'nada_consta' });
      }
      const b = d.bases?.[product];
      if (!isObject(b) || !['consta', 'nada_consta'].includes(b.situacao)) {
        throw new ProviderError('incerto', 'RESULTADO_INCONCLUSIVO');
      }
      const n = count(b.ocorrencias);
      if ((b.situacao === 'consta') !== (n > 0)) invalid();
      const dados = {
        possui_restricao: b.situacao === 'consta',
        quantidade_pendencias: n,
        valor_total_centavos: b.valor_total == null ? 0 : cents(b.valor_total),
      };
      if (Array.isArray(d.scores)) {
        const score = d.scores.find((s) => s?.base === product);
        if (score) {
          if (typeof score.valor !== 'number' || !Number.isFinite(score.valor)) invalid();
          dados.score = score.valor;
        }
      }
      if (Array.isArray(d.ocorrencias)) {
        dados.ocorrencias = d.ocorrencias.filter((o) => isObject(o) && (!o.base || o.base === product))
          .map((o) => ({
            tipo: o.tipo ?? null, credor: o.credor ?? null,
            valor_centavos: cents(o.valor), data: dateValue(o.data),
          }));
      }
      if (product === 'serasa') {
        const p = d.bases.protestos;
        // The documented Serasa response does not establish national coverage when protests exist.
        if (isObject(p) && ['consta', 'nada_consta'].includes(p.situacao)) {
          const pn = count(p.ocorrencias);
          if ((p.situacao === 'consta') === (pn > 0)) {
            dados.protestos = {
              possui_protestos: pn > 0, quantidade: pn,
              valor_total_centavos: p.valor_total == null ? 0 : cents(p.valor_total),
              data_ultimo_protesto: null,
              cobertura: env.PORTAL_GETBYTE_PROTESTOS_NACIONAIS === 'true' && pn === 0 ? 'nacional' : 'nao_informada',
              titulos: [],
            };
          }
        }
      }
      return result(dados, {
        fonte: { serasa: 'Serasa Experian', quod: 'Quod', boa_vista: 'Boa Vista' }[product],
        status: n ? 'sucesso' : 'nada_consta',
      });
    }

    if (id === 'directdata') {
      const d = body.retorno;
      if (!isObject(d)) throw new ProviderError('incerto', 'RESULTADO_INCONCLUSIVO');
      if (body.metaDados?.assincrono === true) throw new ProviderError('incerto', 'RESULTADO_PENDENTE');
      sameDocument(d.documentoConsultado, r.documento);
      if (typeof d.constamProtestos !== 'boolean') invalid();
      const n = count(d.numeroTotalProtestos);
      if (d.constamProtestos !== (n > 0)) invalid();
      const titulos = [];
      const statesList = d.protestos ?? [];
      if (!Array.isArray(statesList)) invalid();
      for (const e of statesList) {
        if (!isObject(e) || !Array.isArray(e.cartorios ?? [])) invalid();
        for (const c of e.cartorios ?? []) {
          if (!isObject(c) || !Array.isArray(c.titulos ?? [])) invalid();
          for (const t of c.titulos ?? []) {
            if (!isObject(t)) invalid();
            titulos.push({
              data: dateValue(t.dataProtesto), valor_centavos: cents(t.valorProtestado),
              uf: e.estado ?? null, cidade: c.cidade ?? null,
            });
          }
        }
      }
      const total = cents(d.valorTotalProtestos);
      if (total === null && n > 0) invalid();
      return result({
        possui_protestos: d.constamProtestos, quantidade: n,
        valor_total_centavos: total ?? 0,
        data_ultimo_protesto: titulos.map((t) => t.data).filter(Boolean).sort().at(-1) ?? null,
        cobertura: 'nacional', titulos,
      }, { fonte: 'IEPTB', status: n ? 'sucesso' : 'nada_consta' });
    }

    if (id === 'apibrasil') {
      if (body.error !== false) throw new ProviderError('incerto', 'ERRO_FORNECEDOR');
      if (body.homolog === true || body.api_limit_for === 'homolog') invalid();
      // The published company example also uses the key spcTerceirosPF.
      const d = body.data?.[type === 'cpf' ? 'spcTerceirosPF' : 'spcTerceirosPJ'] ??
        (type === 'cnpj' ? body.data?.spcTerceirosPF : null);
      if (!isObject(d) || !isObject(d.resumoConsulta?.spc)) invalid();
      const cad = d.dadosCadastrais ?? {};
      sameDocument(cad.cpf ?? cad.cnpj, r.documento);
      const s = d.resumoConsulta.spc;
      const n = count(s.quantidadeTotal);
      return result({
        possui_restricao: n > 0, quantidade_pendencias: n,
        valor_total_centavos: s.valorTotal == null ? (n === 0 ? 0 : null) : cents(s.valorTotal),
      }, { fonte: 'SPC Brasil', status: n ? 'sucesso' : 'nada_consta' });
    }

    const q = customRequest(id, product, r);
    const mapping = q.resposta;
    const status = getPath(body, mapping.sucesso.caminho);
    if (!mapping.sucesso.valores.some((v) => v === status)) {
      const safe = mapping.falhas_antes_processamento ?? [];
      if (Array.isArray(safe) && safe.some((v) => v === status)) before('REJEITADO_FORNECEDOR');
      throw new ProviderError('incerto', 'ERRO_FORNECEDOR');
    }
    if (mapping.documento) {
      const doc = getPath(body, mapping.documento);
      if (doc == null) invalid();
      sameDocument(doc, r.documento);
    }
    const dados = {};
    for (const [field, path] of Object.entries(mapping.campos)) {
      if (['__proto__', 'constructor', 'prototype'].includes(field)) invalid();
      const value = getPath(body, path);
      if (value === undefined) invalid();
      dados[field] = value;
    }
    const required = mapping.obrigatorios ?? Object.keys(mapping.campos);
    for (const field of required) if (dados[field] == null) invalid();
    if (['receita_cnpj_base', 'receita_cnpj', 'receita_cpf', 'sintegra'].includes(product)) text(dados.situacao);
    if (product === 'protestos') {
      count(dados.quantidade);
      if (!Array.isArray(dados.titulos)) invalid();
      dados.titulos = dados.titulos.map((t) => {
        if (!isObject(t)) invalid();
        return { ...t, data: dateValue(t.data) };
      });
      dados.data_ultimo_protesto = dados.titulos.map((t) => t.data).filter(Boolean).sort().at(-1) ?? null;
    }
    // Credit bureaus other than Serasa never supply the Serasa included-protest result.
    if (product !== 'serasa' && product !== 'protestos') delete dados.protestos;
    return result(dados, {
      fonte: q.fonte ?? defs[id].nome,
      atualidade: q.atualidade,
      atualizado_na_fonte_em: mapping.atualizado_em ? dateValue(getPath(body, mapping.atualizado_em)) : null,
    });
  }

  async function call(id, product, r, context) {
    const d = defs[id];
    const creds = credentials(id, product, r);
    if (!creds) before('CREDENCIAIS_AUSENTES');
    const unitCost = selectedCost(id, product, context.comercial);
    if (unitCost === null) before('CUSTO_NAO_CONFIGURADO');
    const st = state(id);
    if (st.until > Date.now()) before('FORNECEDOR_SUSPENSO_TEMPORARIAMENTE');
    if (st.active >= Number(env.PORTAL_PROVIDER_CONCURRENCY ?? 5)) before('LIMITE_CONCORRENCIA');

    const request = build(id, product, r, creds);
    const configuredTimeout = env.PORTAL_PROVIDER_TIMEOUT_MS;
    const timeout = configuredTimeout ? Number(configuredTimeout) : catalog[product]?.credito ? 30000 : 10000;
    const attempt = {
      id: randomUUID(), empresa_id: context.empresa_id, consulta_id: context.consulta_id,
      fornecedor: d.nome, produto: product, status: 'enviado',
      custo: unitCost, protocolo: null, duracao: 0, criado: now(),
    };
    // Persist before sending so a crash leaves a record for reconciliation.
    recordAttempt(attempt);
    const started = Date.now();
    st.active++;
    const controller = new AbortController();
    let timer;
    try {
      const operation = (async () => {
        let response;
        try {
          response = await fetchImpl(request.url, {
            method: request.method, headers: request.headers,
            ...(request.body !== undefined ? { body: request.body } : {}),
            redirect: 'error', signal: controller.signal,
          });
        } catch (err) {
          const code = err?.cause?.code ?? err?.code;
          if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
            before('CONEXAO_NAO_ESTABELECIDA');
          }
          throw new ProviderError('incerto', controller.signal.aborted ? 'TEMPO_ESGOTADO' : 'FALHA_COMUNICACAO');
        }
        if ([401, 402, 403, 429].includes(response.status)) {
          await response.body?.cancel().catch(() => {});
          before(`HTTP_${response.status}`);
        }
        if (response.status === 400 || response.status === 422) {
          await response.body?.cancel().catch(() => {});
          throw new ProviderError('falhou', `HTTP_${response.status}`);
        }
        if (response.status === 404 && ['minhareceita', 'opencnpj'].includes(id)) {
          await response.body?.cancel().catch(() => {});
          throw new ProviderError('falhou', 'DOCUMENTO_NAO_ENCONTRADO');
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new ProviderError('incerto', `HTTP_${response.status}`);
        }
        let body;
        try {
          const chunks = [];
          let size = 0;
          for await (const chunk of response.body) {
            size += chunk.length;
            if (size > 2 * 1024 * 1024) {
              controller.abort();
              throw new Error('Resposta muito grande.');
            }
            chunks.push(chunk);
          }
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          throw new ProviderError('incerto', controller.signal.aborted ? 'TEMPO_ESGOTADO' : 'RESPOSTA_INVALIDA');
        }
        const protocol = body?.QueryId ?? body?.metaDados?.consultaUid ?? body?.protocolo;
        if (typeof protocol === 'string' && protocol.length <= 200) attempt.protocolo = protocol;
        if (id === 'apibrasil' && typeof body?.valor_consulta === 'number' &&
            Number.isFinite(body.valor_consulta) && body.valor_consulta >= 0) {
          attempt.custo = Math.round(body.valor_consulta * 100 * 10000) / 10000;
        }
        return parse(id, product, r, body);
      })();
      const result = await Promise.race([
        operation,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new ProviderError('incerto', 'TEMPO_ESGOTADO'));
          }, timeout);
        }),
      ]);
      st.failures = 0;
      attempt.status = 'sucesso';
      return {
        ...result, simulado: false, fornecedor: d.nome,
        ...(context.comercial ? { fornecedor_id: id } : {}),
        consultado_em: now(), cache: false,
      };
    } catch (err) {
      const error = err instanceof ProviderError ? err : new ProviderError('incerto', 'RESPOSTA_INVALIDA');
      attempt.status = error.kind;
      if (error.kind === 'antes_processamento') attempt.custo = 0;
      if (['minhareceita', 'opencnpj'].includes(id)) attempt.custo = 0;
      st.failures++;
      if (st.failures >= 3) {
        st.until = Date.now() + 60_000;
        st.failures = 0;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      st.active--;
      attempt.duracao = Date.now() - started;
      finishAttempt(attempt);
    }
  }

  return {
    real: true,
    catalog: extra,
    available,
    async consultar(product, r, context = {}) {
      if (!context.empresa_id) throw new Error('Empresa obrigatória para consulta ao fornecedor.');
      const commercial = context.comercial ?? null;
      const list = selected(product, r, context.empresa_id, commercial);
      let calls = 0;
      let lastError = new ProviderError('indisponivel', 'FORNECEDOR_INDISPONIVEL');
      let approvedCost = null;
      for (const id of list) {
        if (calls >= 2) break;
        if (!enabled.has(id) || !supports(id, product, r)) continue;
        if (!credentials(id, product, r)) continue;
        const c = selectedCost(id, product, commercial);
        if (c === null) continue;
        if (approvedCost === null) {
          const configured = custom.limite_custo_centavos?.[product];
          const alternative = commercial?.fornecedor_alternativo &&
            typeof commercial.custo_alternativo_centavos === 'number' ? commercial.custo_alternativo_centavos : null;
          // An alternative cost published by the ERP authorizes fallback at that cost.
          approvedCost = typeof configured === 'number' ? configured : Math.max(c, alternative ?? c);
        }
        if (c > approvedCost) continue;
        const st = state(id);
        if (st.until > Date.now()) continue;
        calls++;
        try {
          return await call(id, product, r, context);
        } catch (err) {
          lastError = err;
          if (!(err instanceof ProviderError) || err.kind !== 'antes_processamento') throw err;
        }
      }
      throw lastError;
    },
    supports(product, id) {
      return typeof id === 'string' && Object.hasOwn(defs, id) && defs[id].produtos.includes(product);
    },
    name(id) {
      return Object.hasOwn(defs, id) ? defs[id].nome : id;
    },
    identify(name) {
      if (Object.hasOwn(defs, name)) return name;
      return Object.keys(defs).find((id) => defs[id].nome === name) ?? name;
    },
    describe() {
      return Object.fromEntries(Object.entries(defs).map(([id, d]) => [id, {
        nome: d.nome, habilitado: enabled.has(id), produtos: d.produtos,
      }]));
    },
  };
}
