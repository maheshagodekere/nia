import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  defaultVerifyGeminiConfig,
  defaultVerifyTelegramToken,
  parseTailscaleStatusJson,
  runSetupWizard,
  type SetupWizardPorts,
} from '../../src/cli/setup-wizard.js';
import { DEFAULT_LLM_MODEL, parseConfig } from '../../src/shell/config.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'nia-setup-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function createScriptedPrompt(answers: Record<string, string>): SetupWizardPorts['prompt'] {
  return async (key, _label, options) => {
    if (Object.prototype.hasOwnProperty.call(answers, key)) {
      return answers[key]!;
    }
    return options?.defaultValue ?? '';
  };
}

const SAMPLE_TAILSCALE_JSON = JSON.stringify({
  Self: {
    DNSName: 'nia-home.tail9a8b.ts.net.',
    UserID: 9001,
  },
  User: {
    '9001': {
      LoginName: 'owner@example.com',
    },
  },
});

describe('Interactive SSH CLI setup wizard (runSetupWizard)', () => {
  it('parses MagicDNS HTTPS URL and Tailscale login from tailscale status --json', () => {
    const parsed = parseTailscaleStatusJson(SAMPLE_TAILSCALE_JSON);
    expect(parsed.dashboardBaseUrl).toBe('https://nia-home.tail9a8b.ts.net');
    expect(parsed.tailscaleUser).toBe('owner@example.com');
  });

  it('live-validates credentials, auto-detects Tailscale MagicDNS, writes 0640 env atomically without leaking secrets, and configures tailscale serve --bg', async () => {
    const dir = makeTempDir();
    const envFilePath = path.join(dir, 'nia.env');
    const stdout: string[] = [];
    const stderr: string[] = [];
    const serveCalls: Array<{ port: number }> = [];

    const secretBotToken = '99887766:AA_SUPER_SECRET_BOT_TOKEN';
    const secretGeminiKey = 'AIzaSy_SUPER_SECRET_GEMINI_KEY';

    const result = await runSetupWizard({
      envFilePath,
      ports: {
        prompt: createScriptedPrompt({
          TELEGRAM_BOT_TOKEN: secretBotToken,
          ALLOWED_TELEGRAM_USER_ID: '123456789',
          GEMINI_API_KEY: secretGeminiKey,
          LLM_MODEL: '', // accept default
          ALLOWED_TAILSCALE_USER: '', // accept auto-detected owner@example.com
          DASHBOARD_BASE_URL: '', // accept auto-detected MagicDNS URL
          HOST: '', // accept default 127.0.0.1
          PORT: '3000',
          DATABASE_PATH: '/var/lib/nia/nia.db',
          BACKUP_DIR: '/var/lib/nia/backups',
          BACKUP_REMOTE_TARGET: 'b2:nia-backups/home',
          HEALTHCHECK_PING_URL: 'https://hc-ping.com/00000000-0000-0000-0000-000000000000',
          CONFIGURE_TAILSCALE_SERVE: 'y',
        }),
        write: (line) => stdout.push(line),
        writeError: (line) => stderr.push(line),
        detectTailscaleStatus: async () => parseTailscaleStatusJson(SAMPLE_TAILSCALE_JSON),
        verifyTelegramToken: async (token) => {
          expect(token).toBe(secretBotToken);
          return { ok: true, username: 'nia_test_bot' };
        },
        verifyGeminiConfig: async ({ apiKey, model }) => {
          expect(apiKey).toBe(secretGeminiKey);
          expect(model).toBe(DEFAULT_LLM_MODEL);
          return { ok: true, modelName: `models/${model}` };
        },
        configureTailscaleServe: async (port) => {
          serveCalls.push({ port });
          return { ok: true };
        },
      },
    });

    expect(result.ok).toBe(true);
    expect(result.envFilePath).toBe(envFilePath);
    expect(result.tailscaleServeConfigured).toBe(true);
    expect(serveCalls).toEqual([{ port: 3000 }]);

    // Verify 0640 file permissions and parseable env contents
    const stat = fs.statSync(envFilePath);
    expect(stat.mode & 0o777).toBe(0o640);

    const rawEnvContent = fs.readFileSync(envFilePath, 'utf-8');
    const parsedEnv = parseEnvFile(rawEnvContent);
    const validatedConfig = parseConfig(parsedEnv);

    expect(validatedConfig.host).toBe('127.0.0.1');
    expect(validatedConfig.port).toBe(3000);
    expect(validatedConfig.authMode).toBe('tailscale');
    expect(validatedConfig.allowedTailscaleUser).toBe('owner@example.com');
    expect(validatedConfig.dashboardBaseUrl).toBe('https://nia-home.tail9a8b.ts.net');
    expect(validatedConfig.telegramBotToken).toBe(secretBotToken);
    expect(validatedConfig.allowedTelegramUserId).toBe(123456789);
    expect(validatedConfig.geminiApiKey).toBe(secretGeminiKey);
    expect(validatedConfig.llmModel).toBe(DEFAULT_LLM_MODEL);
    expect(validatedConfig.backupRemoteTarget).toBe('b2:nia-backups/home');
    expect(validatedConfig.healthcheckPingUrl).toBe(
      'https://hc-ping.com/00000000-0000-0000-0000-000000000000',
    );

    // Ensure zero secret leakage to terminal output
    const combinedOutput = [...stdout, ...stderr].join('\n');
    expect(combinedOutput).not.toContain(secretBotToken);
    expect(combinedOutput).not.toContain(secretGeminiKey);
    expect(combinedOutput).toContain('nia_test_bot');
  });

  it('rejects invalid TELEGRAM_BOT_TOKEN without writing env file or leaking token', async () => {
    const dir = makeTempDir();
    const envFilePath = path.join(dir, 'nia.env');
    const output: string[] = [];
    const badToken = '111111:BAD_SECRET_TOKEN_XYZ';

    const result = await runSetupWizard({
      envFilePath,
      ports: {
        prompt: createScriptedPrompt({
          TELEGRAM_BOT_TOKEN: badToken,
          ALLOWED_TELEGRAM_USER_ID: '123456789',
          GEMINI_API_KEY: 'AIzaSy_VALID',
          ALLOWED_TAILSCALE_USER: 'owner@example.com',
        }),
        write: (line) => output.push(line),
        writeError: (line) => output.push(line),
        detectTailscaleStatus: async () => ({ dashboardBaseUrl: undefined, tailscaleUser: undefined }),
        verifyTelegramToken: async () => ({ ok: false, error: 'Unauthorized (401)' }),
        verifyGeminiConfig: async () => ({ ok: true, modelName: 'models/gemini-2.5-flash' }),
        configureTailscaleServe: async () => ({ ok: true }),
      },
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('TELEGRAM_BOT_TOKEN');
    expect(fs.existsSync(envFilePath)).toBe(false);
    expect(output.join('\n')).not.toContain(badToken);
  });

  it('rejects non-loopback HOST without writing env file', async () => {
    const dir = makeTempDir();
    const envFilePath = path.join(dir, 'nia.env');

    const result = await runSetupWizard({
      envFilePath,
      ports: {
        prompt: createScriptedPrompt({
          TELEGRAM_BOT_TOKEN: '123:VALID_TOKEN',
          ALLOWED_TELEGRAM_USER_ID: '123456789',
          GEMINI_API_KEY: 'AIzaSy_VALID',
          ALLOWED_TAILSCALE_USER: 'owner@example.com',
          HOST: '0.0.0.0',
          PORT: '3000',
        }),
        write: () => {},
        writeError: () => {},
        detectTailscaleStatus: async () => ({ dashboardBaseUrl: undefined, tailscaleUser: undefined }),
        verifyTelegramToken: async () => ({ ok: true, username: 'nia_bot' }),
        verifyGeminiConfig: async () => ({ ok: true, modelName: 'models/gemini-2.5-flash' }),
        configureTailscaleServe: async () => ({ ok: true }),
      },
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('HOST');
    expect(fs.existsSync(envFilePath)).toBe(false);
  });

  it('rejects missing required fields and invalid Gemini model/key without writing env file', async () => {
    const dir = makeTempDir();
    const envFilePath = path.join(dir, 'nia.env');
    const badKey = 'AIzaSy_BAD_KEY_SECRET';
    const output: string[] = [];

    const missingResult = await runSetupWizard({
      envFilePath,
      ports: {
        prompt: createScriptedPrompt({
          TELEGRAM_BOT_TOKEN: '123:VALID_TOKEN',
          ALLOWED_TELEGRAM_USER_ID: '', // missing!
          GEMINI_API_KEY: 'AIzaSy_VALID',
          ALLOWED_TAILSCALE_USER: '',
        }),
        write: (l) => output.push(l),
        writeError: (l) => output.push(l),
        detectTailscaleStatus: async () => ({ dashboardBaseUrl: undefined, tailscaleUser: undefined }),
        verifyTelegramToken: async () => ({ ok: true, username: 'nia_bot' }),
        verifyGeminiConfig: async () => ({ ok: true, modelName: 'models/gemini-2.5-flash' }),
        configureTailscaleServe: async () => ({ ok: true }),
      },
    });

    expect(missingResult.ok).toBe(false);
    expect(missingResult.error).toContain('ALLOWED_TELEGRAM_USER_ID');
    expect(fs.existsSync(envFilePath)).toBe(false);

    const badLlmResult = await runSetupWizard({
      envFilePath,
      ports: {
        prompt: createScriptedPrompt({
          TELEGRAM_BOT_TOKEN: '123:VALID_TOKEN',
          ALLOWED_TELEGRAM_USER_ID: '123456789',
          GEMINI_API_KEY: badKey,
          LLM_MODEL: 'nonexistent-model-xyz',
          ALLOWED_TAILSCALE_USER: 'owner@example.com',
        }),
        write: (l) => output.push(l),
        writeError: (l) => output.push(l),
        detectTailscaleStatus: async () => ({ dashboardBaseUrl: undefined, tailscaleUser: undefined }),
        verifyTelegramToken: async () => ({ ok: true, username: 'nia_bot' }),
        verifyGeminiConfig: async () => ({ ok: false, error: 'Model not found (404)' }),
        configureTailscaleServe: async () => ({ ok: true }),
      },
    });

    expect(badLlmResult.ok).toBe(false);
    expect(badLlmResult.error).toContain('LLM_MODEL');
    expect(fs.existsSync(envFilePath)).toBe(false);
    expect(output.join('\n')).not.toContain(badKey);
  });

  it('redacts TELEGRAM_BOT_TOKEN and GEMINI_API_KEY from fetch failure error messages', async () => {
    const secretToken = '987654321:AA_SUPER_SECRET_BOT_TOKEN_99';
    const tgResult = await defaultVerifyTelegramToken(secretToken, async () => {
      throw new Error(
        `request to https://api.telegram.org/bot${encodeURIComponent(secretToken)}/getMe failed (ECONNREFUSED)`,
      );
    });
    expect(tgResult.ok).toBe(false);
    expect(tgResult.error).toBeDefined();
    expect(tgResult.error).not.toContain(secretToken);
    expect(tgResult.error).not.toContain(encodeURIComponent(secretToken));
    expect(tgResult.error).toContain('[REDACTED]');

    const secretApiKey = 'AIzaSy_SUPER_SECRET_KEY_1234567890';
    const geminiResult = await defaultVerifyGeminiConfig(
      { apiKey: secretApiKey, model: 'gemini-2.5-flash' },
      async () => {
        throw new Error(`network failure using key ${secretApiKey}`);
      },
    );
    expect(geminiResult.ok).toBe(false);
    expect(geminiResult.error).toBeDefined();
    expect(geminiResult.error).not.toContain(secretApiKey);
    expect(geminiResult.error).toContain('[REDACTED]');
  });
});
