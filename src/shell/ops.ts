import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { BackupStatusRecord } from './backup.js';
import type { Capability, CapabilityOpsAlert, CapabilityStatus } from './capability.js';
import { systemClock, type Clock } from './clock.js';
import { classifyLlmError, type LlmClient, type LlmError } from './llm.js';
import type { ShellLogger } from './logger.js';
import type {
  TelegramApiClient,
  TelegramPollerHealth,
  TelegramPollErrorEvent,
} from './telegram.js';

export const ONE_HOUR_MS = 60 * 60 * 1000;
export const ONE_GIB_BYTES = 1024 ** 3;
export const STALE_BACKUP_HOURS = 36;
export const STALE_BACKUP_THRESHOLD_MS = STALE_BACKUP_HOURS * ONE_HOUR_MS;
export const LOW_DISK_FREE_PERCENT = 10;
export const LOW_DISK_FREE_BYTES = ONE_GIB_BYTES;
export const OPS_ALERT_COOLDOWN_MS = 12 * ONE_HOUR_MS;
export const OPS_ALERT_KEY_PREFIX = 'ops.alert_last_sent.';
export const DEFAULT_OPS_CHECK_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_HEALTHCHECK_INTERVAL_MS = 5 * 60 * 1000;
export const LLM_CONSECUTIVE_ERROR_THRESHOLD = 3;
export const POLLER_CONSECUTIVE_ERROR_THRESHOLD = 3;

export interface DiskStatsSample {
  readonly totalBytes: number;
  readonly freeBytes: number;
}

export type DiskStatsProvider = (
  dirPath: string,
) => Promise<DiskStatsSample | null> | DiskStatsSample | null;

export interface MemoryStatsSample {
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly heapTotalBytes: number;
  readonly systemTotalBytes: number;
  readonly systemFreeBytes: number;
}

export type MemoryStatsProvider = () => MemoryStatsSample;

export interface HostStatusInfo {
  readonly uptimeSeconds: number;
  readonly startedAt: number;
  readonly memory: MemoryStatsSample;
  readonly sqliteSizeBytes: number | null;
}

export interface DiskStatusInfo {
  readonly path: string;
  readonly totalBytes: number;
  readonly freeBytes: number;
  readonly freePercent: number;
  readonly lowDisk: boolean;
}

export interface BackupHealthInfo {
  readonly status: 'ok' | 'stale' | 'failed' | 'unknown';
  readonly lastBackupAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly ageHours: number | null;
  readonly sizeBytes: number | null;
  readonly filename: string | null;
  readonly remoteSyncStatus: string | null;
  readonly stale: boolean;
  readonly failed: boolean;
  readonly error: string | null;
}

export interface ShellStatusWarning {
  readonly id: string;
  readonly severity: 'warning' | 'critical';
  readonly message: string;
}

export interface ShellStatusReport {
  readonly ok: boolean;
  readonly timestamp: number;
  readonly host: HostStatusInfo;
  readonly disk: DiskStatusInfo | null;
  readonly backup: BackupHealthInfo;
  readonly telegramPoller: TelegramPollerHealth;
  readonly warnings: readonly ShellStatusWarning[];
  readonly capabilities: Record<string, CapabilityStatus>;
}

export interface ShellStatusCollectorOptions {
  readonly sqlite: Database.Database;
  readonly capabilities: readonly Capability[];
  readonly getPollerHealth: () => TelegramPollerHealth;
  readonly clock?: Clock;
  readonly startedAt?: number;
  readonly databasePath?: string;
  readonly dataDir?: string;
  readonly backupDir?: string;
  readonly getDiskStats?: DiskStatsProvider;
  readonly getMemoryStats?: MemoryStatsProvider;
}

export function defaultGetMemoryStats(): MemoryStatsSample {
  const mem = process.memoryUsage();
  return {
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    heapTotalBytes: mem.heapTotal,
    systemTotalBytes: os.totalmem(),
    systemFreeBytes: os.freemem(),
  };
}

