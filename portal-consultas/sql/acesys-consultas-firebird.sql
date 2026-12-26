-- Portal de consultas: armazenamento no Firebird da Acesys
-- Firebird 3.0 ou superior, dialeto 3.
-- Execute uma vez em CADA banco da Acesys, primeiro em homologacao.
-- O portal nao executa este arquivo e nao cria tabelas nem usuarios.
--
-- Antes de executar:
--   1. Faca backup do banco e confira a versao do servidor.
--   2. Substitua PORTAL_RO pelo usuario de leitura ja usado pelo portal.
--   3. Substitua TROQUE_POR_SENHA_FORTE por uma senha exclusiva do usuario de gravacao.
--   4. Substitua PORTAL_INSTALACAO e EMPRESA_ID pela tabela/view e coluna
--      de identidade configuradas em mapeamento.identidade do portal.
--   5. Se o usuario PORTAL_RW ja existir, confira suas permissoes e remova
--      somente a linha CREATE USER abaixo.
--
-- Linux:
--   isql-fb -b -user SYSDBA -fetch_password /caminho/senha-admin -ch UTF8 localhost:/caminho/acesys.fdb -i acesys-consultas-firebird.sql
-- Windows (PowerShell):
--   & "C:\Program Files\Firebird\Firebird_3_0\isql.exe" -b -user SYSDBA -ch UTF8 localhost:C:\Acesys\BD\acesys.fdb -i C:\temp\acesys-consultas-firebird.sql
--
-- O administrador executa a instalacao. Nao configure SYSDBA no portal.
-- Apague copias deste arquivo que contenham a senha depois da instalacao.

SET NAMES UTF8;

-- O Acesys guarda os dados destas tabelas sem exclusao automatica.
-- Os resultados e o historico contem dados pessoais. Conceda acesso somente
-- aos usuarios autorizados da Acesys e nao conceda permissoes a PUBLIC.
--
-- 1. Resultado de cada tipo de consulta.
-- RESULTADO contem JSON legivel em UTF-8, consultavel diretamente com SELECT.
-- Datas em UTC, no formato ISO 8601.
CREATE TABLE PORTAL_RESULTADOS (
  ID               VARCHAR(64) CHARACTER SET ASCII NOT NULL,
  EMPRESA_ID       VARCHAR(80) CHARACTER SET UTF8 NOT NULL,
  CONSULTA_ID      VARCHAR(36) CHARACTER SET ASCII NOT NULL,
  TIPO             VARCHAR(50) CHARACTER SET ASCII NOT NULL,
  CADASTRO_FONTE   VARCHAR(100) CHARACTER SET UTF8,
  CADASTRO_NUMERO  VARCHAR(100) CHARACTER SET UTF8,
  CADASTRO_FILIAL  VARCHAR(100) CHARACTER SET UTF8,
  DOCUMENTO        VARCHAR(30) CHARACTER SET UTF8,
  NOME             VARCHAR(200) CHARACTER SET UTF8,
  FORNECEDOR       VARCHAR(50) CHARACTER SET ASCII NOT NULL,
  STATUS           VARCHAR(20) CHARACTER SET ASCII NOT NULL,
  VERSAO_CONFIG    BIGINT NOT NULL,
  CONSULTADO_EM    VARCHAR(24) CHARACTER SET ASCII NOT NULL,
  RESULTADO        BLOB SUB_TYPE TEXT CHARACTER SET UTF8 NOT NULL,
  CONSTRAINT PK_PORTAL_RESULTADOS PRIMARY KEY (ID),
  CONSTRAINT UK_PORTAL_RESULTADOS UNIQUE (EMPRESA_ID, CONSULTA_ID, TIPO),
  CONSTRAINT CK_PORTAL_RESULT_STATUS CHECK (STATUS IN ('sucesso', 'nada_consta'))
);

CREATE INDEX IX_PORTAL_RESULT_DATA ON PORTAL_RESULTADOS (EMPRESA_ID, CONSULTADO_EM);
CREATE INDEX IX_PORTAL_RESULT_DOC ON PORTAL_RESULTADOS (EMPRESA_ID, DOCUMENTO);

