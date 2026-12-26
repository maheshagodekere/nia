import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFileAtomically } from '../shell/backup.js';
import {
  ConfigValidationError,
  DEFAULT_LLM_MODEL,
  parseConfig,
} from '../shell/config.js';
import { createSecretRedactor } from '../shell/logger.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_ENV_FILE_PATH = '/etc/nia/nia.env';
export const DEFAULT_ENV_FILE_MODE = 0o640;

export interface TailscaleDetectedInfo {
  readonly dashboardBaseUrl: string | undefined;
  readonly tailscaleUser: string | undefined;
}

export interface TelegramValidationResult {
  readonly ok: boolean;
  readonly username?: string;
  readonly error?: string;
}

export interface GeminiValidationResult {
  readonly ok: boolean;
  readonly modelName?: string;
  readonly error?: string;
}

export interface TailscaleServeResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface PromptOptions {
  readonly defaultValue?: string;
  readonly secret?: boolean;
}

export interface SetupWizardPorts {
  prompt(key: string, label: string, options?: PromptOptions): Promise<string>;
  write(line: string): void;
  writeError(line: string): void;
  detectTailscaleStatus(): Promise<TailscaleDetectedInfo>;
  verifyTelegramToken(token: string): Promise<TelegramValidationResult>;
  verifyGeminiConfig(params: {
    readonly apiKey: string;
    readonly model: string;
  }): Promise<GeminiValidationResult>;
  configureTailscaleServe(port: number): Promise<TailscaleServeResult>;
}

export interface SetupWizardOptions {
  readonly envFilePath?: string;
  readonly envFileMode?: number;
  readonly ports: SetupWizardPorts;
}

export interface SetupWizardResult {
  readonly ok: boolean;
  readonly envFilePath?: string;
  readonly tailscaleServeConfigured?: boolean;
  readonly error?: string;
}

export function parseTailscaleStatusJson(rawJson: string): TailscaleDetectedInfo {
  try {
    const parsed = JSON.parse(rawJson) as {
      Self?: { DNSName?: unknown; UserID?: unknown };
      User?: Record<string, { LoginName?: unknown }>;
    };

    const rawDns = typeof parsed.Self?.DNSName === 'string' ? parsed.Self.DNSName.trim() : '';
    const cleanDns = rawDns.replace(/\.+$/, '');
    const dashboardBaseUrl = cleanDns.length > 0 ? `https://${cleanDns}` : undefined;

    let tailscaleUser: string | undefined;
    if (parsed.Self?.UserID !== undefined && parsed.User) {
      const userEntry = parsed.User[String(parsed.Self.UserID)];
      if (typeof userEntry?.LoginName === 'string' && userEntry.LoginName.trim().length > 0) {
        tailscaleUser = userEntry.LoginName.trim();
      }
    }

    return { dashboardBaseUrl, tailscaleUser };
  } catch {
    return { dashboardBaseUrl: undefined, tailscaleUser: undefined };
  }
}

export async function defaultDetectTailscaleStatus(): Promise<TailscaleDetectedInfo> {
  try {
    const { stdout } = await execFileAsync('tailscale', ['status', '--json'], { timeout: 10_000 });
    return parseTailscaleStatusJson(stdout);
  } catch {
    return { dashboardBaseUrl: undefined, tailscaleUser: undefined };
  }
}

