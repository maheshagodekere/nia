#!/usr/bin/env bash
set -euo pipefail

# Idempotent production deploy script for Nia on Ubuntu (ADR-0008)
# Steps: git pull --ff-only -> npm ci -> npm run build -> Playwright check
#        -> systemctl restart nia -> http://127.0.0.1:<PORT>/api/health smoke check

NIA_APP_DIR="${NIA_APP_DIR:-/opt/nia}"
NIA_ENV_FILE="${NIA_ENV_FILE:-/etc/nia/nia.env}"
NIA_SERVICE="${NIA_SERVICE:-nia.service}"
NIA_USER="${NIA_USER:-nia}"
PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-/var/lib/nia/ms-playwright}"
HEALTH_RETRIES="${HEALTH_RETRIES:-20}"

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

PORT="$(read_env_key "$NIA_ENV_FILE" "PORT")"
PORT="${PORT:-3000}"

run_as_nia() {
  if [[ "$(id -u)" -eq 0 ]] && id "$NIA_USER" >/dev/null 2>&1; then
    sudo -u "$NIA_USER" -- "$@"
  else
    "$@"
  fi
}

echo "[nia-deploy] Deploying Nia in ${NIA_APP_DIR}..."
cd "$NIA_APP_DIR"

echo "[nia-deploy] Pulling latest commits (fast-forward only)..."
run_as_nia git pull --ff-only

echo "[nia-deploy] Installing dependencies (npm ci)..."
run_as_nia env PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci

echo "[nia-deploy] Building server and Tag Dashboard SPA (npm run build)..."
run_as_nia npm run build

echo "[nia-deploy] Checking Playwright Chromium installation under ${PLAYWRIGHT_BROWSERS_PATH}..."
PLAYWRIGHT_BIN=""
if [[ -x "${NIA_APP_DIR}/node_modules/.bin/playwright-core" ]]; then
  PLAYWRIGHT_BIN="${NIA_APP_DIR}/node_modules/.bin/playwright-core"
elif [[ -x "${NIA_APP_DIR}/node_modules/.bin/playwright" ]]; then
  PLAYWRIGHT_BIN="${NIA_APP_DIR}/node_modules/.bin/playwright"
fi

if [[ -n "$PLAYWRIGHT_BIN" ]]; then
  export PLAYWRIGHT_BROWSERS_PATH
  run_as_nia env PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH" \
    "$PLAYWRIGHT_BIN" install chromium
else
  echo "[nia-deploy] Playwright package not installed in node_modules; skipping browser binary check."
fi

echo "[nia-deploy] Restarting ${NIA_SERVICE}..."
systemctl restart "$NIA_SERVICE"

HEALTH_URL="http://127.0.0.1:${PORT}/api/health"
echo "[nia-deploy] Running local health smoke check against ${HEALTH_URL}..."
for ((attempt = 1; attempt <= HEALTH_RETRIES; attempt++)); do
  if curl -fsS --max-time 3 "$HEALTH_URL" | grep -q '"ok":true'; then
    echo "[nia-deploy] Health check passed on attempt ${attempt}/${HEALTH_RETRIES}."
    exit 0
  fi
  sleep 1
done

echo "[nia-deploy] ERROR: ${HEALTH_URL} failed health check after ${HEALTH_RETRIES}s." >&2
echo "[nia-deploy] Inspect logs with: journalctl -u ${NIA_SERVICE} -n 50 --no-pager" >&2
exit 1
