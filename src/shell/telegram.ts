import type Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import type { NiaDatabase } from '../db/index.js';
import { shellState } from '../db/schema.js';
import {
  validateCapabilities,
  type Capability,
  type CapabilityCommand,
} from './capability.js';
import { systemClock, type Clock } from './clock.js';
import { createSecretRedactor, type SecretRedactor } from './logger.js';

export const TELEGRAM_LAST_UPDATE_ID_KEY = 'telegram.last_update_id';

export interface TelegramLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export const defaultTelegramLogger: TelegramLogger = {
  info(message, meta) {
    console.info(meta ? `${message} ${JSON.stringify(meta)}` : message);
  },
  warn(message, meta) {
    console.warn(meta ? `${message} ${JSON.stringify(meta)}` : message);
  },
  error(message, meta) {
    console.error(meta ? `${message} ${JSON.stringify(meta)}` : message);
  },
};

export interface TelegramUser {
  readonly id: number;
  readonly is_bot?: boolean;
  readonly first_name?: string;
  readonly username?: string;
}

export interface TelegramChat {
  readonly id: number;
  readonly type: 'private' | 'group' | 'supergroup' | 'channel' | string;
}

export interface TelegramMessageEntity {
  readonly type: string;
  readonly offset: number;
  readonly length: number;
  readonly url?: string;
}

export interface TelegramInlineKeyboardButton {
  readonly text: string;
  readonly url?: string;
  readonly callback_data?: string;
}

export interface TelegramInlineKeyboardMarkup {
  readonly inline_keyboard: readonly (readonly TelegramInlineKeyboardButton[])[];
}

export interface TelegramLinkPreviewOptions {
  readonly is_disabled?: boolean;
  readonly url?: string;
}

export interface TelegramReplyParameters {
  readonly message_id: number;
  readonly allow_sending_without_reply?: boolean;
}

export interface TelegramMessage {
  readonly message_id: number;
  readonly chat: TelegramChat;
  readonly from?: TelegramUser;
  readonly date?: number;
  readonly text?: string;
  readonly entities?: readonly TelegramMessageEntity[];
  readonly caption?: string;
  readonly caption_entities?: readonly TelegramMessageEntity[];
  readonly reply_markup?: TelegramInlineKeyboardMarkup;
  readonly link_preview_options?: TelegramLinkPreviewOptions;
  readonly forward_origin?: Record<string, unknown>;
}

export interface TelegramCallbackQuery {
  readonly id: string;
  readonly from: TelegramUser;
  readonly message?: TelegramMessage;
  readonly data?: string;
}

export interface TelegramUpdate {
  readonly update_id: number;
  readonly message?: TelegramMessage;
  readonly callback_query?: TelegramCallbackQuery;
}

export interface TelegramGetUpdatesParams {
  readonly offset?: number;
  readonly timeout?: number;
  readonly limit?: number;
  readonly allowed_updates?: readonly string[];
}

export interface TelegramSendMessageParams {
  readonly chat_id: number;
  readonly text: string;
  readonly parse_mode?: 'HTML';
  readonly link_preview_options?: TelegramLinkPreviewOptions;
  readonly reply_parameters?: TelegramReplyParameters;
  readonly reply_markup?: TelegramInlineKeyboardMarkup;
}

export interface TelegramEditMessageTextParams {
  readonly chat_id: number;
  readonly message_id: number;
  readonly text: string;
  readonly parse_mode?: 'HTML';
  readonly link_preview_options?: TelegramLinkPreviewOptions;
  readonly reply_markup?: TelegramInlineKeyboardMarkup;
}

export interface TelegramAnswerCallbackQueryParams {
  readonly callback_query_id: string;
  readonly text?: string;
  readonly show_alert?: boolean;
}

/**
 * External I/O boundary for Telegram Bot API calls (injected in tests via FakeTelegramApiClient;
 * implemented by HttpTelegramApiClient in production and paced/coalesced in Ticket #22).
 */
