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
