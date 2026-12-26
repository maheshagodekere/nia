import { verifyAndRebuildBookmarksAfterRestore } from '../capabilities/bookmark/restore.js';
import { restoreDatabaseFromSnapshot } from '../shell/restore.js';

function parseArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const snapshotPath =
    parseArgValue(args, '--snapshot') ?? args.find((arg) => !arg.startsWith('--'));
  const targetDbPath =
    parseArgValue(args, '--target') ?? process.env.DATABASE_PATH ?? '/var/lib/nia/nia.db';

  if (!snapshotPath) {
    process.stderr.write('Usage: restore --snapshot <snapshot.db.gz> [--target <nia.db>]\n');
    process.exit(1);
  }

  try {
    const result = await restoreDatabaseFromSnapshot({
      snapshotPath,
      targetDbPath,
      afterRestore: verifyAndRebuildBookmarksAfterRestore,
    });

    process.stdout.write(
      `${JSON.stringify({
        event: 'nia.restore',
        restoredPath: result.restoredPath,
        quarantineDir: result.quarantineDir,
        quarantinedFiles: result.quarantinedFiles,
        integrityOk: result.integrityOk,
        bookmarkCount: result.postRestore.bookmarkCount,
        tagCount: result.postRestore.tagCount,
        ftsRebuilt: result.postRestore.ftsRebuilt,
      })}\n`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Restore failed: ${message}\n`);
    process.exit(1);
  }
}

void main();