export interface TelegramApiClient {
  deleteWebhook(params?: { readonly drop_pending_updates?: boolean }): Promise<boolean>;
  getUpdates(params: TelegramGetUpdatesParams, signal?: AbortSignal): Promise<TelegramUpdate[]>;
  sendMessage(params: TelegramSendMessageParams): Promise<TelegramMessage>;
  editMessageText(params: TelegramEditMessageTextParams): Promise<TelegramMessage | true>;
  answerCallbackQuery(params: TelegramAnswerCallbackQueryParams): Promise<boolean>;
  setMyCommands(commands: readonly CapabilityCommand[]): Promise<boolean>;
}

export interface TelegramStatusReplyOptions {
  readonly parse_mode?: 'HTML';
  readonly link_preview_options?: TelegramLinkPreviewOptions;
  readonly reply_markup?: TelegramInlineKeyboardMarkup;
}

/**
 * Assistant Shell status-reply handle (ADR-0003): hides Telegram edit pacing/coalescing
 * behind openStatusReply / update / finish.
 */
export interface TelegramStatusReplyHandle {
  readonly chatId: number;
  readonly messageId: number;
  update(text: string, options?: TelegramStatusReplyOptions): Promise<void>;
  finish(text: string, options?: TelegramStatusReplyOptions): Promise<void>;
}

export interface TelegramStatusReplyFactory {
  openStatusReply(
    chatId: number,
    replyToMessageId: number | undefined,
    initialText: string,
  ): Promise<TelegramStatusReplyHandle>;
  attachStatusReply(chatId: number, messageId: number): TelegramStatusReplyHandle;
}

export interface TelegramDispatchContext {
  readonly telegram: TelegramApiClient;
  /** Optional Tier 2 client for final/duplicate cards when outbound pacing is active. */
  readonly finalCardTelegram?: TelegramApiClient;
  readonly statusReplies: TelegramStatusReplyFactory;
  readonly dashboardBaseUrl?: string;
  readonly clock: Clock;
  /**
   * Executes `fn` and persists `shell_state['telegram.last_update_id'] = String(update.update_id)`
   * inside one synchronous SQLite `BEGIN IMMEDIATE` transaction (ADR-0007).
   */
  commitUpdateAtomically<T>(fn: (db: NiaDatabase, sqlite: Database.Database) => T): T;
}

export function createTelegramStatusReplyFactory(
  telegram: TelegramApiClient,
): TelegramStatusReplyFactory {
  function createHandle(chatId: number, messageId: number): TelegramStatusReplyHandle {
    let lastText: string | null = null;

    const edit = async (text: string, options?: TelegramStatusReplyOptions): Promise<void> => {
      if (lastText === text && !options?.reply_markup) return;
      try {
        await telegram.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text,
          parse_mode: options?.parse_mode,
          link_preview_options: options?.link_preview_options,
          reply_markup: options?.reply_markup,
        });
        lastText = text;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('message is not modified')) {
          lastText = text;
          return;
        }
        throw error;
      }
    };

    return {
      chatId,
      messageId,
      update: edit,
      finish: edit,
    };
  }

  return {
    async openStatusReply(
      chatId: number,
      replyToMessageId: number | undefined,
      initialText: string,
    ): Promise<TelegramStatusReplyHandle> {
      const sent = await telegram.sendMessage({
        chat_id: chatId,
        text: initialText,
        link_preview_options: { is_disabled: true },
        reply_parameters:
          replyToMessageId !== undefined
            ? { message_id: replyToMessageId, allow_sending_without_reply: true }
            : undefined,
      });
      return createHandle(chatId, sent.message_id);
    },
    attachStatusReply(chatId: number, messageId: number): TelegramStatusReplyHandle {
      return createHandle(chatId, messageId);
    },
  };
}

export class TelegramApiError extends Error {
  readonly method: string;
  readonly status: number;
  readonly description: string;
  readonly retryAfterSeconds?: number;

