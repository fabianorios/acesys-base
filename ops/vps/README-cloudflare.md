# Publicar playground Acesys em https://erpbase.ahrbrasil.com.br

Roteiro **só operacional** (VPS Contabo + Cloudflare). Sem segredos neste repo.

| O quê | Valor |
|-------|--------|
| **Hostname público (DNS + Access + vhost)** | `erpbase.ahrbrasil.com.br` |
| App / diretório na VPS | `/opt/acesys-base` (nome interno **não** muda) |
| Upstream | `127.0.0.1:3100` (não usar `:3000` — eSocial) |
| TLS na origem | Cloudflare Origin Certificate |
| Auth preferida | Cloudflare Access (Zero Trust) |
| Auth opcional na origem | Bearer Nginx (arquivo fora do git) |

> **Importante:** registro DNS **A** (proxied) e o **aplicativo Cloudflare Access** devem usar o hostname **`erpbase.ahrbrasil.com.br`**. Nomes antigos (`acesysbase…`) não devem ser usados.

---

## 1. Cloudflare — SSL/TLS e Origin Certificate

1. Zona `ahrbrasil.com.br` → **SSL/TLS** → Overview → modo **Full (strict)**.
2. **SSL/TLS** → **Origin Server** → **Create Certificate**:
   - Hostnames: `erpbase.ahrbrasil.com.br` (e `*.ahrbrasil.com.br` só se já for política da zona).
   - Validade longa (ex. 15 anos) ok para origem.
3. Baixe o certificado PEM e a chave privada **só na VPS** (nunca no git/chat):

```bash
sudo mkdir -p /etc/ssl/cloudflare
sudo nano /etc/ssl/cloudflare/erpbase.pem   # cola o cert
sudo nano /etc/ssl/cloudflare/erpbase.key   # cola a key
sudo chmod 640 /etc/ssl/cloudflare/erpbase.key
sudo chgrp www-data /etc/ssl/cloudflare/erpbase.key
sudo chmod 644 /etc/ssl/cloudflare/erpbase.pem
```

4. Confirme o registro DNS **A** `erpbase` → IP público da Contabo, **Proxied** (nuvem laranja).

---

## 2. Cloudflare Access (Zero Trust)

1. Zero Trust → **Access** → **Applications** → Add **Self-hosted**.
2. **Application domain:** `erpbase.ahrbrasil.com.br` (path `/` ou o que o playground usar).
3. Política: Allow → **Emails** → `fabianorios@ahrbrasil.com.br` (adicione outros só se necessário).
4. Session duration à escolha; MFA conforme política da conta.
5. Salve. Sem cookie Access válido, o edge bloqueia antes da origem.

### WAF / rate limit (sugerido)

- WAF managed rules na zona (ou pelo menos no hostname `erpbase`).
- Rate limit: ex. 60–120 req/min por IP no path do playground / API de sessão (ajuste após medir uso real).
- Bot Fight Mode / Super Bot se não atrapalhar o fluxo do Access.

---

## 3. Nginx na VPS (vhost)

Arquivos no repo:

| Arquivo | Destino sugerido |
|---------|------------------|
| `acesys-nginx-http-map.conf` | `/etc/nginx/conf.d/acesys-http-map.conf` |
| `nginx-erpbase.conf` | `/etc/nginx/sites-available/erpbase` → `sites-enabled/` |
| includes gerados pelo script | `/etc/nginx/acesys-cloudflare-allow.conf` e `…-realip.conf` |

```bash
cd /opt/acesys-base   # ou clone temporário só dos templates
sudo cp ops/vps/acesys-nginx-http-map.conf /etc/nginx/conf.d/acesys-http-map.conf
sudo cp ops/vps/nginx-erpbase.conf /etc/nginx/sites-available/erpbase
sudo ln -sf /etc/nginx/sites-available/erpbase /etc/nginx/sites-enabled/erpbase

# PADRÃO SEGURO: allow/deny só neste vhost (não fecha 443 no firewall da máquina)
sudo bash ops/vps/cloudflare-allow-443.sh --apply-nginx

sudo nginx -t && sudo systemctl reload nginx
```

### Bearer opcional (2ª camada)

```bash
sudo cp ops/vps/acesys-bearer.map.example /etc/nginx/acesys-bearer.map
sudo cp ops/vps/acesys-bearer.inc.example /etc/nginx/acesys-bearer.inc
# edite o token longo; chmod 640; chgrp www-data
# descomente as includes em nginx-erpbase.conf
sudo nginx -t && sudo systemctl reload nginx
```

