#!/usr/bin/env bash
# Restringe origem HTTPS aos ranges oficiais Cloudflare.
#
# PADRÃO (mais seguro nesta VPS multi-serviço): gera includes Nginx
# allow/deny só no vhost erpbase — NÃO altera firewall global.
# Assim SSH/22, eSocial :3000, Gestão e outros vhosts em :443 NÃO são afetados.
#
# Alternativa PERIGOSA: --firewall (ufw ou nftables) — fecha 443 para tudo
# que não for Cloudflare. Use só se TODOS os vhosts HTTPS da máquina
# passarem pelo Cloudflare. --dry-run é o padrão (não aplica nada).
#
# Uso:
#   ./cloudflare-allow-443.sh                  # dry-run: mostra o que faria (nginx)
#   ./cloudflare-allow-443.sh --apply-nginx    # grava includes e (opcional) reload
#   ./cloudflare-allow-443.sh --firewall       # dry-run do modo firewall
#   ./cloudflare-allow-443.sh --firewall --apply
#
# Sem segredos. Ranges baixados de https://www.cloudflare.com/ips-v4 e ips-v6.
set -euo pipefail

MODE="nginx"          # nginx | firewall
DRY_RUN=1
RELOAD_NGINX=0
CF_V4_URL="https://www.cloudflare.com/ips-v4"
CF_V6_URL="https://www.cloudflare.com/ips-v6"
NGINX_ALLOW="/etc/nginx/acesys-cloudflare-allow.conf"
NGINX_REALIP="/etc/nginx/acesys-cloudflare-realip.conf"
UFW_COMMENT="acesys-cf-443"
NFT_TABLE="inet"
NFT_CHAIN="acesys_cf_443"

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply-nginx) MODE="nginx"; DRY_RUN=0; RELOAD_NGINX=1; shift ;;
    --apply)       DRY_RUN=0; shift ;;
    --firewall)    MODE="firewall"; shift ;;
    --nginx)       MODE="nginx"; shift ;;
    --dry-run)     DRY_RUN=1; shift ;;
    -h|--help)     usage 0 ;;
    *) echo "Opção desconhecida: $1" >&2; usage 1 ;;
  esac
done

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || { echo "Falta comando: $1" >&2; exit 1; }
}

fetch_ranges() {
  need_cmd curl
  local tmp
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" RETURN
  curl -fsSL "$CF_V4_URL" -o "$tmp/v4"
  curl -fsSL "$CF_V6_URL" -o "$tmp/v6"
  if [[ ! -s "$tmp/v4" ]]; then
    echo "Falha ao baixar ips-v4 Cloudflare." >&2
    exit 1
  fi
  CF_V4="$(grep -E '^[0-9]' "$tmp/v4" || true)"
  CF_V6="$(grep -E '^[0-9a-fA-F:]' "$tmp/v6" || true)"
  if [[ -z "$CF_V4" ]]; then
    echo "Lista IPv4 Cloudflare vazia." >&2
    exit 1
  fi
}

detect_firewall() {
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi 'Status: active'; then
    echo "ufw"
  elif command -v nft >/dev/null 2>&1; then
    echo "nftables"
  elif command -v iptables >/dev/null 2>&1; then
    echo "iptables-unsupported"
  else
    echo "none"
  fi
}

build_nginx_allow() {
  {
    echo "# Gerado por cloudflare-allow-443.sh — NÃO editar à mão; rode o script de novo."
    echo "# allow/deny só neste vhost (include). deny all no final."
    while IFS= read -r cidr; do
      [[ -n "$cidr" ]] && echo "allow $cidr;"
    done <<< "$CF_V4"
    while IFS= read -r cidr; do
      [[ -n "$cidr" ]] && echo "allow $cidr;"
    done <<< "$CF_V6"
    echo "deny all;"
  }
}

