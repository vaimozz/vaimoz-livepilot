#!/usr/bin/env bash
# =============================================================================
# Vaimoz LivePilot - Installer satu perintah untuk VPS Ubuntu 22.04/24.04 / Debian 12
#
# Pemakaian (sebagai root):
#   curl -fsSL https://raw.githubusercontent.com/vaimozz/vaimoz-livepilot/main/install.sh | sudo bash
#
# Non-interaktif (tanpa pertanyaan):
#   curl -fsSL <url-install.sh> | sudo DOMAIN=live.contoh.com EMAIL=anda@contoh.com bash
#
# Pindah dari VPS lama (data, video, .env, akun YouTube ikut pindah):
#   curl -fsSL <url-install.sh> | sudo OLD_VPS=root@IP_VPS_LAMA bash
#   (atau isi IP VPS lama saat ditanya; password SSH VPS lama akan diminta)
#   Dari file arsip hasil "livepilot export": RESTORE_FILE=/root/livepilot-data-xxx.tar
#
# Variabel opsional:
#   OLD_VPS (user@ip[:port]), RESTORE_FILE -> pulihkan data dari VPS lama
#   DOMAIN, EMAIL              -> aktifkan HTTPS otomatis (Let's Encrypt)
#   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET   -> mode YouTube API
#   TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID     -> notifikasi Telegram
#   TZ_NAME (default Asia/Jakarta), PORT (default 8787), BRANCH (default main)
#
# Aman dijalankan ulang: script akan memperbarui, bukan menimpa .env/database.
# =============================================================================
set -Eeuo pipefail
trap 'echo -e "\n\033[1;31m[GAGAL]\033[0m Error di baris $LINENO. Baca pesan di atas, lalu jalankan ulang script ini." >&2' ERR

REPO_URL="${REPO_URL:-https://github.com/vaimozz/vaimoz-livepilot.git}"
BRANCH="${BRANCH:-main}"
APP_NAME="vaimoz-livepilot"
APP_USER="livepilot"
APP_DIR="/opt/${APP_NAME}"
PORT="${PORT:-8787}"
TZ_NAME="${TZ_NAME:-Asia/Jakarta}"

log()  { echo -e "\n\033[1;36m==> $*\033[0m"; }
warn() { echo -e "\033[1;33m[PERINGATAN]\033[0m $*"; }

# ask VAR "Pertanyaan" -> isi VAR dari input (lewat /dev/tty agar jalan di curl | bash)
ask() {
  local var="$1" prompt="$2" val=""
  if [ -z "${!var:-}" ] && [ -r /dev/tty ]; then
    read -r -p "$prompt " val </dev/tty || true
    printf -v "$var" '%s' "$val"
  fi
}

# ---------------------------------------------------------------- pra-cek ----
[ "$(id -u)" -eq 0 ] || { echo "Jalankan sebagai root: sudo bash install.sh"; exit 1; }
. /etc/os-release
case "${ID:-}" in
  ubuntu|debian) ;;
  *) echo "OS '${ID:-?}' belum didukung. Gunakan Ubuntu/Debian atau pakai Docker."; exit 1 ;;
esac

echo "Vaimoz LivePilot - Installer"
echo "Kosongkan jawaban (Enter) untuk melewati langkah opsional."
if [ -z "${RESTORE_FILE:-}" ]; then
  ask OLD_VPS            "Pindah dari VPS lama? Masukkan IP VPS lama (Enter jika install baru):"
fi
RESTORING=0
if [ -n "${OLD_VPS:-}" ] || [ -n "${RESTORE_FILE:-}" ]; then RESTORING=1; fi
if [ -n "${RESTORE_FILE:-}" ] && [ ! -f "$RESTORE_FILE" ]; then
  echo "File RESTORE_FILE=$RESTORE_FILE tidak ditemukan."; exit 1
fi
ask DOMAIN               "Domain (mis. live.contoh.com, Enter jika belum punya):"
if [ -n "${DOMAIN:-}" ]; then
  ask EMAIL              "Email untuk sertifikat SSL (Let's Encrypt):"
