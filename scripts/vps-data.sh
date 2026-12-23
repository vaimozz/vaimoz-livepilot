#!/usr/bin/env bash
# =============================================================================
# Vaimoz LivePilot - Pindah data antar VPS (database, video/thumbnail, .env)
#
#   vps-data.sh export [FILE]          Buat arsip data di VPS ini (default /root/livepilot-data-TANGGAL.tar)
#   vps-data.sh import FILE            Pulihkan arsip ke instalasi di VPS ini
#   vps-data.sh pull USER@IP [PORT]    Tarik langsung dari VPS lama lewat SSH lalu pulihkan di sini
#   vps-data.sh export-stream          (internal) Tulis arsip ke stdout
#
# Isi arsip: env (.env), database.sqlite (snapshot konsisten), uploads/ (video, thumbnail, audio).
# Variabel: APP_DIR (default /opt/vaimoz-livepilot), APP_USER (default livepilot), APP_NAME.
# =============================================================================
set -Eeuo pipefail

APP_DIR="${APP_DIR:-/opt/vaimoz-livepilot}"
APP_USER="${APP_USER:-livepilot}"
APP_NAME="${APP_NAME:-vaimoz-livepilot}"

say()  { echo -e "\033[1;36m[pindah]\033[0m $*" >&2; }
die()  { echo -e "\033[1;31m[pindah] GAGAL:\033[0m $*" >&2; exit 1; }

