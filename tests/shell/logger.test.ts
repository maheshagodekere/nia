import { describe, expect, it } from 'vitest';
import { createShellLogger } from '../../src/shell/logger.js';

describe('Assistant Shell structured JSON logger', () => {
  it('writes single-line JSON records to stdout for info/warn and stderr for error/fatal, honoring level threshold and child bindings', () => {
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const logger = createShellLogger({
      level: 'info',
      stdout: (line) => stdoutLines.push(line),
      stderr: (line) => stderrLines.push(line),
      now: () => new Date('2026-01-15T12:00:00.000Z'),
    });

    logger.debug({ hidden: true }, 'should not be emitted');
    logger.info({ port: 3000 }, 'server started');
    logger.warn({ authMode: 'local-dev' }, 'local-dev warning');

    const child = logger.child({ component: 'http' });
    child.error({ status: 500 }, 'request failed');
    child.fatal({ reason: 'boot' }, 'fatal crash');

    expect(stdoutLines).toHaveLength(2);
    expect(stderrLines).toHaveLength(2);

    for (const line of [...stdoutLines, ...stderrLines]) {
      expect(line.endsWith('\n')).toBe(true);
      expect(line.trim().split('\n')).toHaveLength(1);
    }

    expect(JSON.parse(stdoutLines[0]!)).toEqual({
      level: 'info',
      time: '2026-01-15T12:00:00.000Z',
      msg: 'server started',
      port: 3000,
    });
    expect(JSON.parse(stdoutLines[1]!)).toEqual({
      level: 'warn',
      time: '2026-01-15T12:00:00.000Z',
      msg: 'local-dev warning',
      authMode: 'local-dev',
    });
    expect(JSON.parse(stderrLines[0]!)).toEqual({
      level: 'error',
      time: '2026-01-15T12:00:00.000Z',
      component: 'http',
      msg: 'request failed',
      status: 500,
    });
    expect(JSON.parse(stderrLines[1]!)).toEqual({
      level: 'fatal',
      time: '2026-01-15T12:00:00.000Z',
      component: 'http',
      msg: 'fatal crash',
      reason: 'boot',
    });
  });

  it('scrubs TELEGRAM_BOT_TOKEN (including bot URLs), GEMINI_API_KEY, Bearer tokens, Authorization, and Cookie across payloads and error stacks', () => {
    const botToken = '987654321:AAH_SuperSecretTelegramTokenValue';
    const geminiKey = 'AIzaSyTestSecretGeminiKeyValue123456789';
    const bearerSecret = 'eyJhbGciOiJIUzI1NiJ9.secret-jwt-payload.signature';
    const cookieSecret = 'session=super-secret-cookie-value; csrf=xyz';
    const unregisteredBotToken = '111222333:BBX_UnregisteredBotToken999';

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const logger = createShellLogger({
      level: 'debug',
      secrets: [botToken, geminiKey],
      stdout: (line) => stdoutLines.push(line),
      stderr: (line) => stderrLines.push(line),
    });

    const cause = new Error(
      `Upstream failed at https://api.telegram.org/bot${botToken}/getUpdates?key=${geminiKey}`,
    );
    const err = new Error(
      `Request failed with Bearer ${bearerSecret} and https://api.telegram.org/bot${unregisteredBotToken}/sendMessage`,
      { cause },
    );
    err.stack = [
      `Error: ${err.message}`,
      `    at fetch (https://api.telegram.org/bot${botToken}/getUpdates:1:1)`,
      `    at callGemini (key=${geminiKey})`,
    ].join('\n');

    const circular: Record<string, unknown> = {
      headers: {
        Authorization: `Bearer ${bearerSecret}`,
        Cookie: cookieSecret,
        'set-cookie': 'sid=abc123',
        'x-goog-api-key': geminiKey,
        'content-type': 'application/json',
      },
      nested: [{ url: `https://api.telegram.org/bot${botToken}/getUpdates` }],
    };
    circular.self = circular;

    logger.info(
      {
        request: circular,
        rawMessage: `token=${botToken} gemini=${geminiKey}`,
      },
      `Fetched https://api.telegram.org/bot${botToken}/getUpdates`,
    );
    logger.error({ err }, `Bot call failed for ${botToken}`);

    const combined = [...stdoutLines, ...stderrLines].join('');

    // Zero secret leakage anywhere in raw JSON output
    expect(combined).not.toContain(botToken);
    expect(combined).not.toContain(geminiKey);
    expect(combined).not.toContain(bearerSecret);
    expect(combined).not.toContain(cookieSecret);
    expect(combined).not.toContain('sid=abc123');
    expect(combined).not.toContain(unregisteredBotToken);

    const infoParsed = JSON.parse(stdoutLines[0]!) as {
      msg: string;
      request: {
        headers: Record<string, string>;
        nested: Array<{ url: string }>;
        self: string;
      };
    };
    expect(infoParsed.msg).toBe('Fetched https://api.telegram.org/bot[REDACTED]/getUpdates');
    expect(infoParsed.request.headers.Authorization).toBe('[REDACTED]');
    expect(infoParsed.request.headers.Cookie).toBe('[REDACTED]');
    expect(infoParsed.request.headers['set-cookie']).toBe('[REDACTED]');
    expect(infoParsed.request.headers['x-goog-api-key']).toBe('[REDACTED]');
    expect(infoParsed.request.headers['content-type']).toBe('application/json');
    expect(infoParsed.request.nested[0]!.url).toBe(
      'https://api.telegram.org/bot[REDACTED]/getUpdates',
    );
    expect(infoParsed.request.self).toBe('[Circular]');

    const errParsed = JSON.parse(stderrLines[0]!) as {
      err: { name: string; message: string; stack: string; cause: { message: string } };
    };
    expect(errParsed.err.name).toBe('Error');
    expect(errParsed.err.message).toContain('Bearer [REDACTED]');
    expect(errParsed.err.message).toContain('https://api.telegram.org/bot[REDACTED]/sendMessage');
    expect(errParsed.err.stack).toContain('https://api.telegram.org/bot[REDACTED]/getUpdates');
    expect(errParsed.err.cause.message).toContain('https://api.telegram.org/bot[REDACTED]/getUpdates');
  });
});
