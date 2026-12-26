import type Database from 'better-sqlite3';
import type { ShellLogger } from './logger.js';

export const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 35_000;
export const DEFAULT_SHUTDOWN_HOOK_TIMEOUT_MS = 5_000;

export interface ShutdownCleanupHook {
  readonly name: string;
  readonly run: () => Promise<void> | void;
}

export interface ShutdownReport {
  readonly reason: string;
  readonly drainTimedOut: boolean;
  readonly walCheckpointRan: boolean;
  readonly sqliteClosed: boolean;
  readonly durationMs: number;
  readonly errors: readonly string[];
}

export interface SignalTarget {
  on(event: NodeJS.Signals, listener: () => void): unknown;
  off?(event: NodeJS.Signals, listener: () => void): unknown;
  removeListener?(event: NodeJS.Signals, listener: () => void): unknown;
}

export interface InstallSignalHandlersOptions {
  readonly signals?: readonly NodeJS.Signals[];
  readonly target?: SignalTarget;
  readonly onComplete?: (report: ShutdownReport) => void;
}

export interface ShutdownCoordinatorOptions {
  readonly stopHttpServer?: () => Promise<void> | void;
  readonly closeSseConnections?: () => void;
  readonly stopTelegramPoller?: () => Promise<void> | void;
  readonly drainWorkers?: (forceAbortSignal?: AbortSignal) => Promise<void> | void;
  readonly cleanupHooks?: readonly ShutdownCleanupHook[];
  readonly sqlite?: Database.Database;
  readonly closeDatabase?: () => void;
  readonly drainTimeoutMs?: number;
  readonly hookTimeoutMs?: number;
  readonly logger?: ShellLogger;
}

export interface ShutdownCoordinator {
  readonly isShuttingDown: boolean;
  registerCleanupHook(name: string, run: () => Promise<void> | void): () => void;
  setHttpStopHandler(stopHttpServer: () => Promise<void> | void): void;
  shutdown(reason?: string): Promise<ShutdownReport>;
  installSignalHandlers(options?: InstallSignalHandlersOptions): () => void;
}