# Cari folder instalasi di VPS lama (bisa PM2 di /opt atau Docker di folder home)
find_source_dir() {
  local d
  for d in "${OLD_DIR:-}" "$APP_DIR" /opt/vaimoz-livepilot /root/vaimoz-livepilot /home/*/vaimoz-livepilot "$PWD"; do
    [ -n "$d" ] && [ -f "$d/app.js" ] && [ -f "$d/.env" ] && { echo "$d"; return 0; }
  done
  return 1
}

env_value() { # env_value FILE KEY
  { grep -E "^$2=" "$1" 2>/dev/null || true; } | tail -1 | cut -d= -f2- | sed -e 's/^["'\'']//' -e 's/["'\'']$//'
}

# --------------------------------------------------------------- export-stream ----
export_stream() {
  local src db upl
  src="$(find_source_dir)" || die "Folder instalasi LivePilot tidak ditemukan. Set OLD_DIR=/path/ke/folder."
  say "Sumber: $src"

  # Lokasi database: layout Docker baru (data/), DATABASE_PATH relatif di .env, lalu default
  db=""
  local custom; custom="$(env_value "$src/.env" DATABASE_PATH)"
  for cand in "$src/data/database.sqlite" ${custom:+"$src/${custom#./}"} "$src/database.sqlite"; do
    [ -f "$cand" ] && { db="$cand"; break; }
  done
  [ -n "$db" ] || die "File database.sqlite tidak ditemukan di $src"

  upl="$(env_value "$src/.env" UPLOAD_DIR)"
  case "$upl" in
    ""|/app/*) upl="$src/public/uploads" ;;
    /*) ;;
    *) upl="$src/${upl#./}" ;;
  esac

  STAGE="$(mktemp -d /tmp/livepilot-export.XXXXXX)"
  trap 'rm -rf "${STAGE:-}"' EXIT
  local stage="$STAGE"
  cp "$src/.env" "$stage/env"

  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$db" ".backup '$stage/database.sqlite'"
  elif command -v node >/dev/null 2>&1 && [ -d "$src/node_modules/better-sqlite3" ]; then
    (cd "$src" && node -e "require('better-sqlite3')(process.argv[1],{readonly:true}).backup(process.argv[2]).then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})" "$db" "$stage/database.sqlite")
  else
    say "sqlite3 tidak ada, menyalin file database apa adanya"
    cp "$db" "$stage/database.sqlite"
    for ext in -wal -shm; do [ -f "$db$ext" ] && cp "$db$ext" "$stage/database.sqlite$ext"; done
  fi

  say "Database: $db"
  if [ -d "$upl" ]; then
    say "Uploads : $upl ($(du -sh "$upl" 2>/dev/null | cut -f1))"
    tar -cf - -C "$stage" . -C "$(dirname "$upl")" --transform "s,^$(basename "$upl"),uploads," "$(basename "$upl")"
  else
    say "Folder uploads tidak ditemukan, hanya database dan .env yang dipindah"
    tar -cf - -C "$stage" .
  fi
}

# ---------------------------------------------------------------------- import ----
import_archive() { # import_archive FILE|-
  local in="$1" tmp ts
  [ "$(id -u)" -eq 0 ] || die "Jalankan sebagai root (sudo)."
  [ -d "$APP_DIR" ] || die "$APP_DIR belum ada. Jalankan install.sh dulu."
  ts="$(date +%Y%m%d-%H%M%S)"
  tmp="$APP_DIR/.restore-$ts"
  mkdir -p "$tmp"

  say "Mengekstrak arsip..."
  if [ "$in" = "-" ]; then tar -xf - -C "$tmp"; else tar -xf "$in" -C "$tmp"; fi
  [ -f "$tmp/database.sqlite" ] && [ -f "$tmp/env" ] || { rm -rf "$tmp"; die "Arsip tidak valid (database.sqlite/.env tidak ada)."; }

  # Hentikan aplikasi agar database tidak sedang dipakai
  if id "$APP_USER" >/dev/null 2>&1 && command -v pm2 >/dev/null 2>&1; then
    sudo -H -u "$APP_USER" pm2 stop "$APP_NAME" >/dev/null 2>&1 || true
  fi

  # Simpan data lama di VPS ini sebelum ditimpa
  mkdir -p "$APP_DIR/backups"
  [ -f "$APP_DIR/database.sqlite" ] && mv "$APP_DIR/database.sqlite" "$APP_DIR/backups/db-sebelum-restore-$ts.sqlite"
  rm -f "$APP_DIR/database.sqlite-wal" "$APP_DIR/database.sqlite-shm"
  [ -f "$APP_DIR/.env" ] && cp "$APP_DIR/.env" "$APP_DIR/backups/env-sebelum-restore-$ts"

  # .env: path data dibuat default agar cocok dengan layout VPS ini
  grep -vE '^(DATABASE_PATH|UPLOAD_DIR)=' "$tmp/env" > "$APP_DIR/.env" || true
  mv "$tmp/database.sqlite" "$APP_DIR/database.sqlite"
  for ext in -wal -shm; do [ -f "$tmp/database.sqlite$ext" ] && mv "$tmp/database.sqlite$ext" "$APP_DIR/database.sqlite$ext"; done

  if [ -d "$tmp/uploads" ]; then
    say "Memindahkan video/thumbnail ($(du -sh "$tmp/uploads" | cut -f1))..."
    mkdir -p "$APP_DIR/public/uploads"
    if command -v rsync >/dev/null 2>&1; then
      rsync -a --remove-source-files "$tmp/uploads/" "$APP_DIR/public/uploads/"
    else
      cp -a "$tmp/uploads/." "$APP_DIR/public/uploads/"
    fi
  fi
  rm -rf "$tmp"

  # VPS lama mungkin masih live dengan stream key yang sama: jangan lanjutkan live otomatis di sini
  touch "$APP_DIR/.data-imported"

  if id "$APP_USER" >/dev/null 2>&1; then
    chown -R "$APP_USER:$APP_USER" "$APP_DIR/.env" "$APP_DIR/database.sqlite"* "$APP_DIR/public/uploads" "$APP_DIR/backups" "$APP_DIR/.data-imported"
  fi
  chmod 600 "$APP_DIR/.env"
  say "Data berhasil dipulihkan ke $APP_DIR"
}

# ------------------------------------------------------------------------ main ----
cmd="${1:-}"
case "$cmd" in
  export-stream)
    export_stream
    ;;
  export)
    out="${2:-/root/livepilot-data-$(date +%Y%m%d-%H%M%S).tar}"
    export_stream > "$out"
    say "Arsip dibuat: $out ($(du -h "$out" | cut -f1))"
    say "Di VPS baru: sudo livepilot import $out  (atau set RESTORE_FILE=$out saat install)"
    ;;
  import)
    [ -n "${2:-}" ] || die "Pemakaian: $0 import FILE.tar"
    [ "$2" = "-" ] || [ -f "$2" ] || die "File $2 tidak ditemukan."
    import_archive "$2"
    ;;
  pull)
    host="${2:-}"; port="${3:-22}"
    [ -n "$host" ] || die "Pemakaian: $0 pull root@IP_VPS_LAMA [PORT_SSH]"
    case "$host" in *@*) ;; *) host="root@$host" ;; esac
    # Format user@ip:port juga diterima
    case "${host#*@}" in *:*) port="${host##*:}"; host="${host%:*}" ;; esac
    say "Menghubungi $host (port $port). Masukkan password VPS lama jika diminta."
    # Script ini dikirim ke VPS lama lewat stdin, arsip mengalir balik lewat stdout
    # (tidak perlu memasang apa pun di VPS lama, dan tidak butuh ruang disk tambahan di sana).
    # shellcheck disable=SC2029
    ssh -p "$port" -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 "$host" \
        "if [ \"\$(id -u)\" = 0 ]; then S=''; else S='sudo -n'; fi; \$S env OLD_DIR='${OLD_DIR:-}' bash -s -- export-stream" \
        < "${BASH_SOURCE[0]}" \
      | import_archive -
    ;;
  *)
    echo "Pemakaian: $0 {export [FILE]|import FILE|pull root@IP_VPS_LAMA [PORT]}" >&2
    exit 1
    ;;
esac
