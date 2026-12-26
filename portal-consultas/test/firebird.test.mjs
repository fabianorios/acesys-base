import { test } from 'node:test';
import assert from 'node:assert/strict';
import Firebird from 'node-firebird';
import { createAcesys, validateFirebird, encodeId } from '../src/acesys.mjs';
import { makeCnpj, makeCpf, formatDocument } from '../src/util.mjs';

const full = { perfil: 'completo' };
const restricted = { perfil: 'cadastral' };

function company(id = 'alfa') {
  return {
    id,
    fonte: {
      tipo: 'firebird',
      conexao: {
        host: process.env.PORTAL_TEST_FB_HOST ?? '::1',
        port: 3050, database: `/tmp/fbtest/${id}.fdb`,
        usuario_env: 'FB_USER', senha_env: 'FB_PASSWORD',
      },
      mapeamento: {
        versao: 1,
        identidade: { tabela: 'INSTALACAO', coluna: 'ID', valor: id },
        fontes: [{
          id: 'clientes', cadastro: 'cliente', tabela: 'PESSOAS',
          campos: {
            numero: 'COD', documento: 'DOC', nome: 'NOME', filial: 'FILIAL',
            uf: 'UF', data_nascimento: 'NASC', referencias_bancarias: 'BANCO',
          },
          numero_tipo: 'inteiro', formato_documento: 'ambos',
          filtros: { EMP: id },
          referencias_comerciais: {
            tabela: 'REFS', vinculos: { COD: 'numero' },
            campos: { Empresa: 'NOME', Telefone: 'TEL' },
          },
        }],
      },
    },
  };
}

function fakeDriver({ identity = 'alfa', hang = false } = {}) {
  const log = { queries: [], transactions: [], detached: 0, rolledBack: 0 };
  const driver = {
    async attachAsync() {
      return {
        async transactionAsync(options) {
          log.transactions.push(options);
          return {
            async queryAsync(sql, params) {
              log.queries.push({ sql, params });
              if (hang) return new Promise(() => {});
              if (sql.includes('FROM INSTALACAO')) return [{ PORTAL_ID: identity }];
              if (sql.includes('FROM REFS')) return [{ R_0: 'Referência', R_1: '123' }];
              return [{
                P_NUMERO: 1532, P_DOCUMENTO: makeCnpj('112223330001'),
                P_NOME: 'Cliente fictício', P_FILIAL: '1', P_UF: 'SP',
              }];
            },
            async rollbackAsync() { log.rolledBack++; },
          };
        },
        async detachAsync() { log.detached++; },
      };
    },
  };
  return { driver, log };
}

const env = { FB_USER: 'PORTAL_RO', FB_PASSWORD: 'localtest123' };

test('Firebird usa transação somente leitura, parâmetros e mapeamento validado', async () => {
  const c = company();
  validateFirebird(c.fonte);
  const { driver, log } = fakeDriver();
  const a = createAcesys({ driver, env });
  const doc = makeCnpj('112223330001');
  const result = await a.search(c, { tipo: 'documento', valor: formatDocument(doc) }, restricted);
  assert.equal(result.resultados.length, 1);
  assert.deepEqual(log.transactions, [{ readOnly: true, wait: false }]);
  assert.equal(log.rolledBack, 1);
  assert.equal(log.detached, 1);
  assert.ok(log.queries.every((q) => q.sql.startsWith('SELECT ')));
  assert.deepEqual(log.queries[1].params, ['alfa', doc, formatDocument(doc)]);
  assert.equal(log.queries[1].sql.includes('BANCO'), false);

  const bad = company();
  bad.fonte.mapeamento.fontes[0].tabela = 'PESSOAS; DELETE FROM PESSOAS';
  assert.throws(() => validateFirebird(bad.fonte), /Identificador/);
});

test('Firebird bloqueia instalação divergente, SYSDBA e consultas demoradas', async () => {
  const wrong = fakeDriver({ identity: 'beta' });
  await assert.rejects(
    createAcesys({ driver: wrong.driver, env }).search(company(), { tipo: 'numero_cadastro', valor: '1532' }, full),
    { status: 503 },
  );
  assert.equal(wrong.log.queries.length, 1);

  const admin = fakeDriver();
  await assert.rejects(
    createAcesys({ driver: admin.driver, env: { ...env, FB_USER: 'SYSDBA' } })
      .search(company(), { tipo: 'numero_cadastro', valor: '1532' }, full),
    { status: 503 },
  );
  assert.equal(admin.log.queries.length, 0);

  const slow = fakeDriver({ hang: true });
  await assert.rejects(
    createAcesys({ driver: slow.driver, env, timeoutMs: 20 })
      .search(company(), { tipo: 'numero_cadastro', valor: '1532' }, full),
    { status: 503 },
  );
});

test('integração com servidor Firebird local', {
  skip: process.env.PORTAL_TEST_FIREBIRD !== '1',
}, async () => {
  const a = createAcesys({ env });
  const alfa = company('alfa');
  const beta = company('beta');
  const doc = makeCnpj('112223330001');

  const byNumber = await a.search(alfa, { tipo: 'numero_cadastro', valor: '1532' }, full);
  assert.equal(byNumber.resultados[0].nome, 'CLIENTE ALFA');
  assert.equal(byNumber.resultados[0].referencias_comerciais[0].Empresa, 'Referencia ficticia');
  assert.equal((await a.search(beta, { tipo: 'documento', valor: doc }, full)).resultados[0].nome, 'CLIENTE BETA');

  const cpf = await a.search(alfa, { tipo: 'documento', valor: makeCpf('012345678') }, full);
  assert.equal(cpf.resultados[0].documento, makeCpf('012345678'));
  assert.equal(cpf.resultados[0].data_nascimento, '1988-05-14');
  assert.equal((await a.search(alfa, { tipo: 'numero_cadastro', valor: '1534' }, full)).resultados.length, 0);
  assert.equal((await a.get(alfa, encodeId(byNumber.resultados[0]), full)).numero, '1532');

  const wrong = company('alfa');
  wrong.fonte.conexao.database = beta.fonte.conexao.database;
  await assert.rejects(a.search(wrong, { tipo: 'numero_cadastro', valor: '1532' }, full), { status: 503 });

  // Verify that the database itself rejects writes inside the same transaction type.
  const db = await Firebird.attachAsync({
    host: process.env.PORTAL_TEST_FB_HOST ?? '::1', port: 3050,
    database: '/tmp/fbtest/alfa.fdb', user: env.FB_USER, password: env.FB_PASSWORD,
  });
  try {
    const tx = await db.transactionAsync({ readOnly: true, wait: false });
    const monitor = await tx.queryAsync(
      'SELECT MON$READ_ONLY FROM MON$TRANSACTIONS WHERE MON$TRANSACTION_ID = CURRENT_TRANSACTION',
    );
    assert.equal(Number(Object.values(monitor[0])[0]), 1);
    await assert.rejects(tx.queryAsync("INSERT INTO INSTALACAO (ID) VALUES ('x')"));
    await tx.rollbackAsync();
  } finally {
    await db.detachAsync();
  }
});
