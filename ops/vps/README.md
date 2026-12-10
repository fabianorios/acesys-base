# VPS ops stubs (v2)

Templates for running `acesys-base` on Contabo. **No secrets in git.**

| File | Role |
|------|------|
| `bootstrap-acesys.sh` | Clone/pull, `npm install`, seed `.env`; flag `--install-nginx-vhost` |
| `nginx-erpbase.conf` | Vhost HTTPS `erpbase.ahrbrasil.com.br` → `127.0.0.1:3100` |
| `acesys-nginx-http-map.conf` | `map` WebSocket (`$connection_upgrade`) no `http {}` |
| `cloudflare-allow-443.sh` | Gera allow/deny + real_ip Cloudflare (padrão); firewall opcional dry-run |
| `acesys-bearer.*.example` | Templates de bearer (copiar fora do git) |
| `acesys-base.service` | systemd `Restart=always` + hardening |
| `acesys-base.logrotate` | Logs app + `erpbase.*.log` |
| `README-cloudflare.md` | Roteiro PT-BR (DNS/Access = **erpbase**) |
| `nginx-playground.conf.snippet` | Apontador legado → `nginx-erpbase.conf` |

**Hostname público:** `erpbase.ahrbrasil.com.br` (DNS A proxied + app Cloudflare Access).  
Interno: `/opt/acesys-base` (nome do repo/dir não muda). Upstream: **3100** (não 3000).

Also see `../tunnel/` for client SSH `-R` and VPS smoke test.

Architecture: [`docs/acesys-v2-tunnel-architecture.md`](../../docs/acesys-v2-tunnel-architecture.md).