export function defaultGetDiskStats(dirPath: string): DiskStatsSample | null {
  try {
    const statPath = fs.existsSync(dirPath) ? dirPath : path.dirname(dirPath);
    if (!fs.existsSync(statPath)) return null;
    const stats = fs.statfsSync(statPath);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes)) {
      return null;
    }
    return {
      totalBytes,
      freeBytes: Math.max(0, freeBytes),
    };
  } catch {
    return null;
  }
}

export function readSqliteSizeBytes(
  sqlite: Database.Database,
  databasePath?: string,
): number | null {
  if (databasePath && databasePath !== ':memory:') {
    try {
      let total = 0;
      if (fs.existsSync(databasePath)) {
        total += fs.statSync(databasePath).size;
      }
      const walPath = `${databasePath}-wal`;
      if (fs.existsSync(walPath)) {
        total += fs.statSync(walPath).size;
      }
      if (total > 0) return total;
    } catch {
      // Fall through to SQLite pragma calculation
    }
  }

  try {
    if (!sqlite.open) return null;
    const pageCount = Number(sqlite.pragma('page_count', { simple: true }));
    const pageSize = Number(sqlite.pragma('page_size', { simple: true }));
    if (Number.isFinite(pageCount) && Number.isFinite(pageSize) && pageCount >= 0 && pageSize > 0) {
      return pageCount * pageSize;
    }
    return null;
  } catch {
    return null;
  }
}

function readShellStateValue(sqlite: Database.Database, key: string): string | null {
  try {
    if (!sqlite.open) return null;
    const row = sqlite
      .prepare('SELECT value FROM shell_state WHERE key = ?')
      .get(key) as { value?: string } | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  } catch {
    return null;
  }
}