async function awaitWithTimeout(
  promise: Promise<void>,
  timeoutMs: number,
): Promise<{ timedOut: boolean }> {
  if (timeoutMs <= 0) {
    await promise;
    return { timedOut: false };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      promise.then(() => 'completed' as const),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
    return { timedOut: outcome === 'timeout' };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function invokeSafely(fn: () => Promise<void> | void): Promise<void> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function createShutdownCoordinator(
  options: ShutdownCoordinatorOptions = {},
): ShutdownCoordinator {
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
  const hookTimeoutMs = options.hookTimeoutMs ?? DEFAULT_SHUTDOWN_HOOK_TIMEOUT_MS;
  const hooks: ShutdownCleanupHook[] = [...(options.cleanupHooks ?? [])];

  let stopHttpServer = options.stopHttpServer;
  let shutdownPromise: Promise<ShutdownReport> | null = null;

  function registerCleanupHook(
    name: string,
    run: () => Promise<void> | void,
  ): () => void {
    const entry: ShutdownCleanupHook = { name, run };
    hooks.push(entry);
    return () => {
      const idx = hooks.indexOf(entry);
      if (idx !== -1) {
        hooks.splice(idx, 1);
      }
    };
  }

  function setHttpStopHandler(handler: () => Promise<void> | void): void {
    stopHttpServer = handler;
  }

  async function executeShutdown(reason: string): Promise<ShutdownReport> {
    const startedAt = Date.now();
    const errors: string[] = [];
    let drainTimedOut = false;
    let walCheckpointRan = false;
    let sqliteClosed = false;

    options.logger?.info({ reason, drainTimeoutMs }, 'Graceful shutdown initiated');

    // 1. Stop accepting new HTTP connections and close active SSE streams so HTTP drain completes
    const httpStopPromise = stopHttpServer ? invokeSafely(stopHttpServer) : null;

    if (options.closeSseConnections) {
      try {
        options.closeSseConnections();
      } catch (error) {
        const msg = `sse:close: ${error instanceof Error ? error.message : String(error)}`;
        errors.push(msg);
        options.logger?.error({ err: error }, 'Failed closing SSE connections during shutdown');
      }
    }

    if (httpStopPromise) {
      try {
        const res = await awaitWithTimeout(httpStopPromise, hookTimeoutMs);
        if (res.timedOut) {
          errors.push(`http:stop: timed out after ${hookTimeoutMs}ms`);
          options.logger?.warn({ hookTimeoutMs }, 'HTTP server stop timed out');
        }
      } catch (error) {
        const msg = `http:stop: ${error instanceof Error ? error.message : String(error)}`;
        errors.push(msg);
        options.logger?.error({ err: error }, 'Error stopping HTTP server during shutdown');
      }
    }

    // 2. Stop Telegram poller (aborts active getUpdates long-poll immediately)
    if (options.stopTelegramPoller) {
      try {
        const res = await awaitWithTimeout(
          invokeSafely(options.stopTelegramPoller),
          hookTimeoutMs,
        );
        if (res.timedOut) {
          errors.push(`telegram:stop: timed out after ${hookTimeoutMs}ms`);
          options.logger?.warn({ hookTimeoutMs }, 'Telegram poller stop timed out');
        }
      } catch (error) {
        const msg = `telegram:stop: ${error instanceof Error ? error.message : String(error)}`;
        errors.push(msg);
        options.logger?.error({ err: error }, 'Error stopping Telegram poller during shutdown');
      }
    }

    // 3. Drain in-flight Capture workers within bounded grace timeout
    if (options.drainWorkers) {
      const drainAbortController = new AbortController();
      try {
        const res = await awaitWithTimeout(
          invokeSafely(() => options.drainWorkers!(drainAbortController.signal)),
          drainTimeoutMs,
        );
        drainTimedOut = res.timedOut;
        if (drainTimedOut) {
          drainAbortController.abort(new Error('Shutdown drain timeout exceeded'));
          options.logger?.warn(
            { drainTimeoutMs },
            'Capture worker drain reached grace cap; unfinished rows will recover to queued on next boot',
          );
        }
      } catch (error) {
        const msg = `workers:drain: ${error instanceof Error ? error.message : String(error)}`;
        errors.push(msg);
        options.logger?.error({ err: error }, 'Error draining Capture workers during shutdown');
      }
    }

    // 4. Run registered browser (Playwright) and child-process cleanup hooks
    for (const hook of [...hooks]) {
      try {
        const res = await awaitWithTimeout(invokeSafely(hook.run), hookTimeoutMs);
        if (res.timedOut) {
          errors.push(`${hook.name}: timed out after ${hookTimeoutMs}ms`);
          options.logger?.warn(
            { hook: hook.name, hookTimeoutMs },
            'Shutdown cleanup hook timed out',
          );
        }
      } catch (error) {
        const msg = `${hook.name}: ${error instanceof Error ? error.message : String(error)}`;
        errors.push(msg);
        options.logger?.error({ err: error, hook: hook.name }, 'Shutdown cleanup hook failed');
      }
    }

    // 5. Run PRAGMA wal_checkpoint(TRUNCATE) and close SQLite cleanly
    const sqlite = options.sqlite;
    if (sqlite && sqlite.open) {
      try {
        sqlite.pragma('wal_checkpoint(TRUNCATE)');
        walCheckpointRan = true;
      } catch (error) {
        const msg = `sqlite:wal_checkpoint: ${error instanceof Error ? error.message : String(error)}`;
        errors.push(msg);
        options.logger?.error({ err: error }, 'SQLite WAL checkpoint failed during shutdown');
      }
    }

    if (options.closeDatabase) {
      try {
        options.closeDatabase();
        sqliteClosed = sqlite ? !sqlite.open : true;
      } catch (error) {
        const msg = `sqlite:close: ${error instanceof Error ? error.message : String(error)}`;
        errors.push(msg);
        options.logger?.error({ err: error }, 'SQLite close failed during shutdown');
      }
    } else if (sqlite && sqlite.open) {
      try {
        sqlite.close();
        sqliteClosed = !sqlite.open;
      } catch (error) {
        const msg = `sqlite:close: ${error instanceof Error ? error.message : String(error)}`;
        errors.push(msg);
        options.logger?.error({ err: error }, 'SQLite close failed during shutdown');
      }
    }

    const report: ShutdownReport = {
      reason,
      drainTimedOut,
      walCheckpointRan,
      sqliteClosed,
      durationMs: Math.max(0, Date.now() - startedAt),
      errors,
    };

    options.logger?.info(
      {
        reason: report.reason,
        drainTimedOut: report.drainTimedOut,
        walCheckpointRan: report.walCheckpointRan,
        sqliteClosed: report.sqliteClosed,
        durationMs: report.durationMs,
        errorCount: report.errors.length,
      },
      'Graceful shutdown complete',
    );

    return report;
  }

  function shutdown(reason = 'manual'): Promise<ShutdownReport> {
    if (!shutdownPromise) {
      shutdownPromise = executeShutdown(reason);
    }
    return shutdownPromise;
  }

  function installSignalHandlers(
    installOptions: InstallSignalHandlersOptions = {},
  ): () => void {
    const signals: readonly NodeJS.Signals[] = installOptions.signals ?? ['SIGTERM', 'SIGINT'];
    const target: SignalTarget = installOptions.target ?? process;
    const handlers = new Map<NodeJS.Signals, () => void>();

    for (const signal of signals) {
      const listener = () => {
        void shutdown(signal).then((report) => {
          installOptions.onComplete?.(report);
        });
      };
      handlers.set(signal, listener);
      target.on(signal, listener);
    }

    return () => {
      for (const [signal, listener] of handlers) {
        if (target.off) {
          target.off(signal, listener);
        } else if (target.removeListener) {
          target.removeListener(signal, listener);
        }
      }
      handlers.clear();
    };
  }

  return {
    get isShuttingDown() {
      return shutdownPromise !== null;
    },
    registerCleanupHook,
    setHttpStopHandler,
    shutdown,
    installSignalHandlers,
  };
}