  constructor(options: {
    readonly method: string;
    readonly status: number;
    readonly description: string;
    readonly retryAfterSeconds?: number;
  }) {
    super(`Telegram API ${options.method} failed (${options.status}): ${options.description}`);
    this.name = 'TelegramApiError';
    this.method = options.method;
    this.status = options.status;
    this.description = options.description;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export function isTelegramNotModifiedError(error: unknown): boolean {
  if (error instanceof TelegramApiError) {
    return (
      error.status === 400 &&
      error.description.toLowerCase().includes('message is not modified')
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes('message is not modified');
}

export function getTelegramRetryAfterSeconds(error: unknown): number | null {
  if (error instanceof TelegramApiError && error.status === 429) {
    return error.retryAfterSeconds ?? 1;
  }
  return null;
}

export class HttpTelegramApiClient implements TelegramApiClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly redactor: SecretRedactor;

  constructor(
    botToken: string,
    apiOrigin = 'https://api.telegram.org',
    fetchFn: typeof fetch = fetch,
  ) {
    this.baseUrl = `${apiOrigin.replace(/\/+$/, '')}/bot${botToken}`;
    this.fetchFn = fetchFn;
    this.redactor = createSecretRedactor([botToken]);
  }

  private async call<T>(
    method: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw error;
      }
      if (error instanceof Error && error.name === 'AbortError') {
        throw error;
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw new Error(this.redactor.redactString(rawMessage));
    }
    const body = (await res.json()) as {
      ok: boolean;
      error_code?: number;
      result?: T;
      description?: string;
      parameters?: { retry_after?: number };
    };
    if (!res.ok || !body.ok) {
      throw new TelegramApiError({
        method,
        status: body.error_code ?? res.status,
        description: this.redactor.redactString(body.description ?? 'unknown error'),
        retryAfterSeconds: body.parameters?.retry_after,
      });
    }
    return body.result as T;
  }

  deleteWebhook(params: { readonly drop_pending_updates?: boolean } = {}): Promise<boolean> {
    return this.call<boolean>('deleteWebhook', {
      drop_pending_updates: params.drop_pending_updates ?? false,
    });
  }

  getUpdates(params: TelegramGetUpdatesParams, signal?: AbortSignal): Promise<TelegramUpdate[]> {
    return this.call<TelegramUpdate[]>(
      'getUpdates',
      {
        ...(params.offset !== undefined ? { offset: params.offset } : {}),
        timeout: params.timeout ?? 30,
        limit: params.limit ?? 100,
        allowed_updates: params.allowed_updates ?? ['message', 'callback_query'],
      },
      signal,
    );
  }

  sendMessage(params: TelegramSendMessageParams): Promise<TelegramMessage> {
    return this.call<TelegramMessage>('sendMessage', { ...params });
  }

  editMessageText(params: TelegramEditMessageTextParams): Promise<TelegramMessage | true> {
    return this.call<TelegramMessage | true>('editMessageText', { ...params });
  }

  answerCallbackQuery(params: TelegramAnswerCallbackQueryParams): Promise<boolean> {
    return this.call<boolean>('answerCallbackQuery', { ...params });
  }

  setMyCommands(commands: readonly CapabilityCommand[]): Promise<boolean> {
    return this.call<boolean>('setMyCommands', {
      commands: commands.map((c) => ({
        command: c.command.replace(/^\/+/, '').toLowerCase(),
        description: c.description,
      })),
    });
  }
}

export interface TelegramPollerHealth {
  readonly running: boolean;
  readonly lastPollAt: number | null;
  readonly lastUpdateId: number | null;
  readonly conflictStreak: number;
  readonly consecutiveErrors: number;
  readonly lastError: string | null;
  readonly lastErrorAt: number | null;
}

export interface TelegramPollErrorEvent {
  readonly status?: number;
  readonly message: string;
  readonly conflictStreak: number;
  readonly consecutiveErrors: number;
}

export interface TelegramPollerOptions {
  readonly db: NiaDatabase;
  readonly sqlite: Database.Database;
  readonly telegram: TelegramApiClient;
  readonly finalCardTelegram?: TelegramApiClient;
  readonly statusReplies?: TelegramStatusReplyFactory;
  readonly capabilities: readonly Capability[];
  readonly allowedUserId: number;
  readonly dashboardBaseUrl?: string;
  readonly clock?: Clock;
  readonly logger?: TelegramLogger;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly pollTimeoutSeconds?: number;
  readonly onPollError?: (event: TelegramPollErrorEvent) => void;
  readonly formatStatusHtml?: () => Promise<string> | string;
}

export interface TelegramPoller {
  pollOnce(signal?: AbortSignal): Promise<number>;
  start(): Promise<void>;
  stop(): Promise<void>;
  getLastUpdateId(): number | null;
  getHealth(): TelegramPollerHealth;
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseSlashCommand(text: string): { command: string; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match || !match[1]) return null;
  return {
    command: match[1].toLowerCase(),
    args: (match[2] ?? '').trim(),
  };
}

export function createTelegramPoller(options: TelegramPollerOptions): TelegramPoller {
  validateCapabilities(options.capabilities);

  const clock = options.clock ?? systemClock;
  const logger = options.logger ?? defaultTelegramLogger;
  const sleep = options.sleep ?? defaultAbortableSleep;
  const statusReplies =
    options.statusReplies ?? createTelegramStatusReplyFactory(options.telegram);
  const pollTimeoutSeconds = options.pollTimeoutSeconds ?? 30;

  let running = false;
  let loopController: AbortController | null = null;
  let loopPromise: Promise<void> | null = null;
  let lastPollAt: number | null = null;
  let conflictStreak = 0;
  let consecutiveErrors = 0;
  let lastError: string | null = null;
  let lastErrorAt: number | null = null;

  function readPersistedUpdateId(): number | null {
    const row = options.db
      .select()
      .from(shellState)
      .where(eq(shellState.key, TELEGRAM_LAST_UPDATE_ID_KEY))
      .get();
    if (!row) return null;
    const parsed = Number.parseInt(row.value, 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }

  function writePersistedUpdateIdInTx(updateId: number): void {
    const now = clock.now();
    options.db
      .insert(shellState)
      .values({
        key: TELEGRAM_LAST_UPDATE_ID_KEY,
        value: String(updateId),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: shellState.key,
        set: {
          value: String(updateId),
          updatedAt: now,
        },
      })
      .run();
  }

  function commitOffsetOnly(updateId: number): void {
    options.sqlite.transaction(() => {
      writePersistedUpdateIdInTx(updateId);
    }).immediate();
  }

  function isAuthorizedUpdate(update: TelegramUpdate): boolean {
    if (update.message) {
      return (
        update.message.chat.type === 'private' &&
        update.message.from?.id === options.allowedUserId
      );
    }
    if (update.callback_query) {
      const chat = update.callback_query.message?.chat;
      if (!chat || chat.type !== 'private') return false;
      return update.callback_query.from.id === options.allowedUserId;
    }
    return false;
  }

  function logUnauthorizedUpdate(update: TelegramUpdate): void {
    if (update.message) {
      logger.warn('Ignored unauthorized Telegram message', {
        updateId: update.update_id,
        chatId: update.message.chat.id,
        chatType: update.message.chat.type,
        fromId: update.message.from?.id ?? null,
      });
    } else if (update.callback_query) {
      logger.warn('Ignored unauthorized Telegram callback_query', {
        updateId: update.update_id,
        chatId: update.callback_query.message?.chat.id ?? null,
        chatType: update.callback_query.message?.chat.type ?? null,
        fromId: update.callback_query.from.id,
      });
    } else {
      logger.warn('Ignored unsupported Telegram update', {
        updateId: update.update_id,
      });
    }
  }

  function buildHelpText(): string {
    const lines = [
      'Nia Assistant Shell',
      '',
      'Built-in commands:',
      '/start - Welcome & quick overview',
      '/help - Show available commands',
      '/status - Show Nia health summary',
    ];
    for (const capability of options.capabilities) {
      const cmds = capability.telegram?.commands ?? [];
      if (cmds.length > 0) {
        lines.push('', `${capability.metadata.name}:`);
        for (const cmd of cmds) {
          lines.push(`/${cmd.command.replace(/^\/+/, '')} - ${cmd.description}`);
        }
      }
    }
    lines.push(
      '',
      'Send any http(s) URL (with an optional note) to save a Bookmark, or send #tag to recall by Tag.',
    );
    return lines.join('\n');
  }

  async function dispatchUpdate(update: TelegramUpdate): Promise<void> {
    if (!isAuthorizedUpdate(update)) {
      logUnauthorizedUpdate(update);
      commitOffsetOnly(update.update_id);
      return;
    }

    let offsetCommitted = false;
    let callbackAnswered = false;

    const trackedTelegram: TelegramApiClient = update.callback_query
      ? {
          deleteWebhook: (p) => options.telegram.deleteWebhook(p),
          getUpdates: (p, s) => options.telegram.getUpdates(p, s),
          sendMessage: (p) => options.telegram.sendMessage(p),
          editMessageText: (p) => options.telegram.editMessageText(p),
          answerCallbackQuery: async (p) => {
            if (p.callback_query_id === update.callback_query?.id) {
              callbackAnswered = true;
            }
            return options.telegram.answerCallbackQuery(p);
          },
          setMyCommands: (c) => options.telegram.setMyCommands(c),
        }
      : options.telegram;

    const ctx: TelegramDispatchContext = {
      telegram: trackedTelegram,
      finalCardTelegram: options.finalCardTelegram ?? options.telegram,
      statusReplies,
      dashboardBaseUrl: options.dashboardBaseUrl,
      clock,
      commitUpdateAtomically<T>(fn: (db: NiaDatabase, sqlite: Database.Database) => T): T {
        const result = options.sqlite.transaction(() => {
          const inner = fn(options.db, options.sqlite);
          writePersistedUpdateIdInTx(update.update_id);
          return inner;
        }).immediate();
        offsetCommitted = true;
        return result;
      },
    };

    // Tier 2: Callback queries by unique Capability prefix
    if (update.callback_query) {
      const data = update.callback_query.data ?? '';
      const target = options.capabilities.find(
        (cap) =>
          cap.telegram?.callbackPrefix &&
          data.startsWith(cap.telegram.callbackPrefix),
      );
      try {
        if (target?.telegram?.handleCallback) {
          await target.telegram.handleCallback(data, update, ctx);
        }
      } finally {
        if (!callbackAnswered) {
          await options.telegram.answerCallbackQuery({
            callback_query_id: update.callback_query.id,
          });
        }
      }
      if (!offsetCommitted) {
        commitOffsetOnly(update.update_id);
      }
      return;
    }

    const message = update.message;
    if (!message) {
      commitOffsetOnly(update.update_id);
      return;
    }

    // Tier 1: Slash commands (exact match; unknown /cmd never falls through)
    const parsedCmd = message.text ? parseSlashCommand(message.text) : null;
    if (parsedCmd) {
      if (parsedCmd.command === 'start' || parsedCmd.command === 'help') {
        commitOffsetOnly(update.update_id);
        offsetCommitted = true;
        await options.telegram.sendMessage({
          chat_id: message.chat.id,
          text: buildHelpText(),
          link_preview_options: { is_disabled: true },
        });
        return;
      }
      if (parsedCmd.command === 'status') {
        commitOffsetOnly(update.update_id);
        offsetCommitted = true;
        if (options.formatStatusHtml) {
          const html = await options.formatStatusHtml();
          await options.telegram.sendMessage({
            chat_id: message.chat.id,
            text: html,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
          });
          return;
        }
        const lines = ['Nia status: OK'];
        for (const cap of options.capabilities) {
          if (cap.getStatus) {
            const st = await cap.getStatus();
            lines.push(`• ${cap.metadata.name}: ${st.summary ?? (st.ok ? 'OK' : 'Degraded')}`);
          }
        }
        await options.telegram.sendMessage({
          chat_id: message.chat.id,
          text: lines.join('\n'),
          link_preview_options: { is_disabled: true },
        });
        return;
      }

      const owner = options.capabilities.find((cap) =>
        cap.telegram?.commands?.some(
          (c) => c.command.replace(/^\/+/, '').toLowerCase() === parsedCmd.command,
        ),
      );
      if (owner?.telegram?.handleCommand) {
        await owner.telegram.handleCommand(parsedCmd.command, parsedCmd.args, update, ctx);
      } else {
        await options.telegram.sendMessage({
          chat_id: message.chat.id,
          text: `Unknown command /${parsedCmd.command}. Send /help to see available commands.`,
          link_preview_options: { is_disabled: true },
        });
      }
      if (!offsetCommitted) {
        commitOffsetOnly(update.update_id);
      }
      return;
    }

    // Tier 3: Non-command messages evaluated in Capability registration order (first match wins)
    const matched = options.capabilities.find((cap) => cap.telegram?.match?.(update) === true);
    if (matched?.telegram?.handleMessage) {
      await matched.telegram.handleMessage(update, ctx);
      if (!offsetCommitted) {
        commitOffsetOnly(update.update_id);
      }
      return;
    }

    // Tier 4: Explicit unmatched fallback hint
    commitOffsetOnly(update.update_id);
    await options.telegram.sendMessage({
      chat_id: message.chat.id,
      text: 'Send any http(s) URL to save a Bookmark, send #tag to browse a Tag, or use /help to see available commands.',
      link_preview_options: { is_disabled: true },
    });
  }

  async function pollOnce(signal?: AbortSignal): Promise<number> {
    const lastId = readPersistedUpdateId();
    let updates: TelegramUpdate[];
    try {
      updates = await options.telegram.getUpdates(
        {
          offset: lastId !== null ? lastId + 1 : undefined,
          timeout: pollTimeoutSeconds,
          limit: 100,
          allowed_updates: ['message', 'callback_query'],
        },
        signal,
      );
    } catch (error) {
      const isAbort =
        signal?.aborted ||
        (error instanceof DOMException && error.name === 'AbortError') ||
        (error instanceof Error && error.name === 'AbortError');
      if (!isAbort) {
        consecutiveErrors += 1;
        const status = error instanceof TelegramApiError ? error.status : undefined;
        if (status === 409) {
          conflictStreak += 1;
        }
        const message = error instanceof Error ? error.message : String(error);
        lastError = message;
        lastErrorAt = clock.now();
        options.onPollError?.({
          status,
          message,
          conflictStreak,
          consecutiveErrors,
        });
      }
      throw error;
    }

    lastPollAt = clock.now();
    conflictStreak = 0;
    consecutiveErrors = 0;
    lastError = null;
    lastErrorAt = null;

    let processed = 0;
    for (const update of updates) {
      if (signal?.aborted) break;
      await dispatchUpdate(update);
      processed += 1;
    }
    return processed;
  }

  return {
    pollOnce,
    getLastUpdateId: readPersistedUpdateId,
    getHealth(): TelegramPollerHealth {
      return {
        running,
        lastPollAt,
        lastUpdateId: readPersistedUpdateId(),
        conflictStreak,
        consecutiveErrors,
        lastError,
        lastErrorAt,
      };
    },
    async start(): Promise<void> {
      if (running) return;
      running = true;

      await options.telegram.deleteWebhook({ drop_pending_updates: false });
      const allCommands: CapabilityCommand[] = [
        { command: 'start', description: 'Welcome & quick overview' },
        { command: 'help', description: 'Show available commands' },
        { command: 'status', description: 'Show Nia health summary' },
        ...options.capabilities.flatMap((c) => c.telegram?.commands ?? []),
      ];
      await options.telegram.setMyCommands(allCommands);

      loopController = new AbortController();
      const signal = loopController.signal;
      loopPromise = (async () => {
        while (running && !signal.aborted) {
          try {
            await pollOnce(signal);
          } catch (error) {
            if (signal.aborted || !running) break;
            if (error instanceof TelegramApiError && error.status === 409) {
              const backoffMs = Math.min(30_000, 5_000 * 2 ** Math.max(0, conflictStreak - 1));
              logger.error(
                'Telegram getUpdates 409 Conflict — another bot poller or webhook is active; backing off',
                {
                  status: 409,
                  description: error.description,
                  conflictStreak,
                  backoffMs,
                },
              );
              await sleep(backoffMs, signal);
            } else {
              logger.warn('Telegram getUpdates transient error; retrying after backoff', {
                error: error instanceof Error ? error.message : String(error),
              });
              await sleep(1_000, signal);
            }
          }
        }
      })();
    },
    async stop(): Promise<void> {
      running = false;
      loopController?.abort();
      await loopPromise;
      loopPromise = null;
      loopController = null;
    },
  };
}