fi
# Saat pindah VPS, Google/Telegram ikut dari .env lama, jadi tidak perlu ditanya
if [ "$RESTORING" -eq 0 ]; then
  ask GOOGLE_CLIENT_ID     "Google Client ID (opsional, bisa diisi nanti di .env):"
  if [ -n "${GOOGLE_CLIENT_ID:-}" ]; then
    ask GOOGLE_CLIENT_SECRET "Google Client Secret:"
  fi
  ask TELEGRAM_BOT_TOKEN   "Telegram Bot Token (opsional):"
  if [ -n "${TELEGRAM_BOT_TOKEN:-}" ]; then
    ask TELEGRAM_CHAT_ID   "Telegram Chat ID:"
  fi
fi

# ------------------------------------------------------------ swap (RAM kecil) ----
log "Memeriksa RAM/swap"
MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if [ "$MEM_MB" -lt 2000 ] && [ -z "$(swapon --show --noheadings)" ]; then
  echo "RAM ${MEM_MB} MB, membuat swap 2 GB agar build tidak kehabisan memori..."
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# --------------------------------------------------------------- paket sistem ----
log "Memasang paket sistem (nginx, ffmpeg, git, dll)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl git ca-certificates gnupg openssl ufw nginx ffmpeg \
  build-essential python3 sqlite3 rsync openssh-client certbot python3-certbot-nginx
timedatectl set-timezone "$TZ_NAME" 2>/dev/null || warn "Gagal set timezone ke $TZ_NAME"

# -------------------------------------------------------------------- Node.js ----
log "Memasang Node.js 22 LTS dan PM2"
NODE_MAJOR=0
command -v node >/dev/null 2>&1 && NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
command -v pm2 >/dev/null 2>&1 || npm install -g pm2
echo "Node $(node -v) | npm $(npm -v) | $(ffmpeg -version | head -1)"

# --------------------------------------------------------------- user & source ----
log "Menyiapkan user '$APP_USER' dan mengunduh source"
id "$APP_USER" >/dev/null 2>&1 || useradd --system --create-home --home-dir "/home/$APP_USER" --shell /bin/bash "$APP_USER"
as_app() { sudo -H -u "$APP_USER" bash -lc "cd '$APP_DIR' && $*"; }

if [ -d "$APP_DIR/.git" ]; then
  as_app "git fetch origin '$BRANCH' && git merge --ff-only 'origin/$BRANCH'"
else
  mkdir -p "$APP_DIR"
  chown "$APP_USER:$APP_USER" "$APP_DIR"
  sudo -H -u "$APP_USER" git clone --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
fi

# ------------------------------------------------------- pindah dari VPS lama ----
if [ "$RESTORING" -eq 1 ]; then
  if [ -n "${RESTORE_FILE:-}" ]; then
    log "Memulihkan data dari $RESTORE_FILE"
    APP_DIR="$APP_DIR" APP_USER="$APP_USER" APP_NAME="$APP_NAME" bash "$APP_DIR/scripts/vps-data.sh" import "$RESTORE_FILE"
  else
    log "Menarik data dari VPS lama ($OLD_VPS)"
    APP_DIR="$APP_DIR" APP_USER="$APP_USER" APP_NAME="$APP_NAME" bash "$APP_DIR/scripts/vps-data.sh" pull "$OLD_VPS"
  fi
fi

# ----------------------------------------------------------------------- .env ----
log "Menyusun file .env"
ENV_FILE="$APP_DIR/.env"
set_env() { # set_env KEY VALUE (ganti jika ada, tambah jika belum)
  { grep -v "^$1=" "$ENV_FILE" || true; } > "$ENV_FILE.tmp"
  echo "$1=$2" >> "$ENV_FILE.tmp"
  mv "$ENV_FILE.tmp" "$ENV_FILE"
}

SERVER_IP="$(curl -4 -fsS --max-time 5 https://ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')"
if [ -n "${DOMAIN:-}" ]; then BASE_URL="https://${DOMAIN}"; else BASE_URL="http://${SERVER_IP}"; fi

FRESH=0
ADMIN_PASS=""
if [ ! -f "$ENV_FILE" ]; then
  FRESH=1
  if [ -f "$APP_DIR/.env.example" ]; then cp "$APP_DIR/.env.example" "$ENV_FILE"; else : > "$ENV_FILE"; fi
  ADMIN_PASS="$(openssl rand -base64 32 | tr -dc 'A-Za-z0-9' | head -c 16)A1"
  set_env JWT_SECRET "$(openssl rand -hex 32)"
  set_env ADMIN_USERNAME "admin"
  set_env ADMIN_PASSWORD "$ADMIN_PASS"
