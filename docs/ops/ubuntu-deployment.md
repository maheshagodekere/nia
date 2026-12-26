# Nia Ubuntu Deployment, Tailnet Hardening & Recovery Guide

This runbook covers single-user Ubuntu PC provisioning, `systemd` supervision, Tailscale Serve hardening, updates, and verified SQLite backup/restore for Nia ([ADR-0005](../adr/0005-tag-dashboard-remote-access-and-auth.md), [ADR-0008](../adr/0008-ubuntu-deployment-supervision-secrets-backups-and-observability.md)).

## 1. Host Prerequisites & Directory Layout

Create a dedicated unprivileged `nia` system user and strict directory layout:

```bash
sudo useradd --system --home-dir /var/lib/nia --shell /usr/sbin/nologin nia
sudo install -d -o root -g nia -m 0750 /etc/nia
sudo install -d -o nia -g nia -m 0750 /var/lib/nia /var/lib/nia/backups /var/lib/nia/ms-playwright
sudo install -d -o nia -g nia -m 0755 /opt/nia
```

Install runtime tools:

- **Node.js LTS (>= 22.x):** install via NodeSource or official binaries so `/usr/bin/node` is Node 22+.
- **Standalone `yt-dlp`:** install the official binary to `/usr/local/bin/yt-dlp` (do **not** use Ubuntu `apt` `yt-dlp`, which lags behind YouTube changes):
  ```bash
  sudo curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
  sudo chmod 0755 /usr/local/bin/yt-dlp
  ```
- **Playwright Chromium system dependencies (one-time as root):**
  ```bash
  cd /opt/nia
  sudo npx playwright install-deps chromium
  sudo -u nia PLAYWRIGHT_BROWSERS_PATH=/var/lib/nia/ms-playwright npx playwright install chromium
  ```

## 2. Tailscale & Tailnet Hardening

Nia binds exclusively to `127.0.0.1:<PORT>` and is exposed privately via `tailscale serve` MagicDNS HTTPS (`https://<machine>.<tailnet>.ts.net`). **Never enable `tailscale funnel`** (which would expose your personal **Tag Dashboard** to the public internet).

Apply these Tailnet controls in the Tailscale admin console:

1. **Device Approval / Tailnet Lock:** enable **Device Approval** (or **Tailnet Lock**) so unknown devices cannot silently join your Tailnet.
2. **Key Expiry:** disable **Key Expiry** *only* on the dedicated Ubuntu PC running Nia; keep key expiry enabled on personal laptops and phones.
3. **Least-Privilege Tailscale Grant:** scope access in your Tailnet policy file using a **Grant** allowing only your personal user identity to reach the Nia host on HTTPS (`443`).
4. **Split-DNS Mobile Access (No Exit Node):** on phone, enable **iOS VPN On Demand** or **Android Always-on VPN / Quick Settings** without selecting an **Exit Node**, so only Tailnet MagicDNS traffic routes over WireGuard.

Configure persistent local ingress (persists across reboots via `tailscaled`):

```bash
sudo tailscale serve --bg http://127.0.0.1:3000
tailscale serve status
```

## 3. Interactive SSH Setup (`npm run setup`)

Clone Nia into `/opt/nia`, install dependencies, build, and run the interactive SSH provisioning wizard (there is intentionally no live web `/wizard` route):

```bash
cd /opt/nia
npm ci
npm run build
sudo npm run setup
```

The setup CLI:
- Auto-detects the Tailscale MagicDNS HTTPS URL (`DASHBOARD_BASE_URL`) and login via `tailscale status --json`.
- Live-validates `TELEGRAM_BOT_TOKEN` via Telegram `getMe` and validates `GEMINI_API_KEY` + `LLM_MODEL` and the full Zod schema.
- Atomically writes `/etc/nia/nia.env` (`root:nia`, `chmod 0640`) without ever printing secrets to stdout/stderr.
- Optionally configures persistent `tailscale serve --bg http://127.0.0.1:<PORT>`.

## 4. Install `systemd` Units & Bounded `journald` Config

```bash
sudo cp /opt/nia/deploy/systemd/nia.service /etc/systemd/system/
sudo cp /opt/nia/deploy/systemd/nia-backup.service /etc/systemd/system/
sudo cp /opt/nia/deploy/systemd/nia-backup.timer /etc/systemd/system/
sudo cp /opt/nia/deploy/systemd/nia-ytdlp-update.service /etc/systemd/system/
sudo cp /opt/nia/deploy/systemd/nia-ytdlp-update.timer /etc/systemd/system/
sudo cp /opt/nia/deploy/systemd/nia-notify-failure@.service /etc/systemd/system/

sudo install -d /etc/systemd/journald.conf.d
sudo cp /opt/nia/deploy/journald/99-nia.conf /etc/systemd/journald.conf.d/

sudo systemctl daemon-reload
sudo systemctl restart systemd-journald
sudo systemctl enable --now nia.service nia-backup.timer nia-ytdlp-update.timer
```

Verify service health and timers:

```bash
curl -fsS http://127.0.0.1:3000/api/health
systemctl status nia.service
systemctl list-timers 'nia-*'
journalctl -u nia -n 50 --no-pager
```

## 5. Deploying Updates

Deploys are always explicit (never unattended auto-updates):

```bash
sudo /opt/nia/scripts/deploy.sh
```

`./scripts/deploy.sh` runs `git pull --ff-only` → `npm ci` → `npm run build` → Playwright Chromium binary check → `systemctl restart nia` → local `http://127.0.0.1:<PORT>/api/health` smoke check. Pending Drizzle migrations run automatically at boot *after* an automatic verified pre-migration `VACUUM INTO` snapshot is written to `/var/lib/nia/backups/`.

## 6. Online SQLite Backups & Verified Restore

- Daily backups run via `nia-backup.timer` (`node /opt/nia/dist/cli/backup.js` as user `nia`), executing `VACUUM INTO` → `PRAGMA integrity_check` → gzip (`chmod 600`) → retaining **7 daily + 4 weekly (Sunday)** snapshots in `/var/lib/nia/backups/` → optional off-machine `rclone`/`rsync` sync (`BACKUP_REMOTE_TARGET`) → atomic `/var/lib/nia/backups/last-backup.json` + `shell_state` telemetry.
- Trigger a manual backup at any time:
  ```bash
  sudo systemctl start nia-backup.service
  cat /var/lib/nia/backups/last-backup.json
  ```
- Restore from any `.db.gz` snapshot:
  ```bash
  sudo /opt/nia/scripts/restore.sh /var/lib/nia/backups/nia-YYYY-MM-DD-HHMMSS.db.gz
  ```
  `./scripts/restore.sh` stops `nia.service`, verifies `PRAGMA integrity_check`, rebuilds `bookmarks_fts`, quarantines existing `nia.db*` (`-wal`/`-shm`), installs the verified DB with `nia:nia` `0600`, restarts `nia.service`, and verifies `/api/health` plus exact **Bookmark** and **Tag** counts.