### Atenção — `default_server`

O template marca `default_server` em 80/443. Se a VPS **já** tiver outro default (Gestão), remova `default_server` do bloco `_` em `nginx-erpbase.conf` **ou** alinhe com o admin da máquina para não roubar o default dos outros sites. O `server_name erpbase.ahrbrasil.com.br` continua válido sem ser default.

---

## 4. Firewall: Nginx allow/deny vs ufw/nft

**Recomendado (padrão do script):** `--apply-nginx`  
Só o vhost `erpbase` aceita IPs Cloudflare. SSH/22, eSocial `:3000` e outros vhosts HTTPS **não** são afetados.

**Alternativa perigosa:** `--firewall` (ufw/nftables)  
Fecha/restringe **443 da máquina**. Só use se **todos** os HTTPS da Contabo forem via Cloudflare. O script roda em **`--dry-run` por padrão** nesse modo.

```bash
./ops/vps/cloudflare-allow-443.sh                 # dry-run nginx
./ops/vps/cloudflare-allow-443.sh --apply-nginx   # aplica includes
./ops/vps/cloudflare-allow-443.sh --firewall      # dry-run + avisos
```

---

## 5. Serviço systemd + logrotate

```bash
sudo cp ops/vps/acesys-base.service /etc/systemd/system/acesys-base.service
# Ajuste User=/WorkingDirectory= se necessário; EnvironmentFile=-/opt/acesys-base/.env
sudo systemctl daemon-reload
sudo systemctl enable --now acesys-base.service
sudo systemctl status acesys-base.service

sudo cp ops/vps/acesys-base.logrotate /etc/logrotate.d/acesys-base
```

O playground **deve** escutar só em `127.0.0.1:3100` (nunca `0.0.0.0` sem o gate Cloudflare/Nginx).

Bootstrap com vhost opcional:

```bash
sudo bash ops/vps/bootstrap-acesys.sh --install-nginx-vhost
```

---

## 6. Testes

Substitua caminhos conforme o playground.

```bash
# Via hostname público (deve passar pelo Access — browser ou cookie/token Access)
curl -sI https://erpbase.ahrbrasil.com.br/ | head

# Sem credencial Access: edge deve negar (403/302 login Access), não servir o app cru
curl -sI https://erpbase.ahrbrasil.com.br/

# Direto ao IP da VPS com Host errado / sem SNI do erpbase → deve falhar (444/timeout/deny)
curl -vk https://IP_PUBLICO_DA_VPS/ -H 'Host: erpbase.ahrbrasil.com.br'
# Com allow/deny Cloudflare no vhost, origem fora dos ranges CF → 403

# Upstream local (só na VPS)
curl -sI http://127.0.0.1:3100/ | head
```

---

## 7. Rollback

1. `sudo rm /etc/nginx/sites-enabled/erpbase` (e o default deste template se tiver quebrado outros sites).
2. `sudo nginx -t && sudo systemctl reload nginx`
3. Cloudflare: pausar Access na app `erpbase` ou remover o registro A proxied se quiser despublicar.
4. `sudo systemctl stop acesys-base` se precisar tirar o processo.

---

## 8. Checklist de produção

- [ ] DNS A `erpbase` proxied; SSL **Full (strict)**; Origin Cert em `/etc/ssl/cloudflare/erpbase.{pem,key}`
- [ ] Access self-hosted no domínio **`erpbase.ahrbrasil.com.br`**, allow só e-mails autorizados
- [ ] WAF / rate limit mínimos ativos
- [ ] `nginx -t` OK; includes Cloudflare regeneráveis pelo script
- [ ] App em `/opt/acesys-base` escuta `127.0.0.1:3100`; **não** mexe na `:3000`
- [ ] `acesys-base.service`: `Restart=always`, `enable` no boot
- [ ] logrotate instalado (`acesys-base` + logs nginx `erpbase.*.log` se quiser)
- [ ] Backup do `.env` (só na VPS / cofre; nunca git)
- [ ] Update: `cd /opt/acesys-base && git pull && npm ci && sudo systemctl restart acesys-base`
- [ ] Rotação periódica da senha do usuário Firebird **RO** (e do bearer Nginx, se usado)
- [ ] Teste: browser com Access OK; curl sem Access bloqueado; IP direto falha

---

## Relação com o restante do ops

- Túnel Firebird / bootstrap: [`README.md`](./README.md) e `../tunnel/`
- Arquitetura v2: [`docs/acesys-v2-tunnel-architecture.md`](../../docs/acesys-v2-tunnel-architecture.md)
