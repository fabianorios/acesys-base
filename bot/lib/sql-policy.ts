/**
 * SQL side-effect gates for Firebird tools.
 *
 * Playground HITL (`needsApproval`) is opt-in via env. Read-only validation,
 * row caps, and query timeout stay on regardless of approval.
 *
 * Write path (`fb_execute`) is opt-in via ACESYS_SQL_ALLOW_WRITE (default false).
 * Admin DDL (DROP DATABASE, USER, GRANT/REVOKE, …) needs ACESYS_SQL_ALLOW_ADMIN.
 */

function envFlag(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue = false,
): boolean {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return defaultValue;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** True when playground/host must park fb_* SQL calls until a human approves. */
export function sqlRequireApproval(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return envFlag(env, "ACESYS_SQL_REQUIRE_APPROVAL", false);
}

/**
 * Opt-in write SQL via `fb_execute`. Default false keeps the agent read-only.
 */
export function sqlAllowWrite(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return envFlag(env, "ACESYS_SQL_ALLOW_WRITE", false);
}

/**
 * HITL only for write (`fb_execute`). Also honors the global
 * ACESYS_SQL_REQUIRE_APPROVAL flag.
 */
export function sqlWriteRequireApproval(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    sqlRequireApproval(env) ||
    envFlag(env, "ACESYS_SQL_WRITE_REQUIRE_APPROVAL", false)
  );
}

/**
 * Allow admin DDL/DCL that stays blocked even with write enabled
 * (DROP DATABASE, USER, GRANT/REVOKE, CREATE DATABASE, CONNECT).
 */
export function sqlAllowAdmin(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return envFlag(env, "ACESYS_SQL_ALLOW_ADMIN", false);
}

/** Query timeout in ms (default 30s). Used by `query()` / `executeWrite()` in fb.ts. */
export function sqlTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ACESYS_SQL_TIMEOUT_MS?.trim();
  if (!raw) return 30_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1_000) return 30_000;
  return Math.min(Math.floor(n), 300_000);
}

const WRITE =
  /^\s*(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|RECREATE|EXECUTE\s+BLOCK|EXECUTE\s+PROCEDURE|GRANT|REVOKE|SET\s+GENERATOR|SET\s+STATISTICS)\b/i;

/** Positive allowlist: SELECT / WITH…SELECT (Firebird read path). */
const READ_OK = /^\s*(WITH\b[\s\S]*?\bSELECT\b|SELECT\b)/i;

/** Statements that require ACESYS_SQL_ALLOW_ADMIN=true even when write is on. */
const ADMIN =
  /^\s*(DROP\s+DATABASE|CREATE\s+DATABASE|CONNECT\b|CREATE\s+USER|ALTER\s+USER|DROP\s+USER|GRANT\b|REVOKE\b)\b/i;

export type SqlCheck =
  | { ok: true }
  | { ok: false; error: string };

export type ReadOnlyCheck = SqlCheck;

/**
 * Strip Firebird comments and string literals so `;` and keyword checks
 * ignore content inside quotes / comments.
 */
export function stripSqlNoise(sql: string): string {
  let out = "";
  let i = 0;
  const s = sql;
  while (i < s.length) {
    const c = s[i];
    const n = s[i + 1];
    if (c === "-" && n === "-") {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (c === "'") {
      i++;
      while (i < s.length) {
        if (s[i] === "'" && s[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (s[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      out += "''";
      continue;
    }
    if (c === '"') {
      i++;
      while (i < s.length) {
        if (s[i] === '"' && s[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (s[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      out += '""';
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * One statement per call: optional trailing `;` only. Blocks batches.
 */
export function assertSingleStatement(sql: string): SqlCheck {
  const text = sql.trim();
  if (!text) {
    return { ok: false, error: "Empty SQL is not allowed." };
  }
  const stripped = stripSqlNoise(text).trim();
  const withoutTrailing = stripped.replace(/;+\s*$/, "");
  if (withoutTrailing.includes(";")) {
    return {
      ok: false,
      error:
        "Multiple SQL statements are not allowed (found ';'). Send one statement per call.",
    };
  }
  return { ok: true };
}

/**
 * Block DML/DDL and require a SELECT (or WITH…SELECT) shape.
 * Does not replace a SELECT-only Firebird user — that remains the DB-side guard.
 */
export function assertReadOnlySql(sql: string): ReadOnlyCheck {
  const text = sql.trim();
  if (!text) {
    return { ok: false, error: "Empty SQL is not allowed." };
  }
  const multi = assertSingleStatement(text);
  if (!multi.ok) return multi;
  if (WRITE.test(text)) {
    return {
      ok: false,
      error:
        "Write/DDL SQL is blocked in fb_query. Only SELECT (or WITH…SELECT) is allowed. Use fb_execute when ACESYS_SQL_ALLOW_WRITE=true and the user asked for a write.",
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

/**
 * Validate a write/DDL statement for `fb_execute`.
 * Caller must also check `sqlAllowWrite()` before running.
 */
export function assertWriteSql(
  sql: string,
  env: NodeJS.ProcessEnv = process.env,
): SqlCheck {
  const text = sql.trim();
  if (!text) {
    return { ok: false, error: "Empty SQL is not allowed." };
  }
  const multi = assertSingleStatement(text);
  if (!multi.ok) return multi;

  if (READ_OK.test(text) && !WRITE.test(text)) {
    return {
      ok: false,
      error:
        "fb_execute is for write/DDL/EXECUTE only. Use fb_query for SELECT / WITH…SELECT.",
    };
  }

  if (!WRITE.test(text)) {
    return {
      ok: false,
      error:
        "Unsupported statement for fb_execute. Allowed: INSERT, UPDATE, DELETE, MERGE, DDL, EXECUTE BLOCK/PROCEDURE, SET GENERATOR/STATISTICS.",
    };
  }

  if (ADMIN.test(text) && !sqlAllowAdmin(env)) {
    return {
      ok: false,
      error:
        "Admin SQL is blocked (DROP/CREATE DATABASE, CONNECT, CREATE/ALTER/DROP USER, GRANT/REVOKE). Set ACESYS_SQL_ALLOW_ADMIN=true only if you intentionally need it.",
    };
  }

  return { ok: true };
}
