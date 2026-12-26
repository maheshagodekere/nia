import { runOnlineBackup } from '../shell/backup.js';

function parseArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

async function pingHealthcheck(url: string): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    await fetch(url, { method: 'GET', signal: controller.signal });
  } catch {
    // Best-effort healthcheck ping
  } finally {
    clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dbPath =
    parseArgValue(args, '--db') ?? process.env.DATABASE_PATH ?? '/var/lib/nia/nia.db';
  const backupDir =
    parseArgValue(args, '--backup-dir') ?? process.env.BACKUP_DIR ?? '/var/lib/nia/backups';
  const remoteTarget =
    parseArgValue(args, '--remote') ?? process.env.BACKUP_REMOTE_TARGET ?? undefined;
  const backupHealthcheckUrl = process.env.BACKUP_HEALTHCHECK_PING_URL?.trim() || undefined;

  const result = await runOnlineBackup({
    dbPath,
    backupDir,
    remoteTarget,
  });

  process.stdout.write(
    `${JSON.stringify({
      event: 'nia.backup',
      timestamp: result.timestamp,
      status: result.status,
      filename: result.filename,
      sizeBytes: result.sizeBytes,
      remoteSyncStatus: result.remoteSyncStatus,
      prunedCount: result.prunedFiles.length,
      error: result.error,
    })}\n`,
  );

  if (result.status !== 'ok') {
    process.exit(1);
  }

  if (backupHealthcheckUrl) {
    await pingHealthcheck(backupHealthcheckUrl);
  }
}

void main();
