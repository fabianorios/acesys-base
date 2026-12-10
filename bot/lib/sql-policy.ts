/**
 * SQL side-effect gates for Firebird tools.
 *
 * Playground HITL (`needsApproval`) is opt-in via env. Read-only validation,
 * row caps, and query timeout stay on regardless of approval.
 */

/** True when playground/host must park fb_* SQL calls until a human approves. */
export function sqlRequireApproval(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = (env.ACESYS_SQL_REQUIRE_APPROVAL ?? "false").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/** Query timeout in ms (default 30s). Used by `query()` in fb.ts. */
export function sqlTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ACESYS_SQL_TIMEOUT_MS?.trim();
  if (!raw) return 30_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1_000) return 30_000;
  return Math.min(Math.floor(n), 300_000);
}

const WRITE =
  /^\s*(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|RECREATE|EXECUTE\s+BLOCK|GRANT|REVOKE|SET\s+GENERATOR|SET\s+STATISTICS)\b/i;

/** Positive allowlist: SELECT / WITH…SELECT (Firebird read path). */
const READ_OK = /^\s*(WITH\b[\s\S]*?\bSELECT\b|SELECT\b)/i;

export type ReadOnlyCheck =
  | { ok: true }
  | { ok: false; error: string };

/**
 * Block DML/DDL and require a SELECT (or WITH…SELECT) shape.
 * Does not replace a SELECT-only Firebird user — that remains the DB-side guard.
 */
export function assertReadOnlySql(sql: string): ReadOnlyCheck {
  const text = sql.trim();
  if (!text) {
    return { ok: false, error: "Empty SQL is not allowed." };
  }
  if (WRITE.test(text)) {
    return {
      ok: false,
      error:
        "Write/DDL SQL is blocked in fb_query. Only SELECT (or WITH…SELECT) is allowed.",
    };
  }
  if (!READ_OK.test(text)) {
    return {
      ok: false,
      error:
        "Only read-only SELECT / WITH…SELECT is allowed in fb_query (no DML/DDL).",
    };
  }
  return { ok: true };
}
