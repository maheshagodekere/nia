export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

type WritableLogLevel = Exclude<LogLevel, 'silent'>;

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: 100,
};

export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_NAMES = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'xapikey',
  'xgoogapikey',
  'apikey',
  'bottoken',
  'telegrambottoken',
  'geminiapikey',
  'accesstoken',
  'refreshtoken',
  'secret',
  'password',
  'passwd',
  'token',
]);

const TELEGRAM_BOT_URL_PATTERN = /(\/bot)(\d+:[A-Za-z0-9_-]{4,}|[^/\s?#]*:[^/\s?#]+)/gi;
const BEARER_TOKEN_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const GOOGLE_API_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const SENSITIVE_QUERY_PARAM_PATTERN =
  /([?&](?:key|api_key|apikey|token|access_token)=)([^&\s"'`]+)/gi;

function normalizeKeyName(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface SecretRedactor {
  redactString(input: string): string;
  redactValue(value: unknown): unknown;
}

export function createSecretRedactor(
  secrets: readonly (string | undefined)[] = [],
): SecretRedactor {
  const secretVariants = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    const trimmed = secret.trim();
    if (trimmed.length === 0) continue;
    secretVariants.add(trimmed);
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) {
      secretVariants.add(encoded);
    }
  }

  const orderedSecrets = [...secretVariants].sort((a, b) => b.length - a.length);
  const literalSecretPattern =
    orderedSecrets.length > 0
      ? new RegExp(orderedSecrets.map(escapeRegExp).join('|'), 'g')
      : null;

  function redactString(input: string): string {
    let result = input;
    if (literalSecretPattern) {
      result = result.replace(literalSecretPattern, REDACTED);
    }
    result = result.replace(TELEGRAM_BOT_URL_PATTERN, `$1${REDACTED}`);
    result = result.replace(BEARER_TOKEN_PATTERN, `$1${REDACTED}`);
    result = result.replace(GOOGLE_API_KEY_PATTERN, REDACTED);
    result = result.replace(SENSITIVE_QUERY_PARAM_PATTERN, `$1${REDACTED}`);
    return result;
  }

  function redactNode(value: unknown, ancestors: WeakSet<object>): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return redactString(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'symbol' || typeof value === 'function') return String(value);

    if (value instanceof Date) {
      return value.toISOString();
    }
    if (value instanceof URL) {
      return redactString(value.toString());
    }
    if (typeof Headers !== 'undefined' && value instanceof Headers) {
      const out: Record<string, string> = {};
      value.forEach((v, k) => {
        out[k] = SENSITIVE_KEY_NAMES.has(normalizeKeyName(k)) ? REDACTED : redactString(v);
      });
      return out;
    }

    if (typeof value !== 'object') {
      return value;
    }

    if (ancestors.has(value)) {
      return '[Circular]';
    }
    ancestors.add(value);

    try {
      if (value instanceof Error) {
        const serialized: Record<string, unknown> = {
          name: redactString(value.name),
          message: redactString(value.message),
        };
        if (value.stack) {
          serialized.stack = redactString(value.stack);
        }
        if ('cause' in value && value.cause !== undefined) {
          serialized.cause = redactNode(value.cause, ancestors);
        }
        for (const [k, v] of Object.entries(value)) {
          serialized[k] = SENSITIVE_KEY_NAMES.has(normalizeKeyName(k))
            ? REDACTED
            : redactNode(v, ancestors);
        }
        return serialized;
      }

      if (Array.isArray(value)) {
        return value.map((item) => redactNode(item, ancestors));
      }

      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue;
        if (SENSITIVE_KEY_NAMES.has(normalizeKeyName(k))) {
          out[k] = REDACTED;
        } else {
          out[k] = redactNode(v, ancestors);
        }
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  }

  return {
    redactString,
    redactValue(value: unknown): unknown {
      return redactNode(value, new WeakSet<object>());
    },
  };
}

export type LogWriter = (line: string) => void;

export interface ShellLoggerOptions {
  readonly level?: LogLevel;
  readonly secrets?: readonly (string | undefined)[];
  readonly redactor?: SecretRedactor;
  readonly bindings?: Record<string, unknown>;
  readonly stdout?: LogWriter;
  readonly stderr?: LogWriter;
  readonly now?: () => Date;
}

export interface LogFn {
  (msg: string): void;
  (obj: Record<string, unknown>, msg?: string): void;
}

export interface ShellLogger {
  readonly level: LogLevel;
  readonly redactor: SecretRedactor;
  trace: LogFn;
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
  fatal: LogFn;
  child(bindings: Record<string, unknown>): ShellLogger;
}

export function createShellLogger(options: ShellLoggerOptions = {}): ShellLogger {
  const level: LogLevel = options.level ?? 'info';
  const minPriority = LEVEL_PRIORITY[level];
  const redactor = options.redactor ?? createSecretRedactor(options.secrets);
  const bindings = (redactor.redactValue(options.bindings ?? {}) as Record<string, unknown>) ?? {};
  const stdout: LogWriter = options.stdout ?? ((line) => process.stdout.write(line));
  const stderr: LogWriter = options.stderr ?? ((line) => process.stderr.write(line));
  const now = options.now ?? (() => new Date());

  function emit(
    recordLevel: WritableLogLevel,
    objOrMsg: Record<string, unknown> | string,
    maybeMsg?: string,
  ): void {
    if (LEVEL_PRIORITY[recordLevel] < minPriority) {
      return;
    }

    const rawFields = typeof objOrMsg === 'string' ? {} : objOrMsg;
    const rawMsg = typeof objOrMsg === 'string' ? objOrMsg : maybeMsg;
    const redactedFields = redactor.redactValue(rawFields) as Record<string, unknown>;

    const record: Record<string, unknown> = {
      level: recordLevel,
      time: now().toISOString(),
      ...bindings,
      ...(rawMsg !== undefined ? { msg: redactor.redactString(rawMsg) } : {}),
      ...redactedFields,
    };

    const line = `${JSON.stringify(record)}\n`;
    if (recordLevel === 'error' || recordLevel === 'fatal') {
      stderr(line);
    } else {
      stdout(line);
    }
  }

  function makeLogFn(recordLevel: WritableLogLevel): LogFn {
    return (objOrMsg: Record<string, unknown> | string, maybeMsg?: string): void => {
      emit(recordLevel, objOrMsg, maybeMsg);
    };
  }

  return {
    level,
    redactor,
    trace: makeLogFn('trace'),
    debug: makeLogFn('debug'),
    info: makeLogFn('info'),
    warn: makeLogFn('warn'),
    error: makeLogFn('error'),
    fatal: makeLogFn('fatal'),
    child(childBindings: Record<string, unknown>): ShellLogger {
      return createShellLogger({
        ...options,
        redactor,
        bindings: { ...bindings, ...childBindings },
      });
    },
  };
}