build_nginx_realip() {
  {
    echo "# Gerado por cloudflare-allow-443.sh — set_real_ip_from Cloudflare."
    while IFS= read -r cidr; do
      [[ -n "$cidr" ]] && echo "set_real_ip_from $cidr;"
    done <<< "$CF_V4"
    while IFS= read -r cidr; do
      [[ -n "$cidr" ]] && echo "set_real_ip_from $cidr;"
    done <<< "$CF_V6"
  }
}

warn_firewall_risk() {
  cat <<'RISK' >&2

⚠️  RISCO — modo --firewall:
  Restringir 443 no firewall da VPS derruba qualquer vhost HTTPS que NÃO
  passe pelo Cloudflare (outros sites Gestão na mesma máquina, painéis,
  APIs). SSH/22 não é tocado por este script, mas 443 SIM.

  Opção mais segura (padrão): --apply-nginx → allow/deny só no vhost
  erpbase. Outros vhosts e serviços ficam intactos.

RISK
}

apply_nginx() {
  local allow_body realip_body
  allow_body="$(build_nginx_allow)"
  realip_body="$(build_nginx_realip)"

  echo "=== $NGINX_ALLOW ==="
  echo "$allow_body"
  echo
  echo "=== $NGINX_REALIP ==="
  echo "$realip_body"
  echo

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] Nada aplicado. Rode com --apply-nginx para gravar em /etc/nginx/."
    return 0
  fi

  if [[ "$(id -u)" -ne 0 ]]; then
    echo "Requer sudo para gravar em /etc/nginx/." >&2
    exit 1
  fi

  printf '%s\n' "$allow_body" >"$NGINX_ALLOW"
  printf '%s\n' "$realip_body" >"$NGINX_REALIP"
  chmod 644 "$NGINX_ALLOW" "$NGINX_REALIP"
  echo "Gravado: $NGINX_ALLOW e $NGINX_REALIP"

  if [[ "$RELOAD_NGINX" -eq 1 ]]; then
    if command -v nginx >/dev/null 2>&1; then
      nginx -t
      if command -v systemctl >/dev/null 2>&1 && systemctl is-system-running >/dev/null 2>&1; then
        systemctl reload nginx
      else
        nginx -s reload 2>/dev/null || true
      fi
      echo "nginx -t OK; reload tentado (systemctl ou nginx -s)."
    else
      echo "nginx não encontrado — arquivos gravados; rode nginx -t/reload depois."
    fi
  fi
}

apply_ufw() {
  warn_firewall_risk
  echo "Plano ufw (idempotente por comentário $UFW_COMMENT):"
  echo "  - Garante OpenSSH / 22/tcp ALLOW (não remove regras SSH existentes)"
  echo "  - Remove regras antigas com comentário $UFW_COMMENT"
  echo "  - allow 443/tcp from <cada range CF> comment $UFW_COMMENT"
  echo "  - NÃO adiciona 'deny 443' global automaticamente (evita lockout acidental);"
  echo "    você deve revisar 'ufw status' e, se apropriado, restringir 443 manualmente."
  echo

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] Ranges que seriam liberados:"
    echo "$CF_V4"
    echo "$CF_V6"
    echo "[dry-run] Nada aplicado. Confirme que NENHUM outro HTTPS precisa de acesso direto,"
    echo "          depois: $0 --firewall --apply"
    return 0
  fi

  if [[ "$(id -u)" -ne 0 ]]; then
    echo "Requer sudo." >&2
    exit 1
  fi

  # Nunca derrubar SSH
  ufw status | grep -qi OpenSSH || ufw allow OpenSSH || ufw allow 22/tcp || true

  # Remove regras anteriores deste script (best-effort idempotente)
  while ufw status numbered | grep -F "$UFW_COMMENT" >/dev/null 2>&1; do
    num="$(ufw status numbered | grep -F "$UFW_COMMENT" | head -1 | sed -n 's/^\[\s*\([0-9][0-9]*\)\].*/\1/p')"
    [[ -n "$num" ]] || break
    yes | ufw delete "$num" >/dev/null || break
  done

  while IFS= read -r cidr; do
    [[ -n "$cidr" ]] || continue
    ufw allow from "$cidr" to any port 443 proto tcp comment "$UFW_COMMENT"
  done <<< "$CF_V4"
  while IFS= read -r cidr; do
    [[ -n "$cidr" ]] || continue
    ufw allow from "$cidr" to any port 443 proto tcp comment "$UFW_COMMENT"
  done <<< "$CF_V6"

  echo "Regras ufw $UFW_COMMENT aplicadas. Revise: ufw status verbose"
  echo "IMPORTANTE: se 443 estava 'ALLOW Anywhere', remova/restrinja manualmente"
  echo "somente depois de validar o playground via Cloudflare."
}