fi

# .env lama tanpa JWT_SECRET (instalasi manual) -> buat baru
grep -qE '^JWT_SECRET=.+' "$ENV_FILE" || set_env JWT_SECRET "$(openssl rand -hex 32)"

set_env NODE_ENV "production"
set_env PORT "$PORT"
set_env APP_BASE_URL "$BASE_URL"
set_env CLIENT_ORIGIN "$BASE_URL"
if [ -n "${GOOGLE_CLIENT_ID:-}" ]; then
  set_env GOOGLE_CLIENT_ID "$GOOGLE_CLIENT_ID"
  set_env GOOGLE_CLIENT_SECRET "${GOOGLE_CLIENT_SECRET:-}"
fi
# Redirect URI selalu mengikuti alamat VPS ini (penting setelah pindah VPS)
if grep -qE '^GOOGLE_CLIENT_ID=.+' "$ENV_FILE"; then
  set_env GOOGLE_REDIRECT_URI "${BASE_URL}/api/youtube/callback"
fi
if [ -n "${TELEGRAM_BOT_TOKEN:-}" ]; then
  set_env TELEGRAM_BOT_TOKEN "$TELEGRAM_BOT_TOKEN"
  set_env TELEGRAM_CHAT_ID "${TELEGRAM_CHAT_ID:-}"
fi
chown "$APP_USER:$APP_USER" "$ENV_FILE"
chmod 600 "$ENV_FILE"

# ----------------------------------------------------------------------- build ----
log "Install dependency dan build frontend (beberapa menit)"
as_app "(npm ci || npm install) && npm run build"

# ------------------------------------------------------------------------ PM2 ----
log "Menjalankan aplikasi dengan PM2 (auto-start saat reboot)"
cat > "$APP_DIR/ecosystem.config.cjs" <<EOF
module.exports = {
  apps: [{
    name: '${APP_NAME}',
    script: 'app.js',
    cwd: '${APP_DIR}',
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    kill_timeout: 15000,
    env: { NODE_ENV: 'production', TZ: '${TZ_NAME}' }
  }]
};
EOF
chown "$APP_USER:$APP_USER" "$APP_DIR/ecosystem.config.cjs"
grep -qx 'ecosystem.config.cjs' "$APP_DIR/.git/info/exclude" 2>/dev/null || echo 'ecosystem.config.cjs' >> "$APP_DIR/.git/info/exclude"

as_app "pm2 startOrReload ecosystem.config.cjs --update-env && pm2 save"
env PATH="$PATH:/usr/bin" pm2 startup systemd -u "$APP_USER" --hp "/home/$APP_USER" >/dev/null

# ---------------------------------------------------------------------- Nginx ----
log "Mengatur Nginx reverse proxy"
if [ -n "${DOMAIN:-}" ]; then
  LISTEN_V4="listen 80;"; LISTEN_V6="listen [::]:80;"; SERVER_NAME="$DOMAIN"
else
  LISTEN_V4="listen 80 default_server;"; LISTEN_V6="listen [::]:80 default_server;"; SERVER_NAME="_"
  rm -f /etc/nginx/sites-enabled/default
fi
cat > "/etc/nginx/sites-available/${APP_NAME}" <<EOF
server {
    ${LISTEN_V4}
    ${LISTEN_V6}
    server_name ${SERVER_NAME};

    client_max_body_size 5G;
    proxy_request_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;

    location / {
        proxy_pass http://127.0.0.1:${PORT};
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_cache_bypass \$http_upgrade;
    }
}
EOF
ln -sf "/etc/nginx/sites-available/${APP_NAME}" "/etc/nginx/sites-enabled/${APP_NAME}"
nginx -t
systemctl enable nginx >/dev/null 2>&1 || true
systemctl reload nginx

# ------------------------------------------------------------------------ SSL ----
if [ -n "${DOMAIN:-}" ]; then
  log "Memasang SSL Let's Encrypt untuk ${DOMAIN}"
  if [ -n "${EMAIL:-}" ]; then CERT_EMAIL=(-m "$EMAIL"); else CERT_EMAIL=(--register-unsafely-without-email); fi
  certbot --nginx -d "$DOMAIN" "${CERT_EMAIL[@]}" --agree-tos --non-interactive --redirect \
    || warn "SSL gagal. Pastikan A record ${DOMAIN} sudah mengarah ke ${SERVER_IP}, lalu jalankan: certbot --nginx -d ${DOMAIN}"
