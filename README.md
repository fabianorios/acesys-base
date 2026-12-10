# acesys-base

## Ops model (v2 preferred)

Run Agent SDK + playground + Cursor API key on the **Contabo VPS**. The client only opens an outbound SSH reverse tunnel to Firebird (`ops/tunnel/`). No Cursor key / MCP / playground on client disk for field use.

- Architecture: [`docs/acesys-v2-tunnel-architecture.md`](docs/acesys-v2-tunnel-architecture.md)
- Firebird checklist: [`docs/acesys-v2-firebird-checklist.md`](docs/acesys-v2-firebird-checklist.md)
- VPS bootstrap: `ops/vps/bootstrap-acesys.sh`

Local Windows Setup (v1) remains optional fallback — see open PR #1 packaging.

## Local / lab setup (developer machine or VPS)

1. Copy this folder (or clone) where you will run the agent.
2. Double-click **`setup.bat`** on Windows (npm + firebird + validate), or `npm install` + `agent-sdk validate --dir .` on Linux (VPS).
3. Copy `env.example` → `.env` and set Firebird (on VPS with tunnel: port `13050`, user RO).

### SQL tools (approval + safety)

- By default **`ACESYS_SQL_REQUIRE_APPROVAL=false`**: `fb_query` / `fb_list_tables` / `fb_describe_table` run without a playground Approve click (local v1 and VPS v2).
- To bring HITL back: set `ACESYS_SQL_REQUIRE_APPROVAL=true` in `.env` and restart the agent.
- Independent of approval, host code still enforces **read-only SQL** on `fb_query` (SELECT / WITH…SELECT only; DML/DDL blocked), **row cap** (`maxRows` ≤ 500), and **query timeout** (`ACESYS_SQL_TIMEOUT_MS`, default 30s). Prefer the Firebird **SELECT-only** user (`acesys_ro`).

#### Optional write SQL (`fb_execute`)

- Default **`ACESYS_SQL_ALLOW_WRITE=false`**: agent stays read-only; `fb_execute` refuses writes.
- To enable writes: set `ACESYS_SQL_ALLOW_WRITE=true`, restart, and connect with a Firebird user that has **write** grants (not `acesys_ro`). Prefer a **dedicated write user** and a **backup** before running DML/DDL.
- `fb_query` stays read-only. `fb_execute` runs **one** statement per call (no `;` batches), commits on success, returns `affectedRows` when available, and keeps the same timeout.
- HITL for writes only: `ACESYS_SQL_WRITE_REQUIRE_APPROVAL=true` (or the global approval flag).
- Admin still blocked unless `ACESYS_SQL_ALLOW_ADMIN=true`: `DROP`/`CREATE DATABASE`, `CONNECT`, `CREATE`/`ALTER`/`DROP USER`, `GRANT`/`REVOKE`.
- Audit trail (no passwords): each write attempt is appended as NDJSON to `logs/sql-audit.log` (rotates by size; override with `ACESYS_SQL_AUDIT_LOG`).

## Every day you use the agent (local lab)

Double-click **`start.bat`** → open `http://127.0.0.1:3000/playground`.

On the VPS, protect playground/MCP (Nginx bearer and/or loopback+VPN); do not expose unauthenticated.

No re-init. No manual `npx` chain unless you change code.