apply_nft() {
  warn_firewall_risk
  echo "Plano nftables (chain $NFT_TABLE $NFT_CHAIN — não mexe em SSH):"
  echo "  - Cria/atualiza set com ranges Cloudflare"
  echo "  - Aceita tcp dport 443 se IP ∈ set"
  echo "  - NÃO instala jump automático na input policy (evita quebrar Gestão);"
  echo "    imprime a regra para você encaixar com cuidado."
  echo

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] IPv4:"; echo "$CF_V4"
    echo "[dry-run] IPv6:"; echo "$CF_V6"
    echo "[dry-run] Nada aplicado. Prefira --apply-nginx."
    return 0
  fi

  if [[ "$(id -u)" -ne 0 ]]; then
    echo "Requer sudo." >&2
    exit 1
  fi

  need_cmd nft
  # Set IPv4
  nft list table "$NFT_TABLE" acesys_cf >/dev/null 2>&1 || nft add table "$NFT_TABLE" acesys_cf
  nft list set "$NFT_TABLE" acesys_cf cf4 >/dev/null 2>&1 \
    || nft add set "$NFT_TABLE" acesys_cf cf4 '{ type ipv4_addr; flags interval; }'
  nft flush set "$NFT_TABLE" acesys_cf cf4
  while IFS= read -r cidr; do
    [[ -n "$cidr" ]] || continue
    nft add element "$NFT_TABLE" acesys_cf cf4 "{ $cidr }"
  done <<< "$CF_V4"

  if [[ -n "$CF_V6" ]]; then
    nft list set "$NFT_TABLE" acesys_cf cf6 >/dev/null 2>&1 \
      || nft add set "$NFT_TABLE" acesys_cf cf6 '{ type ipv6_addr; flags interval; }'
    nft flush set "$NFT_TABLE" acesys_cf cf6
    while IFS= read -r cidr; do
      [[ -n "$cidr" ]] || continue
      nft add element "$NFT_TABLE" acesys_cf cf6 "{ $cidr }"
    done <<< "$CF_V6"
  fi

  cat <<EOF
Sets nft atualizados (table $NFT_TABLE acesys_cf).
Para filtrar 443, adicione MANUALMENTE na sua chain de input (exemplo):

  nft add rule $NFT_TABLE <sua_input> tcp dport 443 ip saddr @cf4 accept comment \"acesys-cf\"
  nft add rule $NFT_TABLE <sua_input> tcp dport 443 ip saddr != @cf4 drop comment \"acesys-cf-drop\"

NÃO rode drop sem testar. Prefira o modo Nginx allow/deny.
EOF
}

main() {
  fetch_ranges

  if [[ "$MODE" == "nginx" ]]; then
    echo "Modo: Nginx allow/deny + real_ip (recomendado; só afeta o vhost erpbase)."
    apply_nginx
    return 0
  fi

  local fw
  fw="$(detect_firewall)"
  echo "Modo: firewall (detectado: $fw)"
  case "$fw" in
    ufw) apply_ufw ;;
    nftables) apply_nft ;;
    iptables-unsupported)
      echo "iptables puro não é automatizado aqui — use --apply-nginx ou migre para ufw/nft." >&2
      exit 1
      ;;
    none)
      echo "Nenhum firewall detectado. Use --apply-nginx." >&2
      exit 1
      ;;
  esac
}

main
