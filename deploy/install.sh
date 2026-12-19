#!/usr/bin/env bash
# Routecast — install or update on a Debian/Ubuntu server.
# Run as root from the unpacked release folder:   sudo bash deploy/install.sh
# Safe to run again for updates: your data, settings and logins are kept.
set -euo pipefail

DOMAIN="${DOMAIN:-routecast.in}"
APP_HOST="app.${DOMAIN}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
APP=/opt/routecast
DATA=/var/lib/routecast
BACKUPS=/var/backups/routecast
ENVF=/etc/routecast.env
PORT=8090

say() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!! %s\033[0m\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "Please run with sudo"; exit 1; }
command -v apt-get >/dev/null || { echo "This script supports Debian/Ubuntu (apt) only"; exit 1; }

say "Packages"
apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg rsync tar gzip >/dev/null

need_node=1
if command -v node >/dev/null; then
  v=$(node -e 'const [a,b]=process.versions.node.split(".").map(Number); console.log(a>22||(a===22&&b>=5)?"ok":"old")')
  [ "$v" = ok ] && need_node=0
fi
if [ $need_node = 1 ]; then
  say "Installing Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
echo "node $(node -v)"

say "User and folders"
id routecast >/dev/null 2>&1 || useradd --system --home "$APP" --shell /usr/sbin/nologin routecast
mkdir -p "$APP" "$DATA/media" "$BACKUPS"

say "Copying the app"
rsync -a --delete --exclude node_modules --exclude data "$SRC/backend/" "$APP/backend/"
rsync -a --delete "$SRC/website/" "$APP/website/"
rsync -a --delete "$SRC/player/" "$APP/player/"
rsync -a --delete "$SRC/dashboard/dist/" "$APP/dashboard/"
(cd "$APP/backend" && npm ci --omit=dev --no-audit --no-fund --silent)
chown -R routecast:routecast "$APP" "$DATA" "$BACKUPS"

if [ ! -f "$ENVF" ]; then
  say "Creating $ENVF"
  cat > "$ENVF" <<ENV
PORT=$PORT
HOST=127.0.0.1
DATA_DIR=$DATA
DASHBOARD_DIR=$APP/dashboard
PLAYER_DIR=$APP/player
ALLOWED_ORIGINS=https://$DOMAIN,https://www.$DOMAIN
NOTIFY_EMAIL=hello@$DOMAIN
# Email for website enquiries (Zoho). Leave blank to skip emails; enquiries still appear in the dashboard.
SMTP_HOST=smtp.zoho.in
SMTP_PORT=465
SMTP_USER=
SMTP_PASS=
ENV
  chmod 640 "$ENVF"; chown root:routecast "$ENVF"
fi

if ! grep -q '^TNT_API_URL=' "$ENVF"; then
  cat >> "$ENVF" <<ENV
# Bus GPS from Trackntraces. URL of its get_devices API and the API hash of the Trackntraces login that owns the bus trackers.
TNT_API_URL=
TNT_API_HASH=
TNT_POLL_SECONDS=3
ENV
fi

if ! grep -q '^SUMMARY_TO=' "$ENVF"; then
  cat >> "$ENVF" <<ENV
# Daily summary email at 9 pm (needs SMTP_USER and SMTP_PASS above). Comma-separated addresses; empty = off.
SUMMARY_TO=
ENV
fi

say "Service"
cat > /etc/systemd/system/routecast.service <<UNIT
[Unit]
Description=Routecast backend (API, dashboard, player)
After=network-online.target
Wants=network-online.target

[Service]
User=routecast
Group=routecast
EnvironmentFile=$ENVF
WorkingDirectory=$APP/backend
ExecStart=$(command -v node) --no-warnings src/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=$DATA $BACKUPS
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now routecast >/dev/null
systemctl restart routecast
sleep 2
curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null && echo "backend is up" || { warn "backend did not start"; journalctl -u routecast -n 30 --no-pager; exit 1; }