fi

# ------------------------------------------------------------------- Firewall ----
log "Mengatur firewall (UFW)"
SSH_PORTS="$(ss -tlnpH 2>/dev/null | grep sshd | awk '{print $4}' | sed 's/.*://' | sort -u || true)"
for p in ${SSH_PORTS:-22}; do ufw allow "${p}/tcp" >/dev/null; done
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null

# ----------------------------------------------------------- perintah 'livepilot' ----
cat > /usr/local/bin/livepilot <<'EOS'
#!/usr/bin/env bash
APP_DIR="/opt/vaimoz-livepilot"; APP_USER="livepilot"; APP_NAME="vaimoz-livepilot"
run() { sudo -H -u "$APP_USER" bash -lc "cd '$APP_DIR' && $*"; }
case "${1:-}" in
  update)
    run 'mkdir -p backups; [ -f database.sqlite ] && sqlite3 database.sqlite ".backup backups/db-$(date +%Y%m%d-%H%M%S).sqlite"; ls -1t backups/db-*.sqlite 2>/dev/null | tail -n +15 | xargs -r rm --; git pull --ff-only && (npm ci || npm install) && npm run build && pm2 reload ecosystem.config.cjs --update-env'
    ;;
  backup)   run 'mkdir -p backups && sqlite3 database.sqlite ".backup backups/db-$(date +%Y%m%d-%H%M%S).sqlite" && ls -lh backups | tail -3' ;;
  logs)     run "pm2 logs $APP_NAME --lines 100" ;;
  status)   run 'pm2 status' ;;
  restart)  run "pm2 restart $APP_NAME" ;;
  password) run 'node scripts/reset-password.js' ;;
  export|import|pull)
    [ "$(id -u)" -eq 0 ] || { echo "Jalankan dengan sudo: sudo livepilot $*"; exit 1; }
    APP_DIR="$APP_DIR" APP_USER="$APP_USER" APP_NAME="$APP_NAME" bash "$APP_DIR/scripts/vps-data.sh" "$@"
    rc=$?
    [ "$1" = "export" ] || run "pm2 startOrReload ecosystem.config.cjs --update-env && pm2 save"
    exit $rc
    ;;
  *) echo "Pemakaian: livepilot {update|backup|logs|status|restart|password|export|import FILE|pull IP_VPS_LAMA}"; exit 1 ;;
esac
EOS
chmod +x /usr/local/bin/livepilot

# ---------------------------------------------------------------- health check ----
log "Memeriksa aplikasi"
OK=0
for _ in $(seq 1 20); do
  if curl -fs -o /dev/null "http://127.0.0.1:${PORT}/"; then OK=1; break; fi
  sleep 1
done
[ "$OK" -eq 1 ] || warn "Aplikasi belum merespons. Cek log: livepilot logs"

# ------------------------------------------------------------------- ringkasan ----
echo
echo -e "\033[1;32m================ INSTALASI SELESAI ================\033[0m"
echo "  URL     : ${BASE_URL}"
if [ "$RESTORING" -eq 1 ]; then
  echo "  Data    : dipindah dari VPS lama (login, campaign, video, akun YouTube sama seperti sebelumnya)"
elif [ "$FRESH" -eq 1 ]; then
  echo "  Login   : admin"
  echo "  Password: ${ADMIN_PASS}   <-- catat sekarang (juga tersimpan di ${ENV_FILE})"
else
  echo "  Login   : memakai kredensial lama (lihat ${ENV_FILE}); lupa password: livepilot password"
fi
echo
echo "  Perintah: livepilot update | backup | logs | status | restart | password | export"
echo "  Pindah VPS: di VPS baru jalankan installer ini lagi, lalu isi IP VPS ini saat ditanya"
if [ -n "${DOMAIN:-}" ]; then
  echo
  echo "  Redirect URI Google OAuth yang harus didaftarkan:"
  echo "    ${BASE_URL}/api/youtube/callback"
else
  warn "Tanpa domain, mode YouTube API tidak bisa dipakai (Google menolak redirect ke IP). Pakai Manual RTMP atau tambahkan domain lalu jalankan ulang script ini dengan DOMAIN=..."
fi
echo -e "\033[1;32m===================================================\033[0m"
