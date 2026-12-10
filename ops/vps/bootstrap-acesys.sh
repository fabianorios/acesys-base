#!/usr/bin/env bash
# Acesys v2 — bootstrap acesys-base on the Contabo VPS (template; no secrets).
# Run as the deploy user on the VPS. Fill placeholders. Do not commit filled copies.
#
# Flags:
#   --install-nginx-vhost  Copia map + nginx-erpbase.conf, gera includes Cloudflare
#                          (allow/deny no vhost) e roda nginx -t (requer sudo).
set -euo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/acesys-base}"
REPO_URL="${REPO_URL:-https://github.com/fabianorios/acesys-base.git}"
BRANCH="${BRANCH:-main}"
INSTALL_NGINX_VHOST=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --install-nginx-vhost) INSTALL_NGINX_VHOST=1; shift ;;
    -h|--help)
      sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Opção desconhecida: $1" >&2
      exit 1
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "Install Node.js (LTS) first — do not use Bun for agent-sdk."
  exit 1
fi
if ! command -v git >/dev/null 2>&1; then
  echo "Install git first."
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "Install npm first."
  exit 1
fi

if [[ -d "$INSTALL_DIR/.git" ]]; then
  git -C "$INSTALL_DIR" fetch origin
  git -C "$INSTALL_DIR" checkout "$BRANCH"
  git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH"
else
  sudo mkdir -p "$(dirname "$INSTALL_DIR")"
  sudo git clone --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
  sudo chown -R "$(id -u):$(id -g)" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"
npm install
npm install node-firebird

if [[ ! -f .env ]]; then
  cp env.example .env
  echo "Created .env from env.example — edit Firebird RO + CURSOR_API_KEY on the VPS only."
fi

npx --yes "@grok/agent-sdk@0.6.0" validate --dir . || true

install_nginx_vhost() {
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [[ "$(id -u)" -ne 0 ]]; then
    echo "--install-nginx-vhost requer sudo." >&2
    exit 1
  fi
  if ! command -v nginx >/dev/null 2>&1; then
    echo "nginx não instalado — instale antes ou copie os confs manualmente (README-cloudflare.md)." >&2
    exit 1
  fi

  mkdir -p /etc/nginx/conf.d /etc/nginx/sites-available /etc/nginx/sites-enabled
  cp "$script_dir/acesys-nginx-http-map.conf" /etc/nginx/conf.d/acesys-http-map.conf
  cp "$script_dir/nginx-erpbase.conf" /etc/nginx/sites-available/erpbase
  ln -sf /etc/nginx/sites-available/erpbase /etc/nginx/sites-enabled/erpbase

  # Includes Cloudflare (allow/deny + real_ip) — padrão seguro, só neste vhost
  bash "$script_dir/cloudflare-allow-443.sh" --apply-nginx

  if [[ ! -f /etc/ssl/cloudflare/erpbase.pem || ! -f /etc/ssl/cloudflare/erpbase.key ]]; then
    echo "AVISO: faltam /etc/ssl/cloudflare/erpbase.pem e .key (Origin Certificate)."
    echo "        nginx -t vai falhar até instalar o cert. Ver ops/vps/README-cloudflare.md"
  fi

  if [[ -f /etc/systemd/system/acesys-base.service ]] || [[ -f "$script_dir/acesys-base.service" ]]; then
    cp "$script_dir/acesys-base.service" /etc/systemd/system/acesys-base.service
    systemctl daemon-reload
    echo "Unit acesys-base.service instalada (enable/start manual após .env)."
  fi
  if [[ -f "$script_dir/acesys-base.logrotate" ]]; then
    cp "$script_dir/acesys-base.logrotate" /etc/logrotate.d/acesys-base
    echo "logrotate /etc/logrotate.d/acesys-base instalado."
  fi

  nginx -t
  systemctl reload nginx
  echo "Vhost erpbase.ahrbrasil.com.br instalado (sites-enabled/erpbase)."
}

if [[ "$INSTALL_NGINX_VHOST" -eq 1 ]]; then
  install_nginx_vhost
fi

cat <<'MSG'
Next (manual, on VPS):
  1. Edit .env: ACESYS_FB_HOST=127.0.0.1 ACESYS_FB_PORT=13050 + RO user/password + CURSOR_API_KEY
  2. Apply ops/tunnel/sshd-acesys-tunnel.conf.snippet ideas for user acesys-tunnel
  3. Publicar playground: ops/vps/README-cloudflare.md
     - hostname público DNS/Access/vhost: erpbase.ahrbrasil.com.br
     - upstream 127.0.0.1:3100 (não 3000)
     - opcional: bash ops/vps/bootstrap-acesys.sh --install-nginx-vhost
  4. With client tunnel up: ops/tunnel/vps-smoke-fb.sh
  5. systemctl enable --now acesys-base (após unit + .env); serve só em loopback
MSG
