/**
 * Deterministic checks for sql-policy (no Firebird). Run:
 *   npm run test:sql-policy
 */
import { redactSqlForAudit } from "./sql-audit";
import {
  assertReadOnlySql,
  assertSingleStatement,
  assertWriteSql,
  sqlAllowAdmin,
  sqlAllowWrite,
  sqlRequireApproval,
  sqlTimeoutMs,
  sqlWriteRequireApproval,
} from "./sql-policy";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

// --- flags ---
assert(sqlRequireApproval({}) === false, "default approval off");
assert(sqlRequireApproval({ ACESYS_SQL_REQUIRE_APPROVAL: "false" }) === false, "false");
assert(sqlRequireApproval({ ACESYS_SQL_REQUIRE_APPROVAL: "true" }) === true, "true");
assert(sqlRequireApproval({ ACESYS_SQL_REQUIRE_APPROVAL: "1" }) === true, "1");
assert(sqlRequireApproval({ ACESYS_SQL_REQUIRE_APPROVAL: "yes" }) === true, "yes");

assert(sqlAllowWrite({}) === false, "write default off");
assert(sqlAllowWrite({ ACESYS_SQL_ALLOW_WRITE: "true" }) === true, "write on");
assert(sqlAllowWrite({ ACESYS_SQL_ALLOW_WRITE: "0" }) === false, "write 0");

assert(sqlAllowAdmin({}) === false, "admin default off");
assert(sqlAllowAdmin({ ACESYS_SQL_ALLOW_ADMIN: "yes" }) === true, "admin on");

assert(sqlWriteRequireApproval({}) === false, "write approval default off");
assert(
  sqlWriteRequireApproval({ ACESYS_SQL_WRITE_REQUIRE_APPROVAL: "true" }) === true,
  "write approval on",
);
assert(
  sqlWriteRequireApproval({ ACESYS_SQL_REQUIRE_APPROVAL: "true" }) === true,
  "global approval covers write",
);

assert(sqlTimeoutMs({}) === 30_000, "default timeout");
assert(sqlTimeoutMs({ ACESYS_SQL_TIMEOUT_MS: "5000" }) === 5_000, "custom timeout");
assert(sqlTimeoutMs({ ACESYS_SQL_TIMEOUT_MS: "100" }) === 30_000, "too small → default");

// --- read-only ---
assert(assertReadOnlySql("SELECT 1 FROM RDB$DATABASE").ok, "select ok");
assert(
  assertReadOnlySql("  with x as (select 1 as n from rdb$database) select * from x").ok,
  "with ok",
);
assert(!assertReadOnlySql("DELETE FROM T").ok, "delete blocked");
assert(!assertReadOnlySql("INSERT INTO T VALUES (1)").ok, "insert blocked");
assert(!assertReadOnlySql("EXECUTE BLOCK AS BEGIN END").ok, "execute block blocked");
assert(!assertReadOnlySql("DROP TABLE T").ok, "drop blocked");
assert(!assertReadOnlySql("UPDATE T SET A=1").ok, "update blocked");
assert(!assertReadOnlySql("").ok, "empty blocked");
assert(!assertReadOnlySql("SHOW TABLES").ok, "non-select blocked");
assert(
  !assertReadOnlySql("SELECT 1 FROM RDB$DATABASE; SELECT 2 FROM RDB$DATABASE").ok,
  "multi select blocked",
);

// --- single statement ---
assert(assertSingleStatement("UPDATE T SET A=1").ok, "single ok");
assert(assertSingleStatement("UPDATE T SET A=1;").ok, "trailing semi ok");
assert(
  !assertSingleStatement("UPDATE T SET A=1; DELETE FROM T").ok,
  "batch blocked",
);
assert(
  assertSingleStatement("UPDATE T SET A='x;y' WHERE 1=1").ok,
  "semi in string ok",
);

// --- write allow / block ---
assert(assertWriteSql("INSERT INTO T (A) VALUES (1)").ok, "insert ok");
assert(assertWriteSql("UPDATE T SET A=1 WHERE ID=2").ok, "update ok");
assert(assertWriteSql("DELETE FROM T WHERE ID=1").ok, "delete ok");
assert(assertWriteSql("MERGE INTO T USING S ON 1=1 WHEN MATCHED THEN UPDATE SET A=1").ok, "merge ok");
assert(assertWriteSql("CREATE TABLE T (ID INT)").ok, "create table ok");
assert(assertWriteSql("ALTER TABLE T ADD B INT").ok, "alter table ok");
assert(assertWriteSql("DROP TABLE T").ok, "drop table ok");
assert(assertWriteSql("EXECUTE BLOCK AS BEGIN END").ok, "execute block ok");
assert(assertWriteSql("EXECUTE PROCEDURE SP_FOO").ok, "execute procedure ok");
assert(assertWriteSql("SET GENERATOR G TO 1").ok, "set generator ok");

assert(!assertWriteSql("SELECT 1 FROM RDB$DATABASE").ok, "select not for execute");
assert(!assertWriteSql("INSERT INTO T VALUES (1); DELETE FROM T").ok, "write batch blocked");
assert(!assertWriteSql("").ok, "empty write blocked");
assert(!assertWriteSql("SHOW TABLES").ok, "show blocked");

assert(!assertWriteSql("DROP DATABASE").ok, "drop database blocked");
assert(!assertWriteSql("CREATE DATABASE 'x.fdb'").ok, "create database blocked");
assert(!assertWriteSql("CONNECT 'x.fdb'").ok, "connect blocked");
assert(!assertWriteSql("CREATE USER bob PASSWORD 'x'").ok, "create user blocked");
assert(!assertWriteSql("ALTER USER bob PASSWORD 'y'").ok, "alter user blocked");
assert(!assertWriteSql("DROP USER bob").ok, "drop user blocked");
assert(!assertWriteSql("GRANT SELECT ON T TO bob").ok, "grant blocked");
assert(!assertWriteSql("REVOKE ALL ON T FROM bob").ok, "revoke blocked");

assert(
  assertWriteSql("DROP DATABASE", { ACESYS_SQL_ALLOW_ADMIN: "true" }).ok,
  "drop database with admin",
);
assert(
  assertWriteSql("GRANT SELECT ON T TO bob", { ACESYS_SQL_ALLOW_ADMIN: "true" }).ok,
  "grant with admin",
);

// --- audit redaction ---
assert(
  !redactSqlForAudit("CREATE USER u PASSWORD secret").includes("secret"),
  "password redacted",
);
assert(
  redactSqlForAudit("UPDATE T SET A=1").includes("UPDATE T SET A=1"),
  "normal sql kept",
);

console.log("sql-policy.selftest: ok");
