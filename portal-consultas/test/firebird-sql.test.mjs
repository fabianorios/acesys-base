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
  const dir = mkdtempSync(join(tmpdir(), 'portal-fb-sql-'));
  const databases = [];
  const connection = (database) => ({
    host, port: 3050, database, user: 'SYSDBA',
    password: process.env.PORTAL_TEST_FB_ADMIN ?? 'localadmin', encoding: 'UTF8',
  });

  const original = readFileSync(new URL('../sql/acesys-consultas-firebird.sql', import.meta.url), 'utf8')
    .replaceAll('PORTAL_RW', writer);
  const diagnostic = readFileSync(new URL('../sql/acesys-consultas-diagnostico.sql', import.meta.url), 'utf8');

  function configure(values = {}) {
    const config = { VALOR_ID: 'empresa-teste', SENHA: "Senha'Teste123", ...values };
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
    for (const database of databases) {
      try {
        const db = await Firebird.attachAsync(connection(database));
        await db.dropAsync();
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const fresh = await create();

  await t.test('bloqueia configurações inválidas antes de criar objetos', async () => {
    assert.match(ok(fresh, diagnostic), /AUSENTE/);
    const cases = [
      [original, /Defina uma senha/],
      [configure({ LEITURA: 'USUARIO_INEXISTENTE' }), /Usuario de leitura nao encontrado/],
      [configure({ LEITURA: 'SYSDBA' }), /usuario de leitura deve ser diferente/],
      [configure({ VALOR_ID: 'TROQUE_PELO_ID_DA_EMPRESA' }), /Informe em VALOR_ID/],
      [configure({ TABELA_ID: 'TABELA_INEXISTENTE' }), /identidade informada nao existe/],
    ];
    for (const [sql, message] of cases) {
      const r = run(fresh, sql);
      assert.notEqual(r.status, 0, r.output);
      assert.match(r.output, message);
      assert.deepEqual(await tables(fresh), []);
    }
    // Ferramentas que continuam após um erro também não devem criar objetos.
    run(fresh, configure({ LEITURA: 'USUARIO_INEXISTENTE' }), { bail: false });
    assert.deepEqual(await tables(fresh), []);
    assert.equal((await query(fresh, `SELECT COUNT(*) AS N FROM SEC$USERS WHERE SEC$USER_NAME = '${writer}'`))[0].N, 0);
  });

  await t.test('instala em banco vazio e repete sem alterar dados ou senha', async () => {
    assert.match(ok(fresh, configure()), /INSTALACAO CONCLUIDA/);
    assert.deepEqual(await tables(fresh), [
      'PORTAL_CONSUMO_DETALHADO', 'PORTAL_CONSUMO_MENSAL', 'PORTAL_INSTALACAO',
      'PORTAL_RESULTADOS', 'PORTAL_VERSOES',
    ]);
    assert.deepEqual(await query(fresh, 'SELECT EMPRESA_ID FROM PORTAL_INSTALACAO', 'PORTAL_RO', 'localtest123'),
      [{ EMPRESA_ID: 'empresa-teste' }]);
    assert.deepEqual(await query(fresh, 'SELECT EMPRESA_ID FROM PORTAL_INSTALACAO', writer, "Senha'Teste123"),
      [{ EMPRESA_ID: 'empresa-teste' }]);

    ok(fresh, `INSERT INTO PORTAL_VERSOES (ID, EMPRESA_ID, TIPO, ORCAMENTO_ID, VERSAO_CONFIG, CRIADO_EM, DADOS)
      VALUES ('v1', 'empresa-teste', 'consulta', 'o1', 1, '2026-12-26T00:00:00.000Z', '{"teste":1}');
      DROP INDEX IX_PORTAL_RESULT_DOC;
      COMMIT;`);

    assert.match(ok(fresh, diagnostic), /IX_PORTAL_RESULT_DOC/);
    assert.match(ok(fresh, configure({ SENHA: 'TROQUE_POR_SENHA_FORTE' })), /INSTALACAO CONCLUIDA/);
    assert.equal((await query(fresh, 'SELECT COUNT(*) AS N FROM PORTAL_VERSOES'))[0].N, 1);
    assert.equal((await query(fresh, 'SELECT COUNT(*) AS N FROM PORTAL_INSTALACAO'))[0].N, 1);
    assert.doesNotMatch(ok(fresh, diagnostic), /AUSENTE|IX_PORTAL_RESULT_DOC/);
    await query(fresh, 'SELECT EMPRESA_ID FROM PORTAL_INSTALACAO', writer, "Senha'Teste123");

    const grants = await query(fresh, `SELECT RDB$USER AS USUARIO, RDB$RELATION_NAME AS TABELA,
      RDB$PRIVILEGE AS PERMISSAO FROM RDB$USER_PRIVILEGES
      WHERE RDB$USER IN ('PORTAL_RO', '${writer}', 'PUBLIC')
        AND RDB$RELATION_NAME STARTING WITH 'PORTAL_' ORDER BY 1, 2, 3`);
    assert.deepEqual(grants.map((g) => `${g.USUARIO}:${g.TABELA}:${g.PERMISSAO}`).sort(), [
      ...['PORTAL_CONSUMO_DETALHADO', 'PORTAL_CONSUMO_MENSAL', 'PORTAL_INSTALACAO', 'PORTAL_RESULTADOS', 'PORTAL_VERSOES']
        .map((name) => `PORTAL_RO:${name}:S`),
      `${writer}:PORTAL_CONSUMO_DETALHADO:I`, `${writer}:PORTAL_CONSUMO_DETALHADO:S`,
      `${writer}:PORTAL_CONSUMO_MENSAL:I`, `${writer}:PORTAL_CONSUMO_MENSAL:S`, `${writer}:PORTAL_CONSUMO_MENSAL:U`,
      `${writer}:PORTAL_INSTALACAO:S`,
      `${writer}:PORTAL_RESULTADOS:I`, `${writer}:PORTAL_RESULTADOS:S`,
      `${writer}:PORTAL_VERSOES:I`, `${writer}:PORTAL_VERSOES:S`,
    ].sort());

    const mismatch = run(fresh, configure({ VALOR_ID: 'outra-empresa' }));
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.output, /identidade existente e diferente/);
    assert.deepEqual(await query(fresh, 'SELECT EMPRESA_ID FROM PORTAL_INSTALACAO'), [{ EMPRESA_ID: 'empresa-teste' }]);
  });

  await t.test('recupera instalação parcial e aceita identidade existente', async () => {
    const partial = await create();
    const sql = configure({ SENHA: 'TROQUE_POR_SENHA_FORTE' });
    ok(partial, sql.slice(0, sql.indexOf('-- 2.1. Historico')));
    ok(partial, `INSERT INTO PORTAL_CONSUMO_MENSAL
      (EMPRESA_ID, MES, TIPO, VERSAO_CONFIG, FORNECEDOR, QUANTIDADE, REVISAO, ATUALIZADO_EM)
      VALUES ('empresa-teste', '2026-12', 'serasa', 1, 'getbyte', 3, 1, '2026-12-26T00:00:00.000Z');
      CREATE TABLE EMPRESA_REAL (CODIGO INTEGER NOT NULL);
      COMMIT;
      INSERT INTO EMPRESA_REAL VALUES (42);
      COMMIT;`);
    assert.match(ok(partial, diagnostic), /AUSENTE/);
    assert.match(ok(partial, sql), /INSTALACAO CONCLUIDA/);
    assert.equal((await query(partial, 'SELECT QUANTIDADE FROM PORTAL_CONSUMO_MENSAL'))[0].QUANTIDADE, 3);

    const custom = await create();
    ok(custom, `CREATE TABLE EMPRESA_REAL (CODIGO INTEGER NOT NULL);
      COMMIT;
      INSERT INTO EMPRESA_REAL VALUES (42);
      CREATE VIEW VW_EMPRESA_REAL AS SELECT CODIGO FROM EMPRESA_REAL;
      COMMIT;
      GRANT SELECT ON EMPRESA_REAL TO VIEW VW_EMPRESA_REAL;
      COMMIT;`);
    assert.match(ok(custom, configure({
      SENHA: 'TROQUE_POR_SENHA_FORTE', TABELA_ID: 'VW_EMPRESA_REAL', COLUNA_ID: 'CODIGO', VALOR_ID: '42',
    })), /INSTALACAO CONCLUIDA/);
    assert.equal((await tables(custom)).includes('PORTAL_INSTALACAO'), false);
    assert.equal((await query(custom, 'SELECT CODIGO FROM VW_EMPRESA_REAL', writer, "Senha'Teste123"))[0].CODIGO, 42);
  });

  await t.test('executa como ferramenta gráfica em banco novo e parcial', async () => {
    function statements(script) {
      const active = script.split('/*')[0];
      const result = [];
      let terminator = ';';
      let buffer = '';
      for (const line of active.split(/\r?\n/)) {
        if (!buffer.trim() && (!line.trim() || line.trim().startsWith('--'))) continue;
        const term = line.match(/^SET TERM (\S+) (\S+)\s*$/);
        if (term) {
          assert.equal(buffer.trim(), '');
          terminator = term[1];
          continue;
        }
        buffer += line + '\n';
        if (buffer.trimEnd().endsWith(terminator)) {
          const sql = buffer.trimEnd().slice(0, -terminator.length).trim();
          buffer = '';
          if (/^SET NAMES /i.test(sql)) continue; // A conexão da ferramenta já usa UTF-8.
          assert.doesNotMatch(sql, /^(COMMIT|ROLLBACK|SET\s+TRANSACTION)\b/i);
          result.push(sql);
        }
      }
      assert.equal(buffer.trim(), '');
      return result;
    }

    async function gui(database, script, isolation) {
      const c = await Firebird.attachAsync(connection(database));
      let tx;
      try {
        tx = await c.transactionAsync({ isolation });
        const results = [];
        for (const sql of statements(script)) {
          try {
            results.push(await tx.queryAsync(sql));
          } catch (e) {
            throw new Error(`${e.message}\n${sql.slice(0, 300)}`);
          }
        }
        // As alterações devem persistir mesmo se a ferramenta desfizer sua transação externa.
        await tx.rollbackAsync();
        tx = null;
        return results;
      } finally {
        if (tx) await tx.rollbackAsync().catch(() => {});
        await c.detachAsync();
      }
    }

    const sql = configure({ SENHA: 'TROQUE_POR_SENHA_FORTE' });
    for (const isolation of [Firebird.ISOLATION_READ_COMMITTED, Firebird.ISOLATION_REPEATABLE_READ]) {
      const db = await create();
      await gui(db, diagnostic, isolation);
      const result = await gui(db, sql, isolation);
      assert.match(JSON.stringify(result.at(-1)), /INSTALACAO CONCLUIDA/);
      assert.equal(result.at(-2).length, 15);
      assert.equal((await tables(db)).length, 5);
      assert.deepEqual(await query(db, 'SELECT EMPRESA_ID FROM PORTAL_INSTALACAO', 'PORTAL_RO', 'localtest123'),
        [{ EMPRESA_ID: 'empresa-teste' }]);
    }

    const partial = await create();
    ok(partial, sql.slice(0, sql.indexOf('-- 2.1. Historico')));
    ok(partial, `INSERT INTO PORTAL_CONSUMO_MENSAL
      (EMPRESA_ID, MES, TIPO, VERSAO_CONFIG, FORNECEDOR, QUANTIDADE, REVISAO, ATUALIZADO_EM)
      VALUES ('empresa-teste', '2026-12', 'serasa', 1, 'getbyte', 7, 1, '2026-12-26T00:00:00.000Z');
      COMMIT;`);
    await assert.rejects(gui(partial, configure({ VALOR_ID: 'outra-empresa' }), Firebird.ISOLATION_READ_COMMITTED),
      /identidade existente e diferente/);
    assert.deepEqual(await query(partial, "SELECT RDB$EXCEPTION_NAME FROM RDB$EXCEPTIONS"), []);
    const recovered = await gui(partial, sql, Firebird.ISOLATION_REPEATABLE_READ);
    assert.match(JSON.stringify(recovered.at(-1)), /INSTALACAO CONCLUIDA/);
    assert.equal((await query(partial, 'SELECT QUANTIDADE FROM PORTAL_CONSUMO_MENSAL'))[0].QUANTIDADE, 7);
    assert.doesNotMatch(ok(partial, diagnostic), /AUSENTE/);

    const noAuto = await create();
    const file = join(dir, 'noauto.sql');
    writeFileSync(file, sql, { mode: 0o600 });
    const c = connection(noAuto);
    const r = spawnSync('isql-fb', ['-b', '-n', '-q', '-user', c.user, '-password', c.password,
      '-ch', 'UTF8', `[${host}]/3050:${noAuto}`, '-i', file], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /INSTALACAO CONCLUIDA/);
    assert.equal((await tables(noAuto)).length, 5);
  });

  await t.test('interrompe quando encontra estrutura antiga ou incompatível', async () => {
    const legacy = await create();
    ok(legacy, `CREATE TABLE PORTAL_RESULTADOS (ID VARCHAR(64) NOT NULL PRIMARY KEY);
      COMMIT;`);
    assert.match(ok(legacy, diagnostic), /EMPRESA_ID/);
    const r = run(legacy, configure());
    assert.notEqual(r.status, 0);
    assert.match(r.output, /Estrutura incompativel em PORTAL_RESULTADOS/);
    assert.deepEqual(await tables(legacy), ['PORTAL_RESULTADOS']);

    ok(fresh, `ALTER TABLE PORTAL_RESULTADOS ADD EXPIRA_EM VARCHAR(24);
      COMMIT;
      ALTER TABLE PORTAL_RESULTADOS DROP RESULTADO;
      COMMIT;
      ALTER TABLE PORTAL_RESULTADOS ADD RESULTADO BLOB SUB_TYPE TEXT CHARACTER SET ASCII;
      COMMIT;`);
    const old = run(fresh, configure());
    assert.notEqual(old.status, 0);
    assert.match(old.output, /deve armazenar JSON legivel em UTF-8/);
  });
});
