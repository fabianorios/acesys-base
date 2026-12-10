/**
 * Append-only audit trail for fb_execute writes.
 * Default path: logs/sql-audit.log (rotates by size). Never logs FB passwords.
 */
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
const KEEP_ROTATED = 3;

export type SqlAuditEntry = {
  at: string;
  fbUser: string;
  sql: string;
  ok: boolean;
  affectedRows?: number;
  error?: string;
  durationMs?: number;
};

/** Redact password-like tokens from SQL text before logging. */
export function redactSqlForAudit(sql: string): string {
  return sql
    .replace(
      /\b(PASSWORD\s+)\S+/gi,
      "$1***",
    )
    .replace(
      /\b(PASS(WORD)?\s*=\s*)('[^']*'|"[^"]*"|\S+)/gi,
      "$1***",
    );
}

export function auditLogPath(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const custom = env.ACESYS_SQL_AUDIT_LOG?.trim();
  if (custom) return custom;
  return join(cwd, "logs", "sql-audit.log");
}

async function rotateIfNeeded(
  path: string,
  maxBytes: number,
): Promise<void> {
  let size = 0;
  try {
    size = (await stat(path)).size;
  } catch {
    return;
  }
  if (size < maxBytes) return;

  for (let i = KEEP_ROTATED; i >= 1; i--) {
    const from = i === 1 ? path : `${path}.${i - 1}`;
    const to = `${path}.${i}`;
    try {
      await rename(from, to);
    } catch {
      // missing slot is fine
    }
  }
}

/**
 * Append one NDJSON line. Best-effort: failures are swallowed so audit
 * never blocks the SQL result returned to the model.
 */
export async function appendSqlAudit(
  entry: SqlAuditEntry,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    const path = auditLogPath(env);
    const maxRaw = env.ACESYS_SQL_AUDIT_MAX_BYTES?.trim();
    const maxBytes =
      maxRaw && Number.isFinite(Number(maxRaw)) && Number(maxRaw) >= 64_000
        ? Math.floor(Number(maxRaw))
        : DEFAULT_MAX_BYTES;

    await mkdir(dirname(path), { recursive: true });
    await rotateIfNeeded(path, maxBytes);

    const line = JSON.stringify({
      at: entry.at,
      fbUser: entry.fbUser,
      sql: redactSqlForAudit(entry.sql),
      ok: entry.ok,
      ...(entry.affectedRows !== undefined
        ? { affectedRows: entry.affectedRows }
        : {}),
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.durationMs !== undefined
        ? { durationMs: entry.durationMs }
        : {}),
    });
    await appendFile(path, `${line}\n`, "utf8");
  } catch {
    // ignore audit I/O errors
  }
}
