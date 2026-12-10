import Firebird from "node-firebird";
import type { ToolContext } from "@grok/agent-sdk";
import { sqlTimeoutMs } from "./sql-policy";

export type FbConfig = {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  lowercase_keys?: boolean;
};

export type ExecuteWriteResult = {
  affectedRows: number | null;
  rows: unknown[] | null;
};

const KV_KEY = "acesys.fb.config";

export async function saveConfig(
  ctx: ToolContext,
  config: FbConfig,
): Promise<void> {
  await ctx.host.kv.put(KV_KEY, config);
}

export async function loadConfig(
  ctx: ToolContext,
): Promise<FbConfig | null> {
  const value = await ctx.host.kv.get(KV_KEY);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as FbConfig;
}

function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Firebird ${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function query<T = Record<string, unknown>>(
  config: FbConfig,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const timeoutMs = sqlTimeoutMs();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Firebird query timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finish = (err: Error | null, rows?: T[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(rows ?? []);
    };

    Firebird.attach(config, (err, db) => {
      if (err) {
        finish(err);
        return;
      }
      db.query(sql, params, (qErr, result) => {
        db.detach();
        if (qErr) {
          finish(qErr);
          return;
        }
        finish(null, (result ?? []) as T[]);
      });
    });
  });
}

/**
 * Run one write/DDL statement in an explicit transaction and commit on success.
 * Returns affectedRows when the driver reports them (withMeta).
 */
export async function executeWrite(
  config: FbConfig,
  sql: string,
  params: unknown[] = [],
): Promise<ExecuteWriteResult> {
  const timeoutMs = sqlTimeoutMs();
  return withTimeout(
    (async () => {
      const db = await Firebird.attachAsync(config);
      try {
        const meta = await db.withTransaction(async (tx) => {
          return await tx.executeAsync(sql, params, { withMeta: true });
        });
        const affected =
          meta && typeof meta === "object" && "affectedRows" in meta
            ? Number((meta as { affectedRows: number }).affectedRows)
            : null;
        const rawRows =
          meta && typeof meta === "object" && "rows" in meta
            ? (meta as { rows: unknown }).rows
            : null;
        let rows: unknown[] | null = null;
        if (Array.isArray(rawRows)) rows = rawRows;
        else if (rawRows != null && typeof rawRows === "object") {
          rows = [rawRows];
        }
        return {
          affectedRows: Number.isFinite(affected) ? affected : null,
          rows,
        };
      } finally {
        await new Promise<void>((resolve) => {
          db.detach(() => resolve());
        });
      }
    })(),
    timeoutMs,
    "execute",
  );
}
