#!/usr/bin/env bash
set -euo pipefail

# Sends a direct Telegram alert when a Nia systemd unit fails (OnFailure=nia-notify-failure@%n.service).
# Uses curl --config - over stdin so TELEGRAM_BOT_TOKEN never appears in process arguments or logs.

FAILED_UNIT="${1:-unknown.service}"
HOST_NAME="$(hostname -s 2>/dev/null || echo 'ubuntu')"

if [[ -z "${TELEGRAM_BOT_TOKEN:-}" || -z "${ALLOWED_TELEGRAM_USER_ID:-}" ]]; then
  echo "[nia-notify-failure] TELEGRAM_BOT_TOKEN or ALLOWED_TELEGRAM_USER_ID is not set; skipping alert." >&2
  exit 0
fi

ALERT_TEXT="Nia systemd alert on ${HOST_NAME}: unit ${FAILED_UNIT} failed. Inspect with: journalctl -u ${FAILED_UNIT} -n 50 --no-pager"

curl -fsS --max-time 10 --config - >/dev/null <<EOF
url = "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage"
request = "POST"
data-urlencode = "chat_id=${ALLOWED_TELEGRAM_USER_ID}"
data-urlencode = "text=${ALERT_TEXT}"
EOF
