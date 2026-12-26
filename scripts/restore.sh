#!/usr/bin/env bash
set -euo pipefail

# Verified SQLite restore script for Nia on Ubuntu (ADR-0008)
# Usage: sudo ./scripts/restore.sh <snapshot.db.gz>

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <snapshot.db.gz>" >&2
  exit 1
fi

SNAPSHOT_PATH="$1"
NIA_APP_DIR="${NIA_APP_DIR:-/opt/nia}"
NIA_ENV_FILE="${NIA_ENV_FILE:-/etc/nia/nia.env}"
NIA_SERVICE="${NIA_SERVICE:-nia.service}"
HEALTH_RETRIES="${HEALTH_RETRIES:-20}"

if [[ ! -f "$SNAPSHOT_PATH" ]]; then
  echo "[nia-restore] ERROR: Snapshot file not found: ${SNAPSHOT_PATH}" >&2
  exit 1
fi

read_env_key() {
  local file="$1"
  local key="$2"
  if [[ -r "$file" ]]; then
    local raw
    raw="$(grep -E "^${key}=" "$file" | tail -n 1 | cut -d'=' -f2- || true)"
    raw="${raw%\"}"
    raw="${raw#\"}"
    raw="${raw%\'}"
    raw="${raw#\'}"
    printf '%s' "$raw"
  fi
}

DATABASE_PATH="${DATABASE_PATH:-$(read_env_key "$NIA_ENV_FILE" "DATABASE_PATH")}"
DATABASE_PATH="${DATABASE_PATH:-/var/lib/nia/nia.db}"
PORT="${PORT:-$(read_env_key "$NIA_ENV_FILE" "PORT")}"
PORT="${PORT:-3000}"

echo "[nia-restore] Stopping ${NIA_SERVICE}..."
systemctl stop "$NIA_SERVICE"

RESTORE_SUCCEEDED=0
# shellcheck disable=SC2329
cleanup_on_error() {
  if [[ "$RESTORE_SUCCEEDED" -ne 1 ]]; then
    echo "[nia-restore] Restore aborted; ${NIA_SERVICE} remains stopped. Inspect output above before starting." >&2
  fi
}
trap cleanup_on_error EXIT

echo "[nia-restore] Verifying snapshot integrity, quarantining old DB/-wal/-shm, swapping, and rebuilding FTS5..."
RESTORE_OUTPUT="$(node "${NIA_APP_DIR}/dist/cli/restore.js" --snapshot "$SNAPSHOT_PATH" --target "$DATABASE_PATH")"
echo "[nia-restore] ${RESTORE_OUTPUT}"

echo "[nia-restore] Ensuring ownership nia:nia and mode 0600 on ${DATABASE_PATH}..."
chown nia:nia "$DATABASE_PATH"
chmod 600 "$DATABASE_PATH"
rm -f "${DATABASE_PATH}-wal" "${DATABASE_PATH}-shm"

echo "[nia-restore] Starting ${NIA_SERVICE}..."
systemctl start "$NIA_SERVICE"

HEALTH_URL="http://127.0.0.1:${PORT}/api/health"
echo "[nia-restore] Verifying ${HEALTH_URL}..."
for ((attempt = 1; attempt <= HEALTH_RETRIES; attempt++)); do
  if curl -fsS --max-time 3 "$HEALTH_URL" | grep -q '"ok":true'; then
    RESTORE_SUCCEEDED=1
    echo "[nia-restore] Restore verified and ${NIA_SERVICE} is healthy (attempt ${attempt}/${HEALTH_RETRIES})."
    exit 0
  fi
  sleep 1
done

echo "[nia-restore] ERROR: ${NIA_SERVICE} failed /api/health after restore." >&2
echo "[nia-restore] Inspect logs with: journalctl -u ${NIA_SERVICE} -n 50 --no-pager" >&2
exit 1
