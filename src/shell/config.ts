import { z } from 'zod';

export const DEFAULT_LLM_MODEL = 'gemini-2.5-flash';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);

const nonEmptyTrimmedString = z
  .string({ error: 'is required' })
  .trim()
  .min(1, { error: 'is required' });

const optionalHttpUrl = z
  .string()
  .trim()
  .optional()
  .transform((val) => (val && val.length > 0 ? val : undefined))
  .refine(
    (val) => {
      if (val === undefined) return true;
      try {
        const parsed = new URL(val);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { error: 'must be a valid http(s) URL' },
  );

const rawEnvSchema = z
  .object({
    HOST: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : '127.0.0.1'))
      .refine((val) => LOOPBACK_HOSTS.has(val), {
        error: 'must be a loopback address (127.0.0.1 or ::1)',
      }),
    PORT: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : '3000'))
      .refine((val) => /^\d+$/.test(val), { error: 'must be an integer between 1 and 65535' })
      .transform((val) => Number(val))
      .refine((n) => Number.isInteger(n) && n >= 1 && n <= 65535, {
        error: 'must be an integer between 1 and 65535',
      }),
    DATABASE_PATH: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : './data/nia.db')),
    AUTH_MODE: z
      .enum(['tailscale', 'local-dev'], {
        error: 'must be "tailscale" or "local-dev"',
      })
      .optional()
      .default('tailscale'),
    ALLOWED_TAILSCALE_USER: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : undefined)),
    DASHBOARD_BASE_URL: optionalHttpUrl,
    TELEGRAM_BOT_TOKEN: nonEmptyTrimmedString,
    ALLOWED_TELEGRAM_USER_ID: z
      .string({ error: 'is required' })
      .trim()
      .refine((val) => /^\d+$/.test(val), { error: 'must be a positive integer' })
      .transform((val) => Number(val))
      .refine((n) => Number.isSafeInteger(n) && n > 0, {
        error: 'must be a positive integer',
      }),
    LLM_PROVIDER: z
      .enum(['gemini'], { error: 'must be "gemini"' })
      .optional()
      .default('gemini'),
    LLM_MODEL: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : DEFAULT_LLM_MODEL)),
    LLM_THINKING_LEVEL: z
      .enum(['minimal', 'low', 'medium', 'high'], {
        error: 'must be one of minimal, low, medium, high',
      })
      .optional()
      .default('minimal'),
    GEMINI_API_KEY: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : undefined)),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'], {
        error: 'must be a valid log level',
      })
      .optional()
      .default('info'),
    BACKUP_DIR: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : undefined)),
    BACKUP_REMOTE_TARGET: z
      .string()
      .trim()
      .optional()
      .transform((val) => (val && val.length > 0 ? val : undefined)),
    HEALTHCHECK_PING_URL: optionalHttpUrl,
  })
  .superRefine((data, ctx) => {
    if (data.AUTH_MODE === 'tailscale' && !data.ALLOWED_TAILSCALE_USER) {
      ctx.addIssue({
        code: 'custom',
        path: ['ALLOWED_TAILSCALE_USER'],
        message: 'is required when AUTH_MODE is tailscale',
      });
    }
    if (data.LLM_PROVIDER === 'gemini' && !data.GEMINI_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEMINI_API_KEY'],
        message: 'is required when LLM_PROVIDER is gemini',
      });
    }
  });

export interface AssistantShellConfig {
  readonly host: string;
  readonly port: number;
  readonly databasePath: string;
  readonly authMode: 'tailscale' | 'local-dev';
  readonly allowedTailscaleUser: string | undefined;
  readonly dashboardBaseUrl: string | undefined;
  readonly telegramBotToken: string;
  readonly allowedTelegramUserId: number;
  readonly llmProvider: 'gemini';
  readonly llmModel: string;
  readonly llmThinkingLevel: 'minimal' | 'low' | 'medium' | 'high';
  readonly geminiApiKey: string;
  readonly logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  readonly backupDir: string | undefined;
  readonly backupRemoteTarget: string | undefined;
  readonly healthcheckPingUrl: string | undefined;
}

