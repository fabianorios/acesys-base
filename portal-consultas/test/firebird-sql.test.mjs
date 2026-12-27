import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Firebird from 'node-firebird';

test('Firebird real: diagnóstico, instalação e recuperação do script SQL', {
  skip: process.env.PORTAL_TEST_FIREBIRD !== '1',
}, async (t) => {
  const host = process.env.PORTAL_TEST_FB_HOST ?? '::1';
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase();
  const writer = `PORTAL_W_${suffix}`;
  const reader = `PORTAL_R_${suffix}`;
  const dir = mkdtempSync(join(tmpdir(), 'portal-fb-sql-'));
  const databases = [];
  const connection = (database) => ({
    host, port: 3050, database, user: 'SYSDBA',
    password: process.env.PORTAL_TEST_FB_ADMIN ?? 'localadmin', encoding: 'UTF8',
  });

  const original = readFileSync(new URL('../sql/acesys-consultas-firebird.sql', import.meta.url), 'utf8')
    .replaceAll('PORTAL_RW', writer).replaceAll('PORTAL_RO', reader);
  const diagnostic = readFileSync(new URL('../sql/acesys-consultas-diagnostico.sql', import.meta.url), 'utf8');

  function configure(values = {}) {
    const config = { EMPRESA: 'empresa-teste', SENHA_LEITURA: "Leitura'Teste123", SENHA_GRAVACAO: "Senha'Teste123", ...values };
    let sql = original;
    for (const [key, value] of Object.entries(config)) {
      const pattern = new RegExp(`^(  ${key}\\s*= )'[^\\n]*';$`, 'm');
      assert.match(sql, pattern);
      sql = sql.replace(pattern, (_, prefix) => `${prefix}'${value.replaceAll("'", "''")}';`);
    }
    return sql;
  }

  function run(db, sql, { bail = true, user = 'SYSDBA', password } = {}) {
    const file = join(dir, 'script.sql');
    writeFileSync(file, sql, { mode: 0o600 });
    const c = connection(db);
    const args = [...(bail ? ['-b'] : []), '-q', '-user', user, '-password', password ?? c.password,
      '-ch', 'UTF8', `[${host}]/3050:${db}`, '-i', file];
    const r = spawnSync('isql-fb', args, { encoding: 'utf8' });
    return { status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  }

  function ok(db, sql, options) {
    const r = run(db, sql, options);
    assert.equal(r.status, 0, r.output);
    assert.doesNotMatch(r.output, /Statement failed|Dynamic SQL Error/);
    return r.output;
  }

  async function create() {
    const database = `/tmp/fbtest/sql-${randomUUID().slice(0, 8)}.fdb`;
    const db = await Firebird.createAsync({ ...connection(database), pageSize: 8192 });
    await db.detachAsync();
    databases.push(database);
    return database;
  }

  async function query(database, sql, user = 'SYSDBA', password) {
    const c = connection(database);
    const db = await Firebird.attachAsync({ ...c, user, password: password ?? c.password });
    try {
      return (await db.queryAsync(sql)).map((row) =>
        Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toUpperCase(), typeof v === 'string' ? v.trim() : v])));
    } finally {
      await db.detachAsync();
    }
  }

  const tables = async (db) => (await query(db,
    "SELECT RDB$RELATION_NAME AS NOME FROM RDB$RELATIONS WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 ORDER BY 1"))
    .map((r) => r.NOME);

  t.after(async () => {
    if (databases.length) run(databases[0], `DROP USER ${writer}; COMMIT;`);
    run(databases[0], `DROP USER ${reader}; COMMIT;`);
    for (const database of databases) {
      try {
        const db = await Firebird.attachAsync(connection(database));
        await db.dropAsync();
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const fresh = await create();

  function block(sql) {
    const active = sql.split('/*')[0];
    const start = active.indexOf('\nEXECUTE BLOCK') + 1;
    const end = active.lastIndexOf('END^');
    assert.ok(start >= 0 && end > start);
    return active.slice(start, end + 3);
  }

  async function gui(database, sql, isolation = Firebird.ISOLATION_REPEATABLE_READ) {
    const c = await Firebird.attachAsync(connection(database));
    let tx;
    try {
      tx = await c.transactionAsync({ isolation });
      const rows = await tx.queryAsync(block(sql));
      await tx.rollbackAsync();
      tx = null;
      return Object.fromEntries(Object.entries(rows[0]).map(([k, v]) => [k.toUpperCase(), String(v).trim()]));
    } finally {
      if (tx) await tx.rollbackAsync().catch(() => {});
      await c.detachAsync();
    }
  }

  const users = (db) => query(db,
    `SELECT SEC$USER_NAME AS NOME, SEC$ADMIN AS ADMINISTRADOR FROM SEC$USERS WHERE SEC$USER_NAME IN ('${reader}', '${writer}') ORDER BY 1`);

  await t.test('retorna erro de configuração sem criar objetos ou usuários', async () => {
    assert.equal((original.split('/*')[0].match(/^EXECUTE BLOCK/gm) ?? []).length, 1);
    assert.doesNotMatch(original.split('/*')[0], /^\s*(COMMIT|ROLLBACK|SET TRANSACTION)\b/im);
    assert.match(ok(fresh, diagnostic), /AUSENTE/);
    for (const sql of [
      original,
      configure({ SENHA_LEITURA: 'TROQUE_SENHA_LEITURA' }),
      configure({ SENHA_GRAVACAO: 'TROQUE_SENHA_GRAVACAO' }),
      configure({ SENHA_LEITURA: 'igual', SENHA_GRAVACAO: 'igual' }),
      configure({ CADASTROS: 'TABELA_INEXISTENTE' }),
    ]) {
      const r = await gui(fresh, sql);
      assert.equal(r.SITUACAO, 'ERRO', JSON.stringify(r));
      assert.deepEqual(await tables(fresh), []);
      assert.deepEqual(await users(fresh), []);
    }
  });

  await t.test('cria os dois usuários e instala em banco novo pela ferramenta gráfica', async () => {
    ok(fresh, `CREATE TABLE CLIENTES (CODIGO INTEGER);
      CREATE EXCEPTION PORTAL_ERRO_INSTALACAO 'Erro anterior';
      COMMIT;`);
    const r = await gui(fresh, configure({ CADASTROS: 'clientes' }));
    assert.equal(r.SITUACAO, 'INSTALACAO CONCLUIDA', JSON.stringify(r));
    const created = await users(fresh);
    assert.equal(created.length, 2);
    for (const u of created) assert.ok(!u.ADMINISTRADOR);

    assert.deepEqual(await query(fresh, 'SELECT EMPRESA_ID FROM PORTAL_INSTALACAO', reader, "Leitura'Teste123"),
      [{ EMPRESA_ID: 'empresa-teste' }]);
    await query(fresh, 'SELECT * FROM CLIENTES', reader, "Leitura'Teste123");
    await query(fresh, 'SELECT EMPRESA_ID FROM PORTAL_INSTALACAO', writer, "Senha'Teste123");
    await assert.rejects(query(fresh, 'SELECT * FROM CLIENTES', writer, "Senha'Teste123"));
    await assert.rejects(query(fresh, 'DELETE FROM PORTAL_RESULTADOS', reader, "Leitura'Teste123"));
    await assert.rejects(query(fresh, 'INSERT INTO CLIENTES VALUES (1)', reader, "Leitura'Teste123"));
    await assert.rejects(query(fresh, 'DELETE FROM PORTAL_RESULTADOS', writer, "Senha'Teste123"));

    const grants = await query(fresh, `SELECT RDB$USER AS USUARIO, RDB$RELATION_NAME AS TABELA,
      RDB$PRIVILEGE AS PERMISSAO FROM RDB$USER_PRIVILEGES
      WHERE RDB$USER IN ('${reader}', '${writer}', 'PUBLIC')
        AND (RDB$RELATION_NAME STARTING WITH 'PORTAL_' OR RDB$RELATION_NAME = 'CLIENTES')`);
    assert.deepEqual(grants.map(g => `${g.USUARIO}:${g.TABELA}:${g.PERMISSAO}`).sort(), [
      ...['CLIENTES', 'PORTAL_CONSUMO_DETALHADO', 'PORTAL_CONSUMO_MENSAL', 'PORTAL_INSTALACAO',
        'PORTAL_RESULTADOS', 'PORTAL_VERSOES'].map(name => `${reader}:${name}:S`),
      `${writer}:PORTAL_CONSUMO_DETALHADO:I`, `${writer}:PORTAL_CONSUMO_DETALHADO:S`,
      `${writer}:PORTAL_CONSUMO_MENSAL:I`, `${writer}:PORTAL_CONSUMO_MENSAL:S`, `${writer}:PORTAL_CONSUMO_MENSAL:U`,
      `${writer}:PORTAL_INSTALACAO:S`,
      `${writer}:PORTAL_RESULTADOS:I`, `${writer}:PORTAL_RESULTADOS:S`,
      `${writer}:PORTAL_VERSOES:I`, `${writer}:PORTAL_VERSOES:S`,
    ].sort());
    assert.deepEqual(await query(fresh, 'SELECT RDB$EXCEPTION_NAME FROM RDB$EXCEPTIONS'), []);

    ok(fresh, `INSERT INTO PORTAL_VERSOES (ID, EMPRESA_ID, TIPO, ORCAMENTO_ID, VERSAO_CONFIG, CRIADO_EM, DADOS)
      VALUES ('v1', 'empresa-teste', 'consulta', 'o1', 1, '2026-12-26T00:00:00.000Z', '{"teste":1}');
      DROP INDEX IX_PORTAL_RESULT_DOC;
      COMMIT;`);
    const repeat = configure({ SENHA_LEITURA: 'OutraLeitura123', SENHA_GRAVACAO: 'OutraGravacao123' });
    assert.match(ok(fresh, repeat), /INSTALACAO CONCLUIDA/);
    assert.equal((await query(fresh, 'SELECT COUNT(*) AS N FROM PORTAL_VERSOES'))[0].N, 1);
    assert.doesNotMatch(ok(fresh, diagnostic), /AUSENTE|IX_PORTAL_RESULT_DOC/);
    await query(fresh, 'SELECT * FROM PORTAL_INSTALACAO', reader, "Leitura'Teste123");
    await query(fresh, 'SELECT * FROM PORTAL_INSTALACAO', writer, "Senha'Teste123");

    const mismatch = await gui(fresh, configure({ EMPRESA: 'outra-empresa' }));
    assert.equal(mismatch.SITUACAO, 'ERRO');
    assert.deepEqual(await query(fresh, 'SELECT EMPRESA_ID FROM PORTAL_INSTALACAO'), [{ EMPRESA_ID: 'empresa-teste' }]);
  });

  await t.test('recupera banco parcial e cria somente o usuário de leitura ausente', async () => {
    const partial = await create();
    ok(partial, `CREATE TABLE PORTAL_CONSUMO_MENSAL (
        EMPRESA_ID VARCHAR(80) CHARACTER SET UTF8 NOT NULL,
        MES VARCHAR(7) CHARACTER SET ASCII NOT NULL,
        TIPO VARCHAR(50) CHARACTER SET ASCII NOT NULL,
        VERSAO_CONFIG BIGINT NOT NULL,
        FORNECEDOR VARCHAR(50) CHARACTER SET ASCII NOT NULL,
        QUANTIDADE BIGINT DEFAULT 0 NOT NULL,
        FRANQUIA BIGINT DEFAULT 0 NOT NULL,
        QTD_ESTORNADA BIGINT DEFAULT 0 NOT NULL,
        QTD_CACHE BIGINT DEFAULT 0 NOT NULL,
        QTD_FALHAS BIGINT DEFAULT 0 NOT NULL,
        VALOR_CLIENTE BIGINT DEFAULT 0 NOT NULL,
        VALOR_ESTORNADO BIGINT DEFAULT 0 NOT NULL,
        CUSTO_FORNECEDOR NUMERIC(18,4) DEFAULT 0 NOT NULL,
        REVISAO BIGINT NOT NULL,
        ATUALIZADO_EM VARCHAR(24) CHARACTER SET ASCII NOT NULL,
        CONSTRAINT PK_PORTAL_CONSUMO PRIMARY KEY (EMPRESA_ID, MES, TIPO, VERSAO_CONFIG, FORNECEDOR)
      );
      COMMIT;
      INSERT INTO PORTAL_CONSUMO_MENSAL
        (EMPRESA_ID, MES, TIPO, VERSAO_CONFIG, FORNECEDOR, QUANTIDADE, REVISAO, ATUALIZADO_EM)
        VALUES ('empresa-teste', '2026-12', 'serasa', 1, 'getbyte', 3, 1, '2026-12-26T00:00:00.000Z');
      DROP USER ${reader};
      COMMIT;`);

    const r = await gui(partial, configure({ SENHA_GRAVACAO: 'TROQUE_SENHA_GRAVACAO' }),
      Firebird.ISOLATION_READ_COMMITTED);
    assert.equal(r.SITUACAO, 'INSTALACAO CONCLUIDA', JSON.stringify(r));
    assert.equal((await tables(partial)).length, 5);
    assert.equal((await query(partial, 'SELECT QUANTIDADE FROM PORTAL_CONSUMO_MENSAL'))[0].QUANTIDADE, 3);
    await query(partial, 'SELECT * FROM PORTAL_INSTALACAO', reader, "Leitura'Teste123");
    await query(partial, 'SELECT * FROM PORTAL_INSTALACAO', writer, "Senha'Teste123");

    const noAuto = await create();
    const file = join(dir, 'noauto.sql');
    writeFileSync(file, configure(), { mode: 0o600 });
    const c = connection(noAuto);
    const result = spawnSync('isql-fb', ['-b', '-n', '-q', '-user', c.user, '-password', c.password,
      '-ch', 'UTF8', `[${host}]/3050:${noAuto}`, '-i', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /INSTALACAO CONCLUIDA/);
    assert.equal((await tables(noAuto)).length, 5);
  });

  await t.test('informa estrutura incompatível sem alterar as tabelas', async () => {
    const legacy = await create();
    ok(legacy, `CREATE TABLE PORTAL_RESULTADOS (ID VARCHAR(64) NOT NULL PRIMARY KEY);
      COMMIT;`);
    assert.match(ok(legacy, diagnostic), /EMPRESA_ID/);
    const r = await gui(legacy, configure());
    assert.equal(r.SITUACAO, 'ERRO');
    assert.match(r.MENSAGEM, /PORTAL_RESULTADOS.*incompativel/);
    assert.deepEqual(await tables(legacy), ['PORTAL_RESULTADOS']);
  });
});
