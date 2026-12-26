import { now } from './util.mjs';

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

export function allowedProduct(product, user) {
  return ['completo', 'administrador'].includes(user.perfil) || !PRODUCTS[product]?.credito;
}

export function createSimulatedProviders({ delayMs = 350 } = {}) {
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
    async consultar(product, record, context = {}) {
      const result = await simulated.consultar(product, record, context);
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