export interface ConfigFieldIssue {
  readonly key: string;
  readonly reason: string;
}

export class ConfigValidationError extends Error {
  readonly issues: readonly ConfigFieldIssue[];
  readonly invalidKeys: readonly string[];

  constructor(issues: readonly ConfigFieldIssue[]) {
    const uniqueKeys = [...new Set(issues.map((i) => i.key))];
    const lines = issues.map((i) => `  - ${i.key}: ${i.reason}`);
    super(`Invalid Assistant Shell configuration:\n${lines.join('\n')}`);
    this.name = 'ConfigValidationError';
    this.issues = issues;
    this.invalidKeys = uniqueKeys;
  }
}

export function parseConfig(
  env: Record<string, string | undefined> = process.env,
): AssistantShellConfig {
  const result = rawEnvSchema.safeParse(env);
  if (!result.success) {
    const issues: ConfigFieldIssue[] = result.error.issues.map((issue) => {
      const key = issue.path.length > 0 ? String(issue.path[0]) : 'CONFIG';
      return {
        key,
        reason: issue.message,
      };
    });

    const authMode = env.AUTH_MODE?.trim() || 'tailscale';
    if (
      authMode === 'tailscale' &&
      (!env.ALLOWED_TAILSCALE_USER || env.ALLOWED_TAILSCALE_USER.trim().length === 0) &&
      !issues.some((i) => i.key === 'ALLOWED_TAILSCALE_USER')
    ) {
      issues.push({
        key: 'ALLOWED_TAILSCALE_USER',
        reason: 'is required when AUTH_MODE is tailscale',
      });
    }

    const llmProvider = env.LLM_PROVIDER?.trim() || 'gemini';
    if (
      llmProvider === 'gemini' &&
      (!env.GEMINI_API_KEY || env.GEMINI_API_KEY.trim().length === 0) &&
      !issues.some((i) => i.key === 'GEMINI_API_KEY')
    ) {
      issues.push({
        key: 'GEMINI_API_KEY',
        reason: 'is required when LLM_PROVIDER is gemini',
      });
    }

    throw new ConfigValidationError(issues);
  }

  const parsed = result.data;
  return {
    host: parsed.HOST,
    port: parsed.PORT,
    databasePath: parsed.DATABASE_PATH,
    authMode: parsed.AUTH_MODE,
    allowedTailscaleUser: parsed.ALLOWED_TAILSCALE_USER,
    dashboardBaseUrl: parsed.DASHBOARD_BASE_URL,
    telegramBotToken: parsed.TELEGRAM_BOT_TOKEN,
    allowedTelegramUserId: parsed.ALLOWED_TELEGRAM_USER_ID,
    llmProvider: parsed.LLM_PROVIDER,
    llmModel: parsed.LLM_MODEL,
    llmThinkingLevel: parsed.LLM_THINKING_LEVEL,
    geminiApiKey: parsed.GEMINI_API_KEY!,
    logLevel: parsed.LOG_LEVEL,
    backupDir: parsed.BACKUP_DIR,
    backupRemoteTarget: parsed.BACKUP_REMOTE_TARGET,
    healthcheckPingUrl: parsed.HEALTHCHECK_PING_URL,
  };
}

export interface LoadConfigIo {
  writeError?: (message: string) => void;
  exit?: (code: number) => never;
}

export function loadConfigOrExit(
  env: Record<string, string | undefined> = process.env,
  io: LoadConfigIo = {},
): AssistantShellConfig {
  const writeError = io.writeError ?? ((msg) => process.stderr.write(`${msg}\n`));
  const exit = io.exit ?? ((code) => process.exit(code));

  try {
    return parseConfig(env);
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      writeError(error.message);
      return exit(1);
    }
    throw error;
  }
}