export async function defaultVerifyTelegramToken(
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<TelegramValidationResult> {
  const redactor = createSecretRedactor([token]);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetchFn(
      `https://api.telegram.org/bot${encodeURIComponent(token)}/getMe`,
      {
        method: 'GET',
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}` };
    }
    const payload = (await response.json()) as {
      ok?: boolean;
      result?: { username?: string };
      description?: string;
    };
    if (!payload.ok) {
      return {
        ok: false,
        error: redactor.redactString(payload.description ?? 'Telegram getMe returned ok=false'),
      };
    }
    return { ok: true, username: payload.result?.username };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'network error';
    return { ok: false, error: redactor.redactString(msg) };
  } finally {
    clearTimeout(timer);
  }
}

export async function defaultVerifyGeminiConfig(
  params: {
    readonly apiKey: string;
    readonly model: string;
  },
  fetchFn: typeof fetch = fetch,
): Promise<GeminiValidationResult> {
  const redactor = createSecretRedactor([params.apiKey]);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const normalizedModel = params.model.replace(/^models\//, '');
    const response = await fetchFn(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(normalizedModel)}`,
      {
        method: 'GET',
        headers: {
          'x-goog-api-key': params.apiKey,
        },
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}` };
    }
    const payload = (await response.json()) as { name?: string };
    return { ok: true, modelName: payload.name ?? `models/${normalizedModel}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'network error';
    return { ok: false, error: redactor.redactString(msg) };
  } finally {
    clearTimeout(timer);
  }
}

export async function defaultConfigureTailscaleServe(
  port: number,
): Promise<TailscaleServeResult> {
  try {
    await execFileAsync('tailscale', ['serve', '--bg', `http://127.0.0.1:${port}`], {
      timeout: 15_000,
    });
    return { ok: true };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    return { ok: false, error: (e.stderr || e.message || 'tailscale serve failed').trim() };
  }
}

function formatEnvValue(value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error('Environment values must not contain newline characters');
  }
  if (/[\s#"'$`\\]/.test(value)) {
    const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return value;
}

function renderEnvFile(entries: ReadonlyArray<readonly [string, string | undefined]>): string {
  const lines: string[] = [
    '# Nia Assistant Shell runtime environment (generated by `npm run setup`)',
    '# Permissions: root:nia 0640 (read-only to nia.service)',
  ];
  for (const [key, value] of entries) {
    if (value !== undefined && value.length > 0) {
      lines.push(`${key}=${formatEnvValue(value)}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function resolveWithDefault(raw: string, fallback: string | undefined): string {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : (fallback ?? '');
}

export async function runSetupWizard(options: SetupWizardOptions): Promise<SetupWizardResult> {
  const { ports } = options;
  const envFilePath = options.envFilePath ?? DEFAULT_ENV_FILE_PATH;
  const envFileMode = options.envFileMode ?? DEFAULT_ENV_FILE_MODE;

  ports.write('Nia interactive SSH provisioning wizard');
  ports.write('Detecting Tailscale MagicDNS status...');

  const tailscaleInfo = await ports.detectTailscaleStatus();
  if (tailscaleInfo.dashboardBaseUrl) {
    ports.write(`Detected Tailscale MagicDNS URL: ${tailscaleInfo.dashboardBaseUrl}`);
  }

  const telegramBotToken = (
    await ports.prompt('TELEGRAM_BOT_TOKEN', 'Telegram Bot Token', { secret: true })
  ).trim();
  const allowedTelegramUserId = (
    await ports.prompt('ALLOWED_TELEGRAM_USER_ID', 'Allowed Telegram User ID (numeric)')
  ).trim();
  const geminiApiKey = (
    await ports.prompt('GEMINI_API_KEY', 'Gemini API Key', { secret: true })
  ).trim();
  const llmModel = resolveWithDefault(
    await ports.prompt('LLM_MODEL', 'Gemini LLM Model ID', { defaultValue: DEFAULT_LLM_MODEL }),
    DEFAULT_LLM_MODEL,
  );
  const allowedTailscaleUser = resolveWithDefault(
    await ports.prompt('ALLOWED_TAILSCALE_USER', 'Allowed Tailscale User Login', {
      defaultValue: tailscaleInfo.tailscaleUser,
    }),
    tailscaleInfo.tailscaleUser,
  );
  const dashboardBaseUrl = resolveWithDefault(
    await ports.prompt('DASHBOARD_BASE_URL', 'Tag Dashboard MagicDNS HTTPS URL (optional)', {
      defaultValue: tailscaleInfo.dashboardBaseUrl,
    }),
    tailscaleInfo.dashboardBaseUrl,
  );
  const host = resolveWithDefault(
    await ports.prompt('HOST', 'Bind Host (loopback only)', { defaultValue: '127.0.0.1' }),
    '127.0.0.1',
  );
  const port = resolveWithDefault(
    await ports.prompt('PORT', 'Listen Port', { defaultValue: '3000' }),
    '3000',
  );
  const databasePath = resolveWithDefault(
    await ports.prompt('DATABASE_PATH', 'SQLite Database Path', {
      defaultValue: '/var/lib/nia/nia.db',
    }),
    '/var/lib/nia/nia.db',
  );
  const backupDir = resolveWithDefault(
    await ports.prompt('BACKUP_DIR', 'Local Backup Directory', {
      defaultValue: '/var/lib/nia/backups',
    }),
    '/var/lib/nia/backups',
  );
  const backupRemoteTarget = (
    await ports.prompt(
      'BACKUP_REMOTE_TARGET',
      'Optional off-machine backup target (rclone remote:path or rsync user@host:/path)',
      { defaultValue: '' },
    )
  ).trim();
  const healthcheckPingUrl = (
    await ports.prompt(
      'HEALTHCHECK_PING_URL',
      'Optional dead-man switch healthcheck ping URL',
      { defaultValue: '' },
    )
  ).trim();

  const rawEnvRecord: Record<string, string | undefined> = {
    HOST: host,
    PORT: port,
    DATABASE_PATH: databasePath,
    AUTH_MODE: 'tailscale',
    ALLOWED_TAILSCALE_USER: allowedTailscaleUser || undefined,
    DASHBOARD_BASE_URL: dashboardBaseUrl || undefined,
    TELEGRAM_BOT_TOKEN: telegramBotToken || undefined,
    ALLOWED_TELEGRAM_USER_ID: allowedTelegramUserId || undefined,
    LLM_PROVIDER: 'gemini',
    LLM_MODEL: llmModel,
    LLM_THINKING_LEVEL: 'minimal',
    GEMINI_API_KEY: geminiApiKey || undefined,
    LOG_LEVEL: 'info',
    BACKUP_DIR: backupDir || undefined,
    BACKUP_REMOTE_TARGET: backupRemoteTarget || undefined,
    HEALTHCHECK_PING_URL: healthcheckPingUrl || undefined,
  };

  // Validate full Zod schema first (catches missing fields, non-loopback HOST, bad PORT/URL)
  let validated;
  try {
    validated = parseConfig(rawEnvRecord);
  } catch (err) {
    if (err instanceof ConfigValidationError) {
      ports.writeError(err.message);
      return { ok: false, error: err.message };
    }
    throw err;
  }

  // Live-validate TELEGRAM_BOT_TOKEN via getMe (never echoing the token)
  ports.write('Validating TELEGRAM_BOT_TOKEN via Telegram getMe...');
  const tgResult = await ports.verifyTelegramToken(validated.telegramBotToken);
  if (!tgResult.ok) {
    const error = `TELEGRAM_BOT_TOKEN validation failed: ${tgResult.error ?? 'unknown error'}`;
    ports.writeError(error);
    return { ok: false, error };
  }
  ports.write(
    `Telegram bot verified${tgResult.username ? ` (@${tgResult.username})` : ''}.`,
  );

  // Live-validate GEMINI_API_KEY + LLM_MODEL (never echoing the API key)
  ports.write(`Validating GEMINI_API_KEY and LLM_MODEL (${validated.llmModel})...`);
  const llmResult = await ports.verifyGeminiConfig({
    apiKey: validated.geminiApiKey,
    model: validated.llmModel,
  });
  if (!llmResult.ok) {
    const error = `LLM_MODEL / GEMINI_API_KEY validation failed: ${llmResult.error ?? 'unknown error'}`;
    ports.writeError(error);
    return { ok: false, error };
  }
  ports.write(`Gemini model verified (${llmResult.modelName ?? validated.llmModel}).`);

  // Write env file atomically
  const envContent = renderEnvFile([
    ['HOST', validated.host],
    ['PORT', String(validated.port)],
    ['DATABASE_PATH', validated.databasePath],
    ['AUTH_MODE', validated.authMode],
    ['ALLOWED_TAILSCALE_USER', validated.allowedTailscaleUser],
    ['DASHBOARD_BASE_URL', validated.dashboardBaseUrl],
    ['TELEGRAM_BOT_TOKEN', validated.telegramBotToken],
    ['ALLOWED_TELEGRAM_USER_ID', String(validated.allowedTelegramUserId)],
    ['LLM_PROVIDER', validated.llmProvider],
    ['LLM_MODEL', validated.llmModel],
    ['LLM_THINKING_LEVEL', validated.llmThinkingLevel],
    ['GEMINI_API_KEY', validated.geminiApiKey],
    ['LOG_LEVEL', validated.logLevel],
    ['BACKUP_DIR', validated.backupDir],
    ['BACKUP_REMOTE_TARGET', validated.backupRemoteTarget],
    ['HEALTHCHECK_PING_URL', validated.healthcheckPingUrl],
  ]);

  writeFileAtomically(envFilePath, envContent, envFileMode);
  ports.write(`Wrote ${envFilePath} atomically (mode 0${envFileMode.toString(8)}).`);

  // Optionally configure persistent tailscale serve --bg (never tailscale funnel)
  const serveAnswer = (
    await ports.prompt(
      'CONFIGURE_TAILSCALE_SERVE',
      `Configure persistent "tailscale serve --bg http://127.0.0.1:${validated.port}"? (y/N)`,
      { defaultValue: 'n' },
    )
  )
    .trim()
    .toLowerCase();

  let tailscaleServeConfigured = false;
  if (serveAnswer === 'y' || serveAnswer === 'yes') {
    const serveRes = await ports.configureTailscaleServe(validated.port);
    if (!serveRes.ok) {
      const error = `tailscale serve configuration failed: ${serveRes.error ?? 'unknown error'}`;
      ports.writeError(error);
      return { ok: false, envFilePath, tailscaleServeConfigured: false, error };
    }
    tailscaleServeConfigured = true;
    ports.write(`Configured persistent tailscale serve --bg http://127.0.0.1:${validated.port}.`);
  }

  return {
    ok: true,
    envFilePath,
    tailscaleServeConfigured,
  };
}
