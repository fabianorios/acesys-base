import { makeCnpj, makeCpf } from './util.mjs';

const cnpjAlfa = makeCnpj('112223330001');
const cpf = makeCpf('012345678');
const cnpjBeta = makeCnpj('223334440001');

function record(source, cadastro, numero, documento, nome, uf, extra = {}) {
  return {
    fonte: source, cadastro, numero, filial: '1', documento, nome, uf,
    inscricao_estadual: cadastro === 'cliente' ? '110042490114' : '635123456789',
    data_nascimento: documento.length === 11 ? '1988-05-14' : null,
    referencias_comerciais: [
      { Empresa: 'Distribuidora Fictícia Ltda.', Telefone: '(11) ****-0100' },
      { Empresa: 'Comercial Modelo Ltda.', Telefone: '(11) ****-0200' },
    ],
    referencias_bancarias: [
      { Banco: 'Banco Fictício', Agência: '***1', Conta: '****-0' },
    ],
    ...extra,
  };
}

export const DEMO_PASSWORD = 'Demo@2026';

export function demoData() {
  return {
    alfa: [
      record('clientes', 'cliente', '1532', cnpjAlfa, 'MERCADO HORIZONTE LTDA', 'SP'),
      record('fornecedores', 'fornecedor', '1532', cnpjAlfa, 'MERCADO HORIZONTE LTDA', 'SP'),
      record('clientes', 'cliente', '1533', cpf, 'MARIA EXEMPLO DA SILVA', 'MG'),
      record('clientes', 'cliente', '1534', makeCnpj('12ABC34501DE'), 'TECNOLOGIA AURORA LTDA', 'PR', { protestos_separados: true }),
      record('clientes', 'cliente', '1535', makeCnpj('334445550001'), 'TRANSPORTES EXEMPLO LTDA', 'RJ', { falha_simulada: 'sintegra' }),
    ],
    beta: [
      record('clientes', 'cliente', '1532', cnpjBeta, 'OFICINA VALE VERDE LTDA', 'SC'),
      record('clientes', 'cliente', '2040', cpf, 'CLIENTE COMPARTILHADO BETA', 'RS'),
    ],
  };
}

export function demoCompanies() {
  const data = demoData();
  return [
    {
      id: 'alfa', nome: 'Distribuidora Alfa', erp_cliente_id: '0b8e6c1a-3f4d-4a2b-8c7d-9e0f1a2b3c4d',
      fonte: { tipo: 'demo', registros: data.alfa },
    },
    {
      id: 'beta', nome: 'Comércio Beta', erp_cliente_id: '1c9f7d2b-4e5e-4b3c-9d8e-0f1a2b3c4d5e',
      cobranca_local: { modalidade: 'pos_pago', meio: 'boleto', limite_credito_centavos: 50000, dia_vencimento: 10 },
      fonte: { tipo: 'demo', registros: data.beta },
    },
  ];
}

export const demoUsers = [
  { email: 'alfa@demo.local', nome: 'Usuário Alfa', empresa_id: 'alfa', perfil: 'completo' },
  { email: 'beta@demo.local', nome: 'Usuário Beta', empresa_id: 'beta', perfil: 'completo' },
  { email: 'cadastral@demo.local', nome: 'Usuário Cadastral Alfa', empresa_id: 'alfa', perfil: 'cadastral' },
];

export const demoAdmin = {
  email: 'admin@demo.local', nome: 'Administrador Alfa', empresa_id: 'alfa', perfil: 'administrador',
};
demoUsers.push(demoAdmin);