-- 2. Consumo mensal por tipo de consulta, versao da configuracao e fornecedor.
-- Cada linha guarda o total atual do grupo. Reenviar o mesmo total nao soma novamente.
-- CUSTO_FORNECEDOR esta em centavos, com ate quatro casas decimais.
CREATE TABLE PORTAL_CONSUMO_MENSAL (
  EMPRESA_ID          VARCHAR(80) CHARACTER SET UTF8 NOT NULL,
  MES                 VARCHAR(7) CHARACTER SET ASCII NOT NULL,
  TIPO                VARCHAR(50) CHARACTER SET ASCII NOT NULL,
  VERSAO_CONFIG       BIGINT NOT NULL,
  FORNECEDOR          VARCHAR(50) CHARACTER SET ASCII NOT NULL,
  QUANTIDADE          BIGINT DEFAULT 0 NOT NULL,
  FRANQUIA            BIGINT DEFAULT 0 NOT NULL,
  QTD_ESTORNADA       BIGINT DEFAULT 0 NOT NULL,
  QTD_CACHE           BIGINT DEFAULT 0 NOT NULL,
  QTD_FALHAS          BIGINT DEFAULT 0 NOT NULL,
  VALOR_CLIENTE       BIGINT DEFAULT 0 NOT NULL,
  VALOR_ESTORNADO     BIGINT DEFAULT 0 NOT NULL,
  CUSTO_FORNECEDOR    NUMERIC(18,4) DEFAULT 0 NOT NULL,
  REVISAO             BIGINT NOT NULL,
  ATUALIZADO_EM       VARCHAR(24) CHARACTER SET ASCII NOT NULL,
  CONSTRAINT PK_PORTAL_CONSUMO PRIMARY KEY (EMPRESA_ID, MES, TIPO, VERSAO_CONFIG, FORNECEDOR),
  CONSTRAINT CK_PORTAL_CONSUMO_VALORES CHECK (
    QUANTIDADE >= 0 AND FRANQUIA >= 0 AND QTD_ESTORNADA >= 0 AND
    QTD_CACHE >= 0 AND QTD_FALHAS >= 0 AND VALOR_CLIENTE >= 0 AND
    VALOR_ESTORNADO >= 0 AND CUSTO_FORNECEDOR >= 0 AND REVISAO > 0
  )
);

-- 2.1. Historico de cada orcamento, consulta e estorno, com a versao da configuracao.
-- Inclui consultas que reutilizaram resultados ou que falharam.
-- DADOS contem JSON legivel em UTF-8.
CREATE TABLE PORTAL_VERSOES (
  ID               VARCHAR(64) CHARACTER SET ASCII NOT NULL,
  EMPRESA_ID       VARCHAR(80) CHARACTER SET UTF8 NOT NULL,
  TIPO             VARCHAR(20) CHARACTER SET ASCII NOT NULL,
  ORCAMENTO_ID     VARCHAR(36) CHARACTER SET ASCII NOT NULL,
  CONSULTA_ID      VARCHAR(36) CHARACTER SET ASCII,
  VERSAO_CONFIG    BIGINT NOT NULL,
  CRIADO_EM        VARCHAR(24) CHARACTER SET ASCII NOT NULL,
  DADOS            BLOB SUB_TYPE TEXT CHARACTER SET UTF8 NOT NULL,
  CONSTRAINT PK_PORTAL_VERSOES PRIMARY KEY (ID),
  CONSTRAINT CK_PORTAL_VERSOES_TIPO CHECK (TIPO IN ('orcamento', 'consulta', 'estorno'))
);
CREATE INDEX IX_PORTAL_VERSOES_CONSULTA ON PORTAL_VERSOES (EMPRESA_ID, CONSULTA_ID);

COMMIT;

-- 3. Usuario separado para gravacao.
CREATE USER PORTAL_RW PASSWORD 'TROQUE_POR_SENHA_FORTE';
COMMIT;

-- 4. Permissoes.
-- O usuario de leitura recebe somente SELECT.
GRANT SELECT ON PORTAL_RESULTADOS TO PORTAL_RO;
GRANT SELECT ON PORTAL_CONSUMO_MENSAL TO PORTAL_RO;
GRANT SELECT ON PORTAL_VERSOES TO PORTAL_RO;

