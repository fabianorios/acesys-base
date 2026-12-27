import { readFileSync } from 'node:fs';
import { now, isObject } from './util.mjs';

export const PRODUCTS = {
  receita_cnpj_base: { nome: 'CNPJ — base periódica', descricao: 'Dados cadastrais de publicação periódica', tipo: 'cnpj', preco: 0, fornecedor: 'Minha Receita' },
  receita_cnpj: { nome: 'CNPJ — situação atual', descricao: 'Situação cadastral na Receita Federal', tipo: 'cnpj', preco: 50, fornecedor: 'BigDataCorp' },
  receita_cpf: { nome: 'CPF — situação cadastral', descricao: 'Situação cadastral na Receita Federal', tipo: 'cpf', preco: 50, fornecedor: 'BigDataCorp' },
  sintegra: { nome: 'Sintegra', descricao: 'Inscrição estadual conforme a UF do cadastro', preco: 50, fornecedor: 'BigDataCorp' },
  serasa: { nome: 'Serasa', descricao: 'Score, pendências e protestos, quando disponíveis', credito: true, preco: 1200, fornecedor: 'getByte' },
  protestos: { nome: 'Protestos', descricao: 'Protestos nacionais e data do último título', credito: true, preco: 450, fornecedor: 'Direct Data' },
  spc: { nome: 'SPC Brasil', descricao: 'Pendências registradas no SPC Brasil', credito: true, preco: 1500, fornecedor: 'APIBrasil' },
  boa_vista: { nome: 'Boa Vista', descricao: 'Informações de crédito da Boa Vista', credito: true, preco: 1500, fornecedor: 'getByte' },
  quod: { nome: 'Quod', descricao: 'Informações de crédito da Quod', credito: true, preco: 400, fornecedor: 'getByte' },
};

export const PROVIDER_NAMES = {
  minhareceita: 'Minha Receita', opencnpj: 'OpenCNPJ', bigdatacorp: 'BigDataCorp',
  getbyte: 'getByte', directdata: 'Direct Data', apibrasil: 'APIBrasil',
};

const BUILTIN_SUPPORT = {
  minhareceita: ['receita_cnpj_base'],
  opencnpj: ['receita_cnpj_base'],
  bigdatacorp: ['receita_cnpj', 'receita_cpf', 'sintegra', 'quod', 'boa_vista'],
  getbyte: ['serasa', 'quod', 'boa_vista', 'protestos'],
  directdata: ['protestos'],
  apibrasil: ['spc'],
};

export function allowedProduct(product, user) {
  return ['completo', 'administrador'].includes(user.perfil) || !PRODUCTS[product]?.credito;
}

export const validProductCode = (p) => typeof p === 'string' && /^[a-z][a-z0-9_]{0,49}$/.test(p) &&
  !['__proto__', 'constructor', 'prototype'].includes(p);

// New ERP service codes need either a custom HTTP mapping or an alias of an existing integration.
export function newProducts(custom = {}) {
  if (!isObject(custom)) throw new Error('Mapeamento de fornecedores inválido.');
  const declared = custom.novos_produtos ?? {};
  if (!isObject(declared)) throw new Error('novos_produtos inválido no mapeamento de fornecedores.');
  const result = Object.create(null);
  for (const [id, d] of Object.entries(declared)) {
    if (!validProductCode(id) || Object.hasOwn(PRODUCTS, id) || !isObject(d)) {
      throw new Error(`Novo produto inválido: ${id}.`);
    }
    const unknown = Object.keys(d).filter((k) => !['nome', 'descricao', 'tipo', 'credito', 'base'].includes(k));
    if (unknown.length) throw new Error(`Novo produto ${id}: campos não suportados: ${unknown.join(', ')}.`);
    if (d.base !== undefined && (typeof d.base !== 'string' || !Object.hasOwn(PRODUCTS, d.base))) {
      throw new Error(`Serviço base inválido para ${id}.`);
    }
    if (d.tipo !== undefined && !['cpf', 'cnpj'].includes(d.tipo)) throw new Error(`Tipo de documento inválido para ${id}.`);
    if (d.credito !== undefined && typeof d.credito !== 'boolean') throw new Error(`Classificação de crédito inválida para ${id}.`);
    for (const k of ['nome', 'descricao']) {
      if (d[k] !== undefined && (typeof d[k] !== 'string' || !d[k].trim() || d[k].length > 200)) {
        throw new Error(`${k} inválido para ${id}.`);
      }
    }
    const base = d.base ? PRODUCTS[d.base] : null;
    if (base?.tipo && d.tipo && base.tipo !== d.tipo) throw new Error(`Tipo de documento incompatível para ${id}.`);
    result[id] = {
      nome: d.nome ?? id,
      descricao: d.descricao ?? base?.descricao ?? 'Consulta adicional configurada para esta integração',
      ...((base?.tipo ?? d.tipo) ? { tipo: base?.tipo ?? d.tipo } : {}),
      // New services are restricted unless explicitly classified as cadastral.
      credito: Boolean(base?.credito) || (d.credito ?? (base ? false : true)),
      fornecedor: base?.fornecedor ?? 'Fornecedor configurado',
      ...(d.base ? { base: d.base } : {}),
      fornecedores: [],
    };
  }
  const providers = custom.fornecedores ?? {};
  if (isObject(providers)) {
    for (const [provider, p] of Object.entries(providers)) {
      if (!isObject(p) || !isObject(p.consultas)) continue;
      for (const [id, q] of Object.entries(p.consultas)) {
        if (Object.hasOwn(PRODUCTS, id)) continue;
        if (!validProductCode(id) || !isObject(q)) throw new Error(`Produto inválido em ${provider}.`);
        if (!result[id]) {
          result[id] = {
            nome: id, descricao: 'Consulta adicional configurada para esta integração',
            credito: true, fornecedor: typeof p.nome === 'string' ? p.nome : provider, fornecedores: [],
          };
        }
        result[id].fornecedores.push(provider);
      }
    }
  }
  return result;
}

