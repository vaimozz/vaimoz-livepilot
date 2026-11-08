#!/usr/bin/env bash
set -euo pipefail

echo "======================================================"
echo "      Vaimoz LivePilot — Auto Update Script           "
echo "======================================================"

# 1. Pull latest code from GitHub
echo "[1/4] Mengambil kode terbaru dari GitHub..."
git pull origin main

# 2. Periksa apakah menggunakan Docker atau PM2/Node
if command -v docker >/dev/null 2>&1 && [ -f "docker-compose.yml" ] && docker compose ps -q 2>/dev/null | grep -q .; then
    echo "[2/4] Terdeteksi container Docker aktif. Melakukan build ulang..."
    docker compose up -d --build
    echo "======================================================"
    echo "✅ Update Docker selesai! Aplikasi berjalan dengan kode terbaru."
    echo "======================================================"
    exit 0
fi

# 3. Mode Non-Docker (PM2 / Node)
echo "[2/4] Menginstal dependensi dan migrasi database..."
npm install --omit=dev
npm run migrate

echo "[3/4] Melakukan build frontend..."
npm run build

echo "[4/4] Memuat ulang service aplikasi..."
if command -v pm2 >/dev/null 2>&1; then
    pm2 restart all || pm2 start app.js --name vaimoz-livepilot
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