say "Nightly backup (02:30, keeps 14 days)"
cat > /etc/cron.d/routecast-backup <<CRON
30 2 * * * routecast cd $APP/backend && $(command -v node) --no-warnings src/backup.js $DATA $BACKUPS >> $BACKUPS/backup.log 2>&1
CRON

say "Web server and HTTPS"
port_owner() { ss -ltnp "sport = :$1" 2>/dev/null | awk 'NR>1{print $NF}' | head -1; }
P80=$(port_owner 80); P443=$(port_owner 443)
if [ -z "$P80$P443" ] || echo "$P80$P443" | grep -q caddy; then
  if ! command -v caddy >/dev/null; then
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq && apt-get install -y -qq caddy >/dev/null
  fi
  cat > /etc/caddy/Caddyfile <<CADDY
$DOMAIN, www.$DOMAIN {
	@www host www.$DOMAIN
	redir @www https://$DOMAIN{uri} permanent
	root * $APP/website
	encode zstd gzip
	file_server
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options nosniff
		Referrer-Policy strict-origin-when-cross-origin
	}
}

$APP_HOST {
	encode zstd gzip
	request_body {
		max_size 300MB
	}
	reverse_proxy 127.0.0.1:$PORT
}
CADDY
  systemctl enable --now caddy >/dev/null
  systemctl reload caddy || systemctl restart caddy
  echo "Caddy serves $DOMAIN and $APP_HOST and gets HTTPS certificates automatically."
elif echo "$P80$P443" | grep -q nginx; then
  apt-get install -y -qq certbot python3-certbot-nginx >/dev/null
  cat > /etc/nginx/sites-available/routecast <<NGINX
server {
    listen 80;
    server_name $DOMAIN www.$DOMAIN;
    root $APP/website;
    index index.html;
    location / { try_files \$uri \$uri/ =404; }
}
server {
    listen 80;
    server_name $APP_HOST;
    client_max_body_size 300m;
    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 300s;
    }
}
NGINX
  ln -sf /etc/nginx/sites-available/routecast /etc/nginx/sites-enabled/routecast
  nginx -t && systemctl reload nginx
  certbot --nginx --non-interactive --agree-tos --redirect -m "hello@$DOMAIN" -d "$DOMAIN" -d "www.$DOMAIN" -d "$APP_HOST" \
    || warn "Certificate failed. Check the DNS records point here, then run: certbot --nginx -d $DOMAIN -d www.$DOMAIN -d $APP_HOST"
else
  warn "Ports 80/443 are used by: ${P80:-?} ${P443:-?}. Point that web server at:"
  echo "   $DOMAIN, www.$DOMAIN  -> static files in $APP/website"
  echo "   $APP_HOST             -> proxy to http://127.0.0.1:$PORT (allow 300 MB uploads)"
fi

if command -v ufw >/dev/null && ufw status | grep -q active; then ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; fi

users=$(cd "$APP/backend" && sudo -u routecast env DATA_DIR=$DATA node --no-warnings -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.env.DATA_DIR+'/routecast.db');console.log(d.prepare('select count(*) n from users').get().n)")
if [ "$users" = 0 ]; then
  say "Create the first dashboard login"
  read -rp "Your email: " AEMAIL
  read -rp "Your name: " ANAME
  read -rsp "Password (8+ characters): " APASS; echo
  (cd "$APP/backend" && sudo -u routecast env DATA_DIR=$DATA node --no-warnings src/server.js create-admin "$AEMAIL" "$ANAME" "$APASS")
fi

say "Done"
echo "Website:    https://$DOMAIN"
echo "Dashboard:  https://$APP_HOST"
echo "Player:     https://$APP_HOST/player/"
echo "Settings:   $ENVF   (then: systemctl restart routecast)"
echo "Logs:       journalctl -u routecast -f"
