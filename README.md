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
- Independent of approval, host code still enforces **read-only SQL** (SELECT / WITH…SELECT only; DML/DDL blocked), **row cap** (`maxRows` ≤ 500), and **query timeout** (`ACESYS_SQL_TIMEOUT_MS`, default 30s). Prefer the Firebird **SELECT-only** user (`acesys_ro`).

## Every day you use the agent (local lab)

Double-click **`start.bat`** (or `serve.bat` / `serve.cmd`) → open `http://127.0.0.1:3000/playground`.

On the VPS, protect playground/MCP (Nginx bearer and/or loopback+VPN); do not expose unauthenticated.

No re-init. No manual `npx` chain unless you change code.

### Conferir a versao em execucao

```bat
npm run version
```

Tambem aparece no log de startup do `serve.bat` / `start.bat`. Mostra o commit (`hash data assunto`) e se `HEAD` bate com `origin/main`.

## Atualizar o playground local

Atualizacao completa (git + npm + reinicio do servico Windows `AcesysBase` se instalado):

```bat
update.bat
```

Simular sem alterar nada:

```bat
update.bat /dry-run
```

Log em `logs\update.log`. O script copia a si mesmo para `%TEMP%` antes de rodar (sobrevive se o stash tocar o working tree) e **nao** coloca `update.bat` / `serve.*` / `start.bat` no stash; se o bootstrap tiver staged esses arquivos, faz `git reset -q` neles. O script nao mexe em `.env`, `logs\` nem `.agent-serve\`. Alteracoes locais em arquivos **rastreados** sao guardadas com `git stash` automatico (depois: `git stash list` / `git stash pop`).

### Bootstrap em uma linha (ainda nao tem `update.bat`)

No `cmd` dentro da pasta do clone (qualquer branch local):

```bat
git fetch origin && git checkout origin/main -- update.bat && update.bat
```

Isso puxa so o `update.bat` de `origin/main` e ja roda a atualizacao (faz merge/pull do restante).

### Auto-update ao subir o playground (opcional)

No `.env` (padrao desligado):

```env
ACESYS_AUTO_UPDATE=true
```

Antes de subir, `serve.bat` / `serve.cmd` / `start.bat` rodam `update.bat /auto` (so fetch + pull/merge seguro, com timeout; se offline, sobe mesmo assim). Para npm + reinicio de servico, continue usando `update.bat` completo.

### Agendar no Agendador de Tarefas (Windows)

1. Abra **Agendador de Tarefas** → Criar Tarefa Basica.
2. Disparador: diario (ou ao fazer logon).
3. Acao: Iniciar programa
   - Programa: `C:\acesys-base\update.bat`
   - Iniciar em: `C:\acesys-base`
4. Se o servico `AcesysBase` (NSSM) estiver instalado, marque **Executar com privilegios mais altos** para o reinicio do servico funcionar.

### Voltar atras

```bat
git fetch origin
git log -5 --oneline
git reset --hard <commit>
```

Se o update tiver criado stash das suas edicoes locais:

```bat
git stash list
git stash pop
```

`git reset --hard` descarta mudancas **rastreadas** nao commitadas; `.env` / `logs\` / `.agent-serve\` continuam intactos (ignorados pelo git).