export function readBackupHealth(options: {
  readonly sqlite: Database.Database;
  readonly backupDir?: string;
  readonly nowMs: number;
}): BackupHealthInfo {
  const { sqlite, backupDir, nowMs } = options;

  const stateSuccessRaw = readShellStateValue(sqlite, 'backup.last_success_at');
  const stateFailureRaw = readShellStateValue(sqlite, 'backup.last_failure_at');
  const stateError = readShellStateValue(sqlite, 'backup.last_error');
  const stateSizeRaw = readShellStateValue(sqlite, 'backup.last_size_bytes');

  const stateSuccessMs = stateSuccessRaw ? Number(stateSuccessRaw) : null;
  const stateFailureMs = stateFailureRaw ? Number(stateFailureRaw) : null;
  const stateSizeBytes = stateSizeRaw ? Number(stateSizeRaw) : null;

  let record: BackupStatusRecord | null = null;
  let corruptRecordError: string | null = null;

  if (backupDir) {
    const statusPath = path.join(backupDir, 'last-backup.json');
    if (fs.existsSync(statusPath)) {
      try {
        const raw = fs.readFileSync(statusPath, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<BackupStatusRecord>;
        if (parsed && (parsed.status === 'ok' || parsed.status === 'failed')) {
          record = {
            timestamp: typeof parsed.timestamp === 'string' ? parsed.timestamp : new Date(nowMs).toISOString(),
            status: parsed.status,
            sizeBytes: typeof parsed.sizeBytes === 'number' ? parsed.sizeBytes : null,
            filename: typeof parsed.filename === 'string' ? parsed.filename : null,
            remoteSyncStatus: parsed.remoteSyncStatus ?? 'skipped',
            error: typeof parsed.error === 'string' ? parsed.error : undefined,
          };
        } else {
          corruptRecordError = 'last-backup.json has invalid status schema';
        }
      } catch (err) {
        corruptRecordError = `Failed to parse last-backup.json: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  if (corruptRecordError) {
    return {
      status: 'failed',
      lastBackupAt: null,
      lastSuccessAt:
        stateSuccessMs && Number.isFinite(stateSuccessMs)
          ? new Date(stateSuccessMs).toISOString()
          : null,
      ageHours:
        stateSuccessMs && Number.isFinite(stateSuccessMs)
          ? Math.max(0, (nowMs - stateSuccessMs) / ONE_HOUR_MS)
          : null,
      sizeBytes: null,
      filename: null,
      remoteSyncStatus: null,
      stale: false,
      failed: true,
      error: corruptRecordError,
    };
  }

  if (record) {
    const parsedRecordMs = Date.parse(record.timestamp);
    const recordMs = Number.isFinite(parsedRecordMs) ? parsedRecordMs : null;

    if (record.status === 'failed') {
      const lastSuccessMs =
        stateSuccessMs && Number.isFinite(stateSuccessMs) ? stateSuccessMs : null;
      const ageHours =
        lastSuccessMs !== null ? Math.max(0, (nowMs - lastSuccessMs) / ONE_HOUR_MS) : null;
      const stale = lastSuccessMs !== null && nowMs - lastSuccessMs > STALE_BACKUP_THRESHOLD_MS;

      return {
        status: 'failed',
        lastBackupAt: record.timestamp,
        lastSuccessAt: lastSuccessMs !== null ? new Date(lastSuccessMs).toISOString() : null,
        ageHours: ageHours !== null ? Number(ageHours.toFixed(1)) : null,
        sizeBytes: record.sizeBytes,
        filename: record.filename,
        remoteSyncStatus: record.remoteSyncStatus,
        stale,
        failed: true,
        error: record.error ?? stateError ?? 'Backup failed',
      };
    }

    const ageMs = recordMs !== null ? Math.max(0, nowMs - recordMs) : null;
    const ageHours = ageMs !== null ? Number((ageMs / ONE_HOUR_MS).toFixed(1)) : null;
    const stale = ageMs !== null && ageMs > STALE_BACKUP_THRESHOLD_MS;

    return {
      status: stale ? 'stale' : 'ok',
      lastBackupAt: record.timestamp,
      lastSuccessAt: record.timestamp,
      ageHours,
      sizeBytes: record.sizeBytes,
      filename: record.filename,
      remoteSyncStatus: record.remoteSyncStatus,
      stale,
      failed: false,
      error: null,
    };
  }

  // Fallback to shell_state backup telemetry when last-backup.json is absent
  const hasStateSuccess = stateSuccessMs !== null && Number.isFinite(stateSuccessMs);
  const hasStateFailure = stateFailureMs !== null && Number.isFinite(stateFailureMs);

  if (hasStateFailure && (!hasStateSuccess || stateFailureMs! >= stateSuccessMs!)) {
    const ageHours = hasStateSuccess
      ? Number((Math.max(0, nowMs - stateSuccessMs!) / ONE_HOUR_MS).toFixed(1))
      : null;
    const stale = hasStateSuccess && nowMs - stateSuccessMs! > STALE_BACKUP_THRESHOLD_MS;
    return {
      status: 'failed',
      lastBackupAt: new Date(stateFailureMs!).toISOString(),
      lastSuccessAt: hasStateSuccess ? new Date(stateSuccessMs!).toISOString() : null,
      ageHours,
      sizeBytes: stateSizeBytes && Number.isFinite(stateSizeBytes) ? stateSizeBytes : null,
      filename: null,
      remoteSyncStatus: null,
      stale,
      failed: true,
      error: stateError ?? 'Backup failed',
    };
  }

  if (hasStateSuccess) {
    const ageMs = Math.max(0, nowMs - stateSuccessMs!);
    const ageHours = Number((ageMs / ONE_HOUR_MS).toFixed(1));
    const stale = ageMs > STALE_BACKUP_THRESHOLD_MS;
    return {
      status: stale ? 'stale' : 'ok',
      lastBackupAt: new Date(stateSuccessMs!).toISOString(),
      lastSuccessAt: new Date(stateSuccessMs!).toISOString(),
      ageHours,
      sizeBytes: stateSizeBytes && Number.isFinite(stateSizeBytes) ? stateSizeBytes : null,
      filename: null,
      remoteSyncStatus: null,
      stale,
      failed: false,
      error: null,
    };
  }

  return {
    status: 'unknown',
    lastBackupAt: null,
    lastSuccessAt: null,
    ageHours: null,
    sizeBytes: null,
    filename: null,
    remoteSyncStatus: null,
    stale: false,
    failed: false,
    error: null,
  };
}

export function buildDashboardWarnings(
  backup: BackupHealthInfo,
  disk: DiskStatusInfo | null,
): ShellStatusWarning[] {
  const warnings: ShellStatusWarning[] = [];

  if (backup.failed) {
    warnings.push({
      id: 'backup_failed',
      severity: 'critical',
      message: backup.error
        ? `Last backup failed: ${backup.error.slice(0, 120)}`
        : 'Last SQLite backup failed',
    });
  } else if (backup.stale) {
    const ageLabel = backup.ageHours !== null ? `${Math.round(backup.ageHours)}h ago` : '>36h ago';
    warnings.push({
      id: 'backup_stale',
      severity: 'warning',
      message: `Backup stale (last backup ${ageLabel})`,
    });
  }

  if (disk?.lowDisk) {
    const freeGb = (disk.freeBytes / ONE_GIB_BYTES).toFixed(2);
    warnings.push({
      id: 'low_disk',
      severity: 'critical',
      message: `Low disk space (${freeGb} GB / ${disk.freePercent.toFixed(1)}% free)`,
    });
  }

  return warnings;
}

export function resolveDataAndBackupDirs(options: {
  readonly databasePath?: string;
  readonly dataDir?: string;
  readonly backupDir?: string;
}): { readonly dataDir: string; readonly backupDir: string | undefined } {
  const derivedDataDir =
    options.dataDir ??
    (options.databasePath && options.databasePath !== ':memory:'
      ? path.dirname(path.resolve(options.databasePath))
      : '/var/lib/nia');

  const resolvedBackupDir =
    options.backupDir ??
    (options.dataDir || (options.databasePath && options.databasePath !== ':memory:')
      ? path.join(derivedDataDir, 'backups')
      : undefined);

  return {
    dataDir: derivedDataDir,
    backupDir: resolvedBackupDir,
  };
}

export async function collectShellStatusReport(
  options: ShellStatusCollectorOptions,
): Promise<ShellStatusReport> {
  const clock = options.clock ?? systemClock;
  const nowMs = clock.now();
  const startedAt = options.startedAt ?? nowMs;
  const memory = (options.getMemoryStats ?? defaultGetMemoryStats)();
  const { dataDir, backupDir } = resolveDataAndBackupDirs(options);

  let dbHealthy = true;
  try {
    options.sqlite.prepare('SELECT 1').get();
  } catch {
    dbHealthy = false;
  }

  const sqliteSizeBytes = readSqliteSizeBytes(options.sqlite, options.databasePath);

  const diskSample = await (options.getDiskStats ?? defaultGetDiskStats)(dataDir);
  const disk: DiskStatusInfo | null = diskSample
    ? (() => {
        const freePercent =
          diskSample.totalBytes > 0
            ? Number(((diskSample.freeBytes / diskSample.totalBytes) * 100).toFixed(1))
            : 0;
        const lowDisk =
          freePercent < LOW_DISK_FREE_PERCENT || diskSample.freeBytes < LOW_DISK_FREE_BYTES;
        return {
          path: dataDir,
          totalBytes: diskSample.totalBytes,
          freeBytes: diskSample.freeBytes,
          freePercent,
          lowDisk,
        };
      })()
    : null;

  const backup = readBackupHealth({
    sqlite: options.sqlite,
    backupDir,
    nowMs,
  });

  const telegramPoller = options.getPollerHealth();

  // Strictly aggregate Capabilities through Capability.getStatus?() (ADR-0003)
  const capabilityStatuses: Record<string, CapabilityStatus> = {};
  let allCapabilitiesOk = true;
  for (const capability of options.capabilities) {
    if (!capability.getStatus) continue;
    try {
      const status = await capability.getStatus();
      capabilityStatuses[capability.metadata.id] = status;
      if (!status.ok) {
        allCapabilitiesOk = false;
      }
    } catch (error) {
      allCapabilitiesOk = false;
      capabilityStatuses[capability.metadata.id] = {
        ok: false,
        summary: `Status check error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const warnings = buildDashboardWarnings(backup, disk);
  const pollerDegraded =
    telegramPoller.conflictStreak > 0 || telegramPoller.consecutiveErrors >= 3;

  const ok =
    dbHealthy &&
    !backup.failed &&
    !backup.stale &&
    !(disk?.lowDisk ?? false) &&
    !pollerDegraded &&
    allCapabilitiesOk;

  return {
    ok,
    timestamp: nowMs,
    host: {
      uptimeSeconds: Math.max(0, Math.floor((nowMs - startedAt) / 1000)),
      startedAt,
      memory,
      sqliteSizeBytes,
    },
    disk,
    backup,
    telegramPoller,
    warnings,
    capabilities: capabilityStatuses,
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const days = Math.floor(s / 86_400);
  const hours = Math.floor((s % 86_400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${s % 60}s`;
  return `${s}s`;
}

function formatBytes(bytes: number): string {
  if (bytes >= ONE_GIB_BYTES) return `${(bytes / ONE_GIB_BYTES).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function formatStatusHtml(
  report: ShellStatusReport,
  capabilities: readonly Capability[],
): string {
  const lines: string[] = [];
  const headerBadge = report.ok ? '✅ OK' : '⚠️ Degraded';
  lines.push(`<b>Nia Status · ${headerBadge}</b>`);
  lines.push('');

  // Host
  const ramText = `${formatBytes(report.host.memory.rssBytes)} RSS`;
  const dbSizeText =
    report.host.sqliteSizeBytes !== null ? formatBytes(report.host.sqliteSizeBytes) : 'n/a';
  lines.push(
    `<b>Host:</b> up ${escapeHtml(formatDuration(report.host.uptimeSeconds))} · RAM ${escapeHtml(ramText)} · SQLite ${escapeHtml(dbSizeText)}`,
  );

  // Disk
  if (report.disk) {
    const diskIcon = report.disk.lowDisk ? '⚠️ ' : '';
    lines.push(
      `<b>Disk:</b> ${diskIcon}${escapeHtml(formatBytes(report.disk.freeBytes))} / ${escapeHtml(formatBytes(report.disk.totalBytes))} free (${report.disk.freePercent.toFixed(1)}%)`,
    );
  } else {
    lines.push('<b>Disk:</b> unavailable');
  }

  // Backup
  if (report.backup.status === 'ok') {
    const age = report.backup.ageHours !== null ? `${report.backup.ageHours}h ago` : 'recent';
    const size =
      report.backup.sizeBytes !== null ? ` · ${formatBytes(report.backup.sizeBytes)}` : '';
    lines.push(`<b>Backup:</b> OK (${escapeHtml(age)}${escapeHtml(size)})`);
  } else if (report.backup.status === 'stale') {
    const age = report.backup.ageHours !== null ? `${report.backup.ageHours}h ago` : '>36h ago';
    lines.push(`<b>Backup:</b> ⚠️ Stale (${escapeHtml(age)})`);
  } else if (report.backup.status === 'failed') {
    const errText = report.backup.error ? ` — ${escapeHtml(report.backup.error.slice(0, 120))}` : '';
    lines.push(`<b>Backup:</b> ❌ Failed${errText}`);
  } else {
    lines.push('<b>Backup:</b> No backup recorded yet');
  }

  // Telegram Poller
  const poller = report.telegramPoller;
  const lastPollDesc =
    poller.lastPollAt !== null
      ? `${formatDuration((report.timestamp - poller.lastPollAt) / 1000)} ago`
      : 'never';
  if (poller.conflictStreak > 0) {
    lines.push(
      `<b>Poller:</b> ⚠️ 409 Conflict streak (${poller.conflictStreak}) · last poll ${escapeHtml(lastPollDesc)}`,
    );
  } else if (poller.consecutiveErrors > 0) {
    lines.push(
      `<b>Poller:</b> ⚠️ ${poller.consecutiveErrors} error(s) · last poll ${escapeHtml(lastPollDesc)}`,
    );
  } else {
    lines.push(`<b>Poller:</b> OK · last poll ${escapeHtml(lastPollDesc)}`);
  }

  // Capabilities
  const capsWithStatus = capabilities.filter((cap) => report.capabilities[cap.metadata.id]);
  if (capsWithStatus.length > 0) {
    lines.push('');
    lines.push('<b>Capabilities:</b>');
    for (const cap of capsWithStatus) {
      const st = report.capabilities[cap.metadata.id]!;
      const icon = st.ok ? '•' : '⚠️';
      const summary = st.summary ?? (st.ok ? 'OK' : 'Degraded');
      lines.push(`${icon} <b>${escapeHtml(cap.metadata.name)}:</b> ${escapeHtml(summary)}`);

      const metrics = st.metrics as
        | {
            captures?: {
              queued?: number;
              extracting?: number;
              summarizing?: number;
              failed?: number;
            };
            lastLlmError?: { code?: string; message?: string } | null;
          }
        | undefined;
      if (metrics?.captures) {
        const c = metrics.captures;
        lines.push(
          `  Captures: ${c.queued ?? 0} queued · ${c.extracting ?? 0} extracting · ${c.summarizing ?? 0} summarizing · ${c.failed ?? 0} failed`,
        );
      }
      if (metrics?.lastLlmError?.code) {
        lines.push(
          `  Last LLM error: <code>${escapeHtml(metrics.lastLlmError.code)}</code> — ${escapeHtml(
            (metrics.lastLlmError.message ?? '').slice(0, 120),
          )}`,
        );
      }
    }
  }

  if (report.warnings.length > 0) {
    lines.push('');
    lines.push('<b>Warnings:</b>');
    for (const w of report.warnings) {
      lines.push(`• ⚠️ ${escapeHtml(w.message)}`);
    }
  }

  return lines.join('\n');
}

export type HealthcheckPingFetch = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

export interface OpsMonitorOptions {
  readonly sqlite: Database.Database;
  readonly telegram: TelegramApiClient;
  readonly allowedTelegramUserId: number;
  readonly getStatusReport: () => Promise<ShellStatusReport>;
  readonly clock?: Clock;
  readonly logger?: ShellLogger;
  readonly cooldownMs?: number;
  readonly opsCheckIntervalMs?: number;
  readonly healthcheckPingUrl?: string;
  readonly healthcheckIntervalMs?: number;
  readonly pingFetch?: HealthcheckPingFetch;
}

export interface OpsMonitor {
  checkNow(): Promise<ShellStatusReport>;
  pingHealthcheckNow(): Promise<boolean>;
  dispatchAlert(alertType: string, title: string, detail: string): Promise<boolean>;
  recordLlmSuccess(): void;
  recordLlmError(error: LlmError): Promise<void>;
  recordCapabilityAlert(alert: CapabilityOpsAlert): Promise<void>;
  recordPollerError(event: TelegramPollErrorEvent): Promise<void>;
  wrapLlmClient(client: LlmClient): LlmClient;
  start(): void;
  stop(): Promise<void>;
}

function writeShellStateValue(
  sqlite: Database.Database,
  key: string,
  value: string,
  nowMs: number,
): void {
  if (!sqlite.open) return;
  const tx = sqlite.transaction(() => {
    sqlite
      .prepare(
        `INSERT INTO shell_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, nowMs);
  });
  tx.immediate();
}

function titleForCapabilityAlert(key: string): string {
  switch (key) {
    case 'yt_dlp_consecutive_failures':
      return 'yt-dlp extraction failures';
    default:
      return key.replace(/_/g, ' ');
  }
}

export function createOpsMonitor(options: OpsMonitorOptions): OpsMonitor {
  const clock = options.clock ?? systemClock;
  const cooldownMs = options.cooldownMs ?? OPS_ALERT_COOLDOWN_MS;
  const opsCheckIntervalMs = options.opsCheckIntervalMs ?? DEFAULT_OPS_CHECK_INTERVAL_MS;
  const healthcheckIntervalMs =
    options.healthcheckIntervalMs ?? DEFAULT_HEALTHCHECK_INTERVAL_MS;
  const pingFetch: HealthcheckPingFetch =
    options.pingFetch ?? ((url, init) => fetch(url, init));

  let consecutiveLlmErrors = 0;
  let running = false;
  let opsTimer: ReturnType<typeof setInterval> | null = null;
  let healthcheckTimer: ReturnType<typeof setInterval> | null = null;
  let stopController: AbortController | null = null;
  const inFlightAlertKeys = new Set<string>();
  const pendingTasks = new Set<Promise<unknown>>();

  function trackTask<T>(promise: Promise<T>): Promise<T> {
    pendingTasks.add(promise);
    void promise.finally(() => {
      pendingTasks.delete(promise);
    });
    return promise;
  }

  function isWithinCooldown(alertType: string, nowMs: number): boolean {
    const raw = readShellStateValue(options.sqlite, `${OPS_ALERT_KEY_PREFIX}${alertType}`);
    if (!raw) return false;
    const lastSentAt = Number(raw);
    if (!Number.isFinite(lastSentAt)) return false;
    return nowMs - lastSentAt < cooldownMs;
  }

  async function dispatchAlert(
    alertType: string,
    title: string,
    detail: string,
  ): Promise<boolean> {
    if (!options.sqlite.open) return false;
    const nowMs = clock.now();
    if (inFlightAlertKeys.has(alertType) || isWithinCooldown(alertType, nowMs)) {
      return false;
    }

    inFlightAlertKeys.add(alertType);
    try {
      const text = `⚠️ <b>Nia Ops Alert · ${escapeHtml(title)}</b>\n${escapeHtml(detail)}`;
      await options.telegram.sendMessage({
        chat_id: options.allowedTelegramUserId,
        text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
      writeShellStateValue(
        options.sqlite,
        `${OPS_ALERT_KEY_PREFIX}${alertType}`,
        String(nowMs),
        nowMs,
      );
      options.logger?.warn({ alertType, title }, 'Dispatched proactive Telegram ops alert');
      return true;
    } catch (error) {
      options.logger?.error(
        { alertType, err: error },
        'Failed to dispatch proactive Telegram ops alert',
      );
      return false;
    } finally {
      inFlightAlertKeys.delete(alertType);
    }
  }

  function recordLlmSuccess(): void {
    consecutiveLlmErrors = 0;
  }

  async function recordLlmError(error: LlmError): Promise<void> {
    consecutiveLlmErrors += 1;

    if (error.code === 'llm_auth_error') {
      await dispatchAlert(
        'llm_auth_error',
        'Gemini auth error',
        `Gemini API returned an authentication error (${error.httpStatus ?? '401/403'}). Check GEMINI_API_KEY and tap Retry LLM on failed Captures. (${error.message.slice(0, 160)})`,
      );
    }

    if (consecutiveLlmErrors >= LLM_CONSECUTIVE_ERROR_THRESHOLD) {
      await dispatchAlert(
        'llm_consecutive_errors',
        'Consecutive LLM errors',
        `${consecutiveLlmErrors} consecutive LLM failures detected (latest: ${error.code} — ${error.message.slice(0, 160)}).`,
      );
    }
  }

  async function recordCapabilityAlert(alert: CapabilityOpsAlert): Promise<void> {
    await dispatchAlert(alert.key, titleForCapabilityAlert(alert.key), alert.message);
  }

  async function recordPollerError(event: TelegramPollErrorEvent): Promise<void> {
    if (event.status === 409) {
      await dispatchAlert(
        'telegram_poller_error',
        'Telegram poller 409 conflict',
        `getUpdates returned 409 Conflict (streak: ${event.conflictStreak}). Ensure only one Nia instance is polling this bot token.`,
      );
    } else if (event.consecutiveErrors >= POLLER_CONSECUTIVE_ERROR_THRESHOLD) {
      await dispatchAlert(
        'telegram_poller_error',
        'Telegram poller errors',
        `${event.consecutiveErrors} consecutive getUpdates errors (latest: ${event.message.slice(0, 160)}).`,
      );
    }
  }

  async function checkNow(): Promise<ShellStatusReport> {
    const report = await options.getStatusReport();

    if (report.backup.failed) {
      await dispatchAlert(
        'backup_failed',
        'Backup failed',
        report.backup.error
          ? `Last SQLite backup failed: ${report.backup.error.slice(0, 180)}`
          : 'Last SQLite backup failed.',
      );
    } else if (report.backup.stale) {
      const ageLabel =
        report.backup.ageHours !== null ? `${report.backup.ageHours}h` : '>36h';
      await dispatchAlert(
        'backup_stale',
        'Backup stale',
        `No successful SQLite backup in ${ageLabel} (threshold: ${STALE_BACKUP_HOURS}h).`,
      );
    }

    if (report.disk?.lowDisk) {
      await dispatchAlert(
        'low_disk',
        'Low disk space',
        `${report.disk.path} has only ${formatBytes(report.disk.freeBytes)} (${report.disk.freePercent.toFixed(1)}%) free.`,
      );
    }

    if (report.telegramPoller.conflictStreak > 0) {
      await dispatchAlert(
        'telegram_poller_error',
        'Telegram poller 409 conflict',
        `getUpdates 409 Conflict streak: ${report.telegramPoller.conflictStreak}.`,
      );
    } else if (report.telegramPoller.consecutiveErrors >= POLLER_CONSECUTIVE_ERROR_THRESHOLD) {
      await dispatchAlert(
        'telegram_poller_error',
        'Telegram poller errors',
        `${report.telegramPoller.consecutiveErrors} consecutive Telegram poller errors.`,
      );
    }

    for (const capStatus of Object.values(report.capabilities)) {
      for (const alert of capStatus.alerts ?? []) {
        await recordCapabilityAlert(alert);
      }
    }

    return report;
  }

  async function pingHealthcheckNow(): Promise<boolean> {
    const url = options.healthcheckPingUrl?.trim();
    if (!url) return false;

    // Only send dead-man's-switch ping when SQLite is responsive
    try {
      if (!options.sqlite.open) return false;
      options.sqlite.prepare('SELECT 1').get();
    } catch (error) {
      options.logger?.warn({ err: error }, 'Skipping healthcheck ping because SQLite check failed');
      return false;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    const onStop = () => controller.abort();
    stopController?.signal.addEventListener('abort', onStop, { once: true });

    try {
      const res = await pingFetch(url, { method: 'GET', signal: controller.signal });
      if (!res.ok) {
        options.logger?.warn(
          { status: res.status },
          'Healthcheck ping returned non-2xx response',
        );
        return false;
      }
      return true;
    } catch (error) {
      options.logger?.warn({ err: error }, 'Healthcheck ping failed (non-fatal)');
      return false;
    } finally {
      clearTimeout(timeout);
      stopController?.signal.removeEventListener('abort', onStop);
    }
  }

  function wrapLlmClient(client: LlmClient): LlmClient {
    return {
      async generateStructured<T>(request: Parameters<LlmClient['generateStructured']>[0]) {
        try {
          const response = await client.generateStructured(request);
          recordLlmSuccess();
          return response as Awaited<ReturnType<LlmClient['generateStructured']>> & { data: T };
        } catch (error) {
          const classified = classifyLlmError(error);
          await trackTask(recordLlmError(classified));
          throw error;
        }
      },
    };
  }

  return {
    checkNow: () => trackTask(checkNow()),
    pingHealthcheckNow: () => trackTask(pingHealthcheckNow()),
    dispatchAlert: (alertType, title, detail) =>
      trackTask(dispatchAlert(alertType, title, detail)),
    recordLlmSuccess,
    recordLlmError: (err) => trackTask(recordLlmError(err)),
    recordCapabilityAlert: (alert) => trackTask(recordCapabilityAlert(alert)),
    recordPollerError: (ev) => trackTask(recordPollerError(ev)),
    wrapLlmClient,
    start() {
      if (running) return;
      running = true;
      stopController = new AbortController();

      if (opsCheckIntervalMs > 0) {
        opsTimer = setInterval(() => {
          void trackTask(checkNow());
        }, opsCheckIntervalMs);
      }

      if (options.healthcheckPingUrl?.trim() && healthcheckIntervalMs > 0) {
        healthcheckTimer = setInterval(() => {
          void trackTask(pingHealthcheckNow());
        }, healthcheckIntervalMs);
      }
    },
    async stop() {
      running = false;
      stopController?.abort();
      if (opsTimer) {
        clearInterval(opsTimer);
        opsTimer = null;
      }
      if (healthcheckTimer) {
        clearInterval(healthcheckTimer);
        healthcheckTimer = null;
      }
      await Promise.allSettled([...pendingTasks]);
      stopController = null;
    },
  };
}
