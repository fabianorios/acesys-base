/**
 * Deterministic checks for sql-policy (no Firebird). Run:
 *   npx --yes tsx bot/lib/sql-policy.selftest.ts
 */
import {
  assertReadOnlySql,
  sqlRequireApproval,
  sqlTimeoutMs,
} from "./sql-policy";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

assert(sqlRequireApproval({}) === false, "default approval off");
assert(sqlRequireApproval({ ACESYS_SQL_REQUIRE_APPROVAL: "false" }) === false, "false");
assert(sqlRequireApproval({ ACESYS_SQL_REQUIRE_APPROVAL: "true" }) === true, "true");
assert(sqlRequireApproval({ ACESYS_SQL_REQUIRE_APPROVAL: "1" }) === true, "1");
assert(sqlRequireApproval({ ACESYS_SQL_REQUIRE_APPROVAL: "yes" }) === true, "yes");

assert(sqlTimeoutMs({}) === 30_000, "default timeout");
assert(sqlTimeoutMs({ ACESYS_SQL_TIMEOUT_MS: "5000" }) === 5_000, "custom timeout");
assert(sqlTimeoutMs({ ACESYS_SQL_TIMEOUT_MS: "100" }) === 30_000, "too small → default");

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

console.log("sql-policy.selftest: ok");
