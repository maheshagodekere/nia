import { describe, expect, it } from 'vitest';
import {
  ConfigValidationError,
  DEFAULT_LLM_MODEL,
  loadConfigOrExit,
  parseConfig,
} from '../../src/shell/config.js';

const BASE_VALID_ENV: Record<string, string> = {
  TELEGRAM_BOT_TOKEN: '123456:TEST_BOT_SECRET_TOKEN',
  ALLOWED_TELEGRAM_USER_ID: '42001234',
  GEMINI_API_KEY: 'AIzaSyTestSecretKeyValue999',
  ALLOWED_TAILSCALE_USER: 'owner@example.com',
};

describe('Assistant Shell startup configuration', () => {
  it('parses valid config with loopback HOST and public Gemini Flash LLM_MODEL default', () => {
    const config = parseConfig(BASE_VALID_ENV);

    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(3000);
    expect(config.authMode).toBe('tailscale');
    expect(config.allowedTailscaleUser).toBe('owner@example.com');
    expect(config.allowedTelegramUserId).toBe(42001234);
    expect(config.llmProvider).toBe('gemini');
    expect(config.llmModel).toBe(DEFAULT_LLM_MODEL);
    expect(config.llmModel).toBe('gemini-2.5-flash');
    expect(config.llmThinkingLevel).toBe('minimal');
    expect(config.databasePath).toBe('./data/nia.db');
  });

  it('allows overriding LLM_MODEL via environment variable', () => {
    const config = parseConfig({
      ...BASE_VALID_ENV,
      LLM_MODEL: 'gemini-2.5-flash-lite',
    });

    expect(config.llmModel).toBe('gemini-2.5-flash-lite');
  });

  it.each(['0.0.0.0', '192.168.1.42', '10.0.0.5', '100.64.0.12', '::', 'example.com'])(
    'refuses non-loopback HOST %s',
    (nonLoopbackHost) => {
      expect(() =>
        parseConfig({
          ...BASE_VALID_ENV,
          HOST: nonLoopbackHost,
        }),
      ).toThrowError(ConfigValidationError);
    },
  );

  it('accepts IPv6 loopback ::1 as HOST', () => {
    const config = parseConfig({
      ...BASE_VALID_ENV,
      HOST: '::1',
    });

    expect(config.host).toBe('::1');
  });

  it('names missing required keys without ever printing secret values', () => {
    const secretToken = 'SUPER_SECRET_BOT_TOKEN_DO_NOT_LEAK';
    const secretGemini = 'SUPER_SECRET_GEMINI_KEY_DO_NOT_LEAK';

    let caught: unknown;
    try {
      parseConfig({
        TELEGRAM_BOT_TOKEN: secretToken,
        GEMINI_API_KEY: secretGemini,
        // Missing ALLOWED_TELEGRAM_USER_ID and ALLOWED_TAILSCALE_USER
        PORT: 'not-a-port',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigValidationError);
    const err = caught as ConfigValidationError;
    expect(err.invalidKeys).toContain('ALLOWED_TELEGRAM_USER_ID');
    expect(err.invalidKeys).toContain('ALLOWED_TAILSCALE_USER');
    expect(err.invalidKeys).toContain('PORT');
    expect(err.message).not.toContain(secretToken);
    expect(err.message).not.toContain(secretGemini);
    expect(err.message).not.toContain('not-a-port');
  });

  it('allows omitting ALLOWED_TAILSCALE_USER in AUTH_MODE=local-dev', () => {
    const config = parseConfig({
      TELEGRAM_BOT_TOKEN: BASE_VALID_ENV.TELEGRAM_BOT_TOKEN,
      ALLOWED_TELEGRAM_USER_ID: BASE_VALID_ENV.ALLOWED_TELEGRAM_USER_ID,
      GEMINI_API_KEY: BASE_VALID_ENV.GEMINI_API_KEY,
      AUTH_MODE: 'local-dev',
    });

    expect(config.authMode).toBe('local-dev');
    expect(config.allowedTailscaleUser).toBeUndefined();
  });

  it('loadConfigOrExit logs only sanitized key errors and invokes exit(1) on invalid config', () => {
    const logged: string[] = [];
    let exitCode: number | undefined;

    expect(() =>
      loadConfigOrExit(
        {
          GEMINI_API_KEY: 'SECRET_VALUE_MUST_NOT_APPEAR',
        },
        {
          writeError: (line) => logged.push(line),
          exit: (code): never => {
            exitCode = code;
            throw new Error(`EXITED:${code}`);
          },
        },
      ),
    ).toThrow('EXITED:1');

    expect(exitCode).toBe(1);
    const combinedOutput = logged.join('\n');
    expect(combinedOutput).toContain('TELEGRAM_BOT_TOKEN');
    expect(combinedOutput).toContain('ALLOWED_TELEGRAM_USER_ID');
    expect(combinedOutput).not.toContain('SECRET_VALUE_MUST_NOT_APPEAR');
  });
});