export function readProviderConfig(env = {}) {
  return env.PORTAL_PROVIDERS_CONFIG ? JSON.parse(readFileSync(env.PORTAL_PROVIDERS_CONFIG, 'utf8')) : {};
}

export function createSimulatedProviders({ delayMs = 350, catalog = {} } = {}) {
  const simulated = {
    async consultar(product, record, context = {}) {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (record.falha_simulada === product) throw new Error('Falha simulada do fornecedor.');
      const p = PRODUCTS[product];
      const base = {
        status: 'sucesso',
        simulado: true,
        fornecedor: p.fornecedor,
        consultado_em: now(),
        atualizado_na_fonte_em: null,
        atualidade: 'consulta_atual',
        cache: false,
      };
      const person = record.documento.length === 11;
      const protests = person ? [] : [
        { data: '2026-10-02', valor_centavos: 35000, cartorio: 'Cartório fictício' },
      ];
      const protestData = {
        possui_protestos: protests.length > 0,
        quantidade: protests.length,
        valor_total_centavos: protests.reduce((s, x) => s + x.valor_centavos, 0),
        data_ultimo_protesto: protests.map((x) => x.data).sort().at(-1) ?? null,
        cobertura: 'nacional',
        titulos: protests,
      };

      switch (product) {
        case 'receita_cnpj_base':
          return {
            ...base, fonte: 'Receita Federal', atualidade: 'base_periodica',
            atualizado_na_fonte_em: '2026-12-01',
            dados: { situacao: 'ATIVA', nome: record.nome, data_situacao: '2018-03-12' },
          };
        case 'receita_cnpj':
        case 'receita_cpf':
          return {
            ...base, fonte: 'Receita Federal',
            dados: { situacao: person ? 'REGULAR' : 'ATIVA', nome: record.nome, data_situacao: '2018-03-12' },
          };
        case 'sintegra':
          return {
            ...base, fonte: `SEFAZ-${record.uf}`,
            dados: { situacao: 'HABILITADA', uf: record.uf, inscricao_estadual: record.inscricao_estadual ?? 'Não informada' },
          };
        case 'serasa':
          return {
            ...base, fonte: 'Serasa Experian',
            dados: {
              score: person ? 810 : 720,
              quantidade_pendencias: 0,
              valor_total_centavos: 0,
              protestos: record.protestos_separados ? { ...protestData, cobertura: 'parcial' } : protestData,
            },
          };
        case 'spc':
        case 'boa_vista':
        case 'quod':
          return {
            ...base,
            fonte: { spc: 'SPC Brasil', boa_vista: 'Boa Vista', quod: 'Quod' }[product],
            dados: { possui_restricao: false, quantidade_pendencias: 0, valor_total_centavos: 0 },
          };
        case 'protestos':
          return {
            ...base, status: protests.length ? 'sucesso' : 'nada_consta',
            fonte: 'Protestos nacionais', dados: protestData,
          };
        default:
          throw new Error('Produto desconhecido.');
      }
    },
  };
  return {
    catalog,
    supports(product, id) {
      if (Object.hasOwn(PRODUCTS, product)) return true;
      if (!Object.hasOwn(catalog, product)) return false;
      const p = catalog[product];
      if (p.fornecedores.includes(id)) return true;
      return Boolean(p.base && Object.hasOwn(BUILTIN_SUPPORT, id) && BUILTIN_SUPPORT[id].includes(p.base));
    },
    async consultar(product, record, context = {}) {
      let result;
      if (!Object.hasOwn(PRODUCTS, product) && Object.hasOwn(catalog, product)) {
        const p = catalog[product];
        if (p.base) {
          result = await simulated.consultar(p.base, record, context);
        } else {
          if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
          if (record.falha_simulada === product) throw new Error('Falha simulada do fornecedor.');
          result = {
            status: 'sucesso', simulado: true, fornecedor: p.fornecedor, consultado_em: now(),
            atualizado_na_fonte_em: null, atualidade: 'consulta_atual', cache: false,
            fonte: p.fornecedor, dados: { nome: record.nome, situacao: 'Consulta simulada concluída' },
          };
        }
      } else {
        result = await simulated.consultar(product, record, context);
      }
      const id = context.comercial?.fornecedor;
      if (id) {
        result.fornecedor_id = id;
        result.fornecedor = Object.hasOwn(PROVIDER_NAMES, id) ? PROVIDER_NAMES[id] : id;
      }
      return result;
    },
  };
}

export function includedProtests(serasa) {
  if (!serasa || !['sucesso', 'nada_consta'].includes(serasa.status)) return null;
  const p = serasa.dados?.protestos;
  if (!p || p.cobertura !== 'nacional') return null;
  if (p.quantidade > 0 && (!p.data_ultimo_protesto || !Array.isArray(p.titulos) || p.titulos.some((t) => !t.data))) return null;
  return {
    status: p.quantidade ? 'sucesso' : 'nada_consta',
    simulado: serasa.simulado !== false,
    fornecedor: serasa.fornecedor,
    ...(serasa.fornecedor_id ? { fornecedor_id: serasa.fornecedor_id } : {}),
    fonte: serasa.fonte,
    consultado_em: serasa.consultado_em,
    atualizado_na_fonte_em: serasa.atualizado_na_fonte_em ?? null,
    atualidade: serasa.atualidade,
    cache: Boolean(serasa.cache),
    incluido_no_serasa: true,
    dados: structuredClone(p),
  };
}
