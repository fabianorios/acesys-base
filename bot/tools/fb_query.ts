import { z } from "zod";
import { defineTool, type ToolResultValue } from "@grok/agent-sdk";
import { loadConfig, query } from "../lib/fb";
import { assertReadOnlySql, sqlRequireApproval } from "../lib/sql-policy";

export default defineTool({
  description:
    "Run a read-only SQL statement (SELECT / WITH…SELECT) against the connected Firebird database. Caps rows. Runs without playground approval unless ACESYS_SQL_REQUIRE_APPROVAL=true.",
  execution: "server",
  effect: "read",
  // Opt-in HITL: default false so the operator can iterate SQL without Approve clicks.
  needsApproval: (_input) => sqlRequireApproval(),
  inputSchema: z.object({
    sql: z.string().min(1),
    maxRows: z.number().int().min(1).max(500).default(50),
  }),
  async execute(input, ctx) {
    const config = await loadConfig(ctx);
    if (!config) {
      return { ok: false as const, error: "Not connected. Call fb_connect first." };
    }
    const gate = assertReadOnlySql(input.sql);
    if (!gate.ok) {
      return { ok: false as const, error: gate.error };
    }
    const rows = await query(config, input.sql);
    const capped = rows.slice(0, input.maxRows);
    return {
      ok: true as const,
      rowCount: capped.length,
      truncated: rows.length > capped.length,
      rows: capped as ToolResultValue[],
    };
  },
});
