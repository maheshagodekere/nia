import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf-8');
}

describe('Ubuntu systemd units, journald config, deploy/restore scripts, and ops guide', () => {
  it('nia.service includes all required unprivileged execution, restart, memory, and sandboxing directives', () => {
    const unit = readRepoFile('deploy/systemd/nia.service');

    const requiredDirectives = [
      'User=nia',
      'Group=nia',
      'WorkingDirectory=/opt/nia',
      'EnvironmentFile=/etc/nia/nia.env',
      'After=network-online.target tailscaled.service',
      'Restart=on-failure',
      'RestartSec=5s',
      'StartLimitBurst=5',
      'StartLimitIntervalSec=120s',
      'TimeoutStopSec=45s',
      'NoNewPrivileges=yes',
      'ProtectSystem=strict',
      'ReadWritePaths=/var/lib/nia /tmp',
      'PrivateTmp=yes',
      'MemoryHigh=2G',
      'MemoryMax=3G',
      'PLAYWRIGHT_BROWSERS_PATH=/var/lib/nia/ms-playwright',
      'OnFailure=nia-notify-failure@%n.service',
    ];

    for (const directive of requiredDirectives) {
      expect(unit, `Missing directive in nia.service: ${directive}`).toContain(directive);
    }

    // Secrets directory /etc/nia must stay outside ReadWritePaths
    const rwLine = unit.split('\n').find((line) => line.startsWith('ReadWritePaths='));
    expect(rwLine).toBeDefined();
    expect(rwLine).not.toContain('/etc/nia');
  });

  it('nia-backup.service and nia-backup.timer configure daily persistent online backups with failure alerting', () => {
    const service = readRepoFile('deploy/systemd/nia-backup.service');
    const timer = readRepoFile('deploy/systemd/nia-backup.timer');

    expect(service).toContain('User=nia');
    expect(service).toContain('Group=nia');
    expect(service).toContain('EnvironmentFile=/etc/nia/nia.env');
    expect(service).toContain('/opt/nia/dist/cli/backup.js');
    expect(service).toContain('OnFailure=nia-notify-failure@%n.service');
    expect(service).toContain('NoNewPrivileges=yes');
    expect(service).toContain('ProtectSystem=strict');
    expect(service).toContain('ReadWritePaths=/var/lib/nia /tmp');

    expect(timer).toContain('OnCalendar=');
    expect(timer).toContain('Persistent=true');
    expect(timer).toContain('WantedBy=timers.target');
  });

  it('nia-ytdlp-update unit and timer update /usr/local/bin/yt-dlp weekly without restarting nia', () => {
    const service = readRepoFile('deploy/systemd/nia-ytdlp-update.service');
    const timer = readRepoFile('deploy/systemd/nia-ytdlp-update.timer');

    expect(service).toContain('ExecStart=/usr/local/bin/yt-dlp -U');
    expect(service).toContain('NoNewPrivileges=yes');
    expect(service).toContain('ProtectSystem=strict');
    expect(service).not.toContain('systemctl restart nia');

    expect(timer).toContain('OnCalendar=Sun');
    expect(timer).toContain('Persistent=true');
    expect(timer).toContain('WantedBy=timers.target');
  });

  it('nia-notify-failure@.service and journald drop-in meet ADR-0008 observability constraints', () => {
    const notifyUnit = readRepoFile('deploy/systemd/nia-notify-failure@.service');
    expect(notifyUnit).toContain('EnvironmentFile=/etc/nia/nia.env');
    expect(notifyUnit).toContain('/opt/nia/scripts/notify-failure.sh %i');
    expect(notifyUnit).toContain('NoNewPrivileges=yes');
    expect(notifyUnit).toContain('ProtectSystem=strict');

    const journald = readRepoFile('deploy/journald/99-nia.conf');
    expect(journald).toContain('[Journal]');
    expect(journald).toContain('SystemMaxUse=200M');
  });

  it('all shell scripts pass bash -n syntax validation and uphold deploy/restore contracts', () => {
    const scripts = [
      'scripts/deploy.sh',
      'scripts/restore.sh',
      'scripts/notify-failure.sh',
    ];

    for (const rel of scripts) {
      const fullPath = path.join(REPO_ROOT, rel);
      expect(fs.existsSync(fullPath), `Missing script: ${rel}`).toBe(true);
      expect(() => execFileSync('bash', ['-n', fullPath], { stdio: 'pipe' })).not.toThrow();
      const mode = fs.statSync(fullPath).mode;
      expect(mode & 0o111, `${rel} should be executable`).not.toBe(0);
    }

    const deploySh = readRepoFile('scripts/deploy.sh');
    expect(deploySh).toContain('git pull --ff-only');
    expect(deploySh).toContain('npm ci');
    expect(deploySh).toContain('npm run build');
    expect(deploySh).toContain('playwright');
    expect(deploySh).toContain('systemctl restart');
    expect(deploySh).toContain('/api/health');
    expect(deploySh).not.toContain('tailscale funnel');

    const restoreSh = readRepoFile('scripts/restore.sh');
    expect(restoreSh).toContain('systemctl stop');
    expect(restoreSh).toContain('dist/cli/restore.js');
    expect(restoreSh).toContain('chown nia:nia');
    expect(restoreSh).toContain('chmod 600');
    expect(restoreSh).toContain('systemctl start');
    expect(restoreSh).toContain('/api/health');

    const notifySh = readRepoFile('scripts/notify-failure.sh');
    expect(notifySh).toContain('TELEGRAM_BOT_TOKEN');
    expect(notifySh).toContain('ALLOWED_TELEGRAM_USER_ID');
    expect(notifySh).toContain('--config -');
  });

  it('Ubuntu ops guide documents Tailnet hardening, Playwright deps, yt-dlp, and restore runbook', () => {
    const doc = readRepoFile('docs/ops/ubuntu-deployment.md');
    expect(doc).toContain('Device Approval');
    expect(doc).toContain('Tailnet Lock');
    expect(doc).toContain('Key Expiry');
    expect(doc).toContain('Grant');
    expect(doc).toContain('Exit Node');
    expect(doc).toContain('npx playwright install-deps chromium');
    expect(doc).toContain('/usr/local/bin/yt-dlp');
    expect(doc).toContain('tailscale serve --bg');
    expect(doc).toContain('tailscale funnel');
    expect(doc).toContain('./scripts/deploy.sh');
    expect(doc).toContain('./scripts/restore.sh');
  });
});