-- O usuario de gravacao verifica a instalacao, sem receber permissao de escrita nela.
GRANT SELECT ON PORTAL_INSTALACAO TO PORTAL_RW;

-- Resultados e historico: somente leitura e insercao.
GRANT SELECT, INSERT ON PORTAL_RESULTADOS TO PORTAL_RW;

GRANT SELECT, INSERT ON PORTAL_VERSOES TO PORTAL_RW;

-- Consumo mensal: insercao e atualizacao dos totais.
GRANT SELECT, INSERT, UPDATE ON PORTAL_CONSUMO_MENSAL TO PORTAL_RW;

COMMIT;

-- 5. Conferencia das permissoes das novas tabelas.
SELECT TRIM(RDB$USER) AS USUARIO, TRIM(RDB$RELATION_NAME) AS TABELA,
       TRIM(RDB$PRIVILEGE) AS PERMISSAO
FROM RDB$USER_PRIVILEGES
WHERE RDB$RELATION_NAME IN ('PORTAL_RESULTADOS', 'PORTAL_CONSUMO_MENSAL', 'PORTAL_VERSOES')
  AND RDB$USER IN ('PORTAL_RO', 'PORTAL_RW', 'PUBLIC')
ORDER BY 1, 2, 3;

COMMIT;

/*
6. COMANDOS PARAMETRIZADOS USADOS PELO PORTAL

Os comandos abaixo estao comentados para que este arquivo possa ser executado
de uma so vez. Cada ? e um parametro posicional enviado pelo driver.
Nao concatene valores no SQL. Execute os comandos de uma mesma consulta
em uma unica transacao com PORTAL_RW e confirme com COMMIT.
Em caso de erro, execute ROLLBACK.

6.1. Inserir resultado:
INSERT INTO PORTAL_RESULTADOS (
  ID, EMPRESA_ID, CONSULTA_ID, TIPO, CADASTRO_FONTE, CADASTRO_NUMERO,
  CADASTRO_FILIAL, DOCUMENTO, NOME, FORNECEDOR, STATUS, VERSAO_CONFIG,
  CONSULTADO_EM, RESULTADO
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

Parametros:
  1 ID; 2 EMPRESA_ID; 3 CONSULTA_ID; 4 TIPO; 5 CADASTRO_FONTE;
  6 CADASTRO_NUMERO; 7 CADASTRO_FILIAL; 8 DOCUMENTO; 9 NOME;
  10 FORNECEDOR; 11 STATUS; 12 VERSAO_CONFIG; 13 CONSULTADO_EM;
  14 RESULTADO (JSON legivel).

O portal verifica antes se o resultado existe, para nao duplicar uma repeticao.

6.2. Inserir consumo mensal:
INSERT INTO PORTAL_CONSUMO_MENSAL (
  EMPRESA_ID, MES, TIPO, VERSAO_CONFIG, FORNECEDOR,
  QUANTIDADE, FRANQUIA, QTD_ESTORNADA, QTD_CACHE, QTD_FALHAS,
  VALOR_CLIENTE, VALOR_ESTORNADO, CUSTO_FORNECEDOR, REVISAO, ATUALIZADO_EM
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

6.3. Atualizar consumo mensal com o total recalculado:
UPDATE PORTAL_CONSUMO_MENSAL SET
  QUANTIDADE = ?, FRANQUIA = ?, QTD_ESTORNADA = ?, QTD_CACHE = ?,
  QTD_FALHAS = ?, VALOR_CLIENTE = ?, VALOR_ESTORNADO = ?,
  CUSTO_FORNECEDOR = ?, REVISAO = ?, ATUALIZADO_EM = ?
WHERE EMPRESA_ID = ? AND MES = ? AND TIPO = ?
  AND VERSAO_CONFIG = ? AND FORNECEDOR = ? AND REVISAO < ?;

6.4. Ler resultados com PORTAL_RO:
SELECT ID, RESULTADO FROM PORTAL_RESULTADOS
WHERE EMPRESA_ID = ? AND ID = ?;

6.5. Ler consumo mensal com PORTAL_RO:
SELECT TIPO, VERSAO_CONFIG, FORNECEDOR, QUANTIDADE, FRANQUIA,
       QTD_ESTORNADA, QTD_CACHE, QTD_FALHAS, VALOR_CLIENTE,
       VALOR_ESTORNADO, CUSTO_FORNECEDOR, REVISAO
FROM PORTAL_CONSUMO_MENSAL
WHERE EMPRESA_ID = ? AND MES = ?
ORDER BY TIPO, VERSAO_CONFIG, FORNECEDOR;

6.6. Inserir o historico do orcamento, da consulta ou do estorno:
INSERT INTO PORTAL_VERSOES (
  ID, EMPRESA_ID, TIPO, ORCAMENTO_ID, CONSULTA_ID,
  VERSAO_CONFIG, CRIADO_EM, DADOS
) VALUES (?, ?, ?, ?, ?, ?, ?, ?);

Parametros:
  1 ID; 2 EMPRESA_ID; 3 TIPO ('orcamento', 'consulta' ou 'estorno');
  4 ORCAMENTO_ID; 5 CONSULTA_ID (NULL para orcamento); 6 VERSAO_CONFIG;
  7 CRIADO_EM; 8 DADOS (JSON legivel).

7. CONSULTAS PARA A ACESYS VALIDAR OS DADOS
Substitua os valores entre aspas. Use uma conexao UTF-8.
O JSON de RESULTADO contem os campos dados, fonte, atualizado_na_fonte_em,
atualidade, fornecedor, consultado_em e simulado, quando informados.

7.1. Resultados de um CPF ou CNPJ, sem pontuacao:
SELECT TIPO, CONSULTADO_EM, DOCUMENTO, NOME, FORNECEDOR, STATUS,
       VERSAO_CONFIG, RESULTADO
FROM PORTAL_RESULTADOS
WHERE EMPRESA_ID = 'empresa-exemplo' AND DOCUMENTO = '11222333000181'
ORDER BY CONSULTADO_EM DESC;

7.2. Historico de uma consulta, incluindo reutilizacao de resultados e estornos:
SELECT TIPO, CRIADO_EM, VERSAO_CONFIG, DADOS
FROM PORTAL_VERSOES
WHERE EMPRESA_ID = 'empresa-exemplo' AND CONSULTA_ID = 'ID-DA-CONSULTA'
ORDER BY CRIADO_EM;

7.3. Consumo mensal por tipo:
SELECT MES, TIPO,
       SUM(QUANTIDADE) AS CONSULTAS_PAGAS,
       SUM(FRANQUIA) AS FRANQUIA,
       SUM(QTD_CACHE) AS REUTILIZADAS,
       SUM(QTD_FALHAS) AS FALHAS,
       SUM(QTD_ESTORNADA) AS ESTORNADAS,
       SUM(VALOR_CLIENTE) AS VALOR_CLIENTE_CENTAVOS,
       SUM(VALOR_ESTORNADO) AS VALOR_ESTORNADO_CENTAVOS
FROM PORTAL_CONSUMO_MENSAL
WHERE EMPRESA_ID = 'empresa-exemplo' AND MES = '2027-03'
GROUP BY MES, TIPO
ORDER BY TIPO;

7.4. Para permitir que outro usuario existente da Acesys leia estes dados:
GRANT SELECT ON PORTAL_RESULTADOS TO USUARIO_ACESYS;
GRANT SELECT ON PORTAL_VERSOES TO USUARIO_ACESYS;
GRANT SELECT ON PORTAL_CONSUMO_MENSAL TO USUARIO_ACESYS;
COMMIT;

8. Revogacao, somente se for necessario desativar a gravacao:
REVOKE ALL ON PORTAL_VERSOES FROM PORTAL_RW;
REVOKE ALL ON PORTAL_RESULTADOS FROM PORTAL_RW;
REVOKE ALL ON PORTAL_CONSUMO_MENSAL FROM PORTAL_RW;
REVOKE SELECT ON PORTAL_INSTALACAO FROM PORTAL_RW;
COMMIT;
*/
