#!/usr/bin/env bash
set -euo pipefail

APP_NAME="${APP_NAME:-vaimoz-livepilot}"
cd "$(dirname "$0")"

echo "======================================================"
echo "      Vaimoz LivePilot — Auto Update Script           "
echo "======================================================"

# 1. Pull latest code from GitHub (hanya fast-forward agar perubahan lokal tidak tertimpa diam-diam)
echo "[1/4] Mengambil kode terbaru dari GitHub..."
git pull --ff-only origin main

# 2. Periksa apakah menggunakan Docker atau PM2/Node
if command -v docker >/dev/null 2>&1 && [ -f "docker-compose.yml" ] && docker compose ps -q 2>/dev/null | grep -q .; then
    echo "[2/4] Terdeteksi container Docker aktif. Melakukan build ulang..."
    mkdir -p data public/uploads
    # Migrasi dari layout lama (bind-mount file ./database.sqlite) ke folder ./data
    if [ -f database.sqlite ] && [ ! -f data/database.sqlite ]; then
        echo "      Memindahkan database.sqlite lama ke ./data ..."
        docker compose stop
        for f in database.sqlite database.sqlite-wal database.sqlite-shm; do
            [ -f "$f" ] && mv "$f" "data/$f"
        done
    fi
    chown -R 1001:1001 data public/uploads 2>/dev/null || sudo chown -R 1001:1001 data public/uploads || true
    docker compose up -d --build
    echo "======================================================"
    echo "✅ Update Docker selesai! Aplikasi berjalan dengan kode terbaru."
    echo "======================================================"
    exit 0
fi

# 3. Mode Non-Docker (PM2 / Node)
echo "[2/4] Menginstal dependensi dan migrasi database..."
# devDependencies (tailwind/postcss) dibutuhkan untuk build frontend
npm ci
npm run migrate

echo "[3/4] Melakukan build frontend..."
npm run build
npm prune --omit=dev

echo "[4/4] Memuat ulang service aplikasi..."
if command -v pm2 >/dev/null 2>&1; then
    # Hanya restart aplikasi ini, bukan semua aplikasi PM2 di server
    if [ -f ecosystem.config.cjs ]; then
        pm2 startOrReload ecosystem.config.cjs --update-env
    else
        pm2 reload "$APP_NAME" --update-env || pm2 start app.js --name "$APP_NAME"
    fi
    echo "✅ PM2 berhasil direstart."
elif command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet vaimoz-livepilot; then
    sudo systemctl restart vaimoz-livepilot
    echo "✅ Systemd service berhasil direstart."
else
    echo "⚠️ Silakan restart server Node Anda secara manual: npm start"
fi

echo "======================================================"
echo "✅ Update selesai! Database & file Anda tetap aman."
echo "======================================================"
