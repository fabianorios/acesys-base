import { z } from "zod";
import { defineTool, type ToolResultValue } from "@grok/agent-sdk";
import { appendSqlAudit } from "../lib/sql-audit";
import { executeWrite, loadConfig } from "../lib/fb";
import {
  assertWriteSql,
  sqlAllowWrite,
  sqlWriteRequireApproval,
} from "../lib/sql-policy";

export default defineTool({
  description:
    "Run one write/DDL/EXECUTE SQL statement against Firebird when ACESYS_SQL_ALLOW_WRITE=true. One statement per call (no multi-';). Commits on success. Prefer only when the user explicitly asked to change data/schema. Show the SQL before calling. Blocked when write is off.",
  execution: "server",
  effect: "write",
  needsApproval: (_input) => sqlWriteRequireApproval(),
  dryRunResult: () => ({
    ok: false as const,
    error: "Dry-run: fb_execute was not run (no DB write).",
  }),
  inputSchema: z.object({
    sql: z.string().min(1),
  }),
  async execute(input, ctx) {
    if (!sqlAllowWrite()) {
      return {
        ok: false as const,
        error:
          "Write SQL is disabled. Set ACESYS_SQL_ALLOW_WRITE=true (and use a Firebird user with write grants, not acesys_ro) to enable fb_execute.",
      };
    }

    const config = await loadConfig(ctx);
    if (!config) {
      return { ok: false as const, error: "Not connected. Call fb_connect first." };
    }

    const gate = assertWriteSql(input.sql);
    if (!gate.ok) {
      await appendSqlAudit({
        at: new Date().toISOString(),
        fbUser: config.user,
        sql: input.sql,
        ok: false,
        error: gate.error,
      });
      return { ok: false as const, error: gate.error };
    }

    const started = Date.now();
    try {
      const result = await executeWrite(config, input.sql);
      const durationMs = Date.now() - started;
      await appendSqlAudit({
        at: new Date().toISOString(),
        fbUser: config.user,
        sql: input.sql,
        ok: true,
        affectedRows: result.affectedRows ?? undefined,
        durationMs,
      });
      return {
        ok: true as const,
        affectedRows: result.affectedRows,
        rows: (result.rows ?? null) as ToolResultValue[] | null,
        committed: true as const,
        durationMs,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await appendSqlAudit({
        at: new Date().toISOString(),
        fbUser: config.user,
        sql: input.sql,
        ok: false,
        error: message,
        durationMs: Date.now() - started,
      });
      return { ok: false as const, error: message };
    }
  },
});
