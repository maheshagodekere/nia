import type { CapabilityCommand } from './capability.js';
import { systemClock, type Clock } from './clock.js';
import {
  getTelegramRetryAfterSeconds,
  isTelegramNotModifiedError,
  type TelegramAnswerCallbackQueryParams,
  type TelegramApiClient,
  type TelegramEditMessageTextParams,
  type TelegramGetUpdatesParams,
  type TelegramMessage,
  type TelegramSendMessageParams,
  type TelegramStatusReplyFactory,
  type TelegramStatusReplyHandle,
  type TelegramStatusReplyOptions,
  type TelegramUpdate,
} from './telegram.js';

export const PacerPriority = {
  INTERACTIVE: 1,
  FINAL_CARD: 2,
  QUEUED_RECEIPT: 3,
  STAGE_EDIT: 4,
} as const;

export type PacerPriorityValue = (typeof PacerPriority)[keyof typeof PacerPriority];

export interface PacerScheduler {
  setTimeout(fn: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export const defaultPacerScheduler: PacerScheduler = {
  setTimeout: (fn, delayMs) => setTimeout(fn, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
};

export interface TelegramPacerOptions {
  readonly telegram: TelegramApiClient;
  readonly clock?: Clock;
  readonly scheduler?: PacerScheduler;
  /** Steady-state requests per second per chat (default: 1). */
  readonly ratePerSecond?: number;
  /** Token bucket burst capacity per chat (default: 3). */
  readonly burst?: number;
  /** Minimum interval between edits to the same message in ms (default: 1000). */
  readonly minEditIntervalMs?: number;
}

export interface TelegramPacer {
  enqueue<T>(
    chatId: number,
    priority: PacerPriorityValue,
    fn: () => Promise<T>,
  ): Promise<T>;
  scheduleStageEdit(params: TelegramEditMessageTextParams): Promise<void>;
  finishMessageEdit(params: TelegramEditMessageTextParams): Promise<void>;
  sendMessage(
    params: TelegramSendMessageParams,
    priority?: PacerPriorityValue,
  ): Promise<TelegramMessage>;
  editMessageText(
    params: TelegramEditMessageTextParams,
    priority?: PacerPriorityValue,
  ): Promise<TelegramMessage | true>;
  answerCallbackQuery(params: TelegramAnswerCallbackQueryParams): Promise<boolean>;
  createClient(defaultPriority?: PacerPriorityValue): TelegramApiClient;
  createStatusReplyFactory(): TelegramStatusReplyFactory;
  pendingCount(chatId?: number): number;
  stop(): void;
}

interface QueuedTask {
  readonly id: number;
  readonly chatId: number;
  readonly priority: PacerPriorityValue;
  readonly coalesceKey?: string;
  notBeforeMs: number;
  fn: () => Promise<unknown>;
  resolvers: Array<{
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
  }>;
  cancelled: boolean;
}

interface ChatBucketState {
  tokens: number;
  lastRefillMs: number;
  blockedUntilMs: number;
  inFlight: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  queue: QueuedTask[];
}

export function createTelegramPacer(options: TelegramPacerOptions): TelegramPacer {
  const clock = options.clock ?? systemClock;
  const scheduler = options.scheduler ?? defaultPacerScheduler;
  const ratePerSecond = options.ratePerSecond ?? 1;
  const tokenIntervalMs = Math.round(1000 / ratePerSecond);
  const burst = options.burst ?? 3;
  const minEditIntervalMs = options.minEditIntervalMs ?? 1_000;

  let nextTaskId = 1;
  let stopped = false;
  let globalBlockedUntilMs = 0;

  const chats = new Map<number, ChatBucketState>();
  const lastMessageTouchMs = new Map<string, number>();

  function messageKey(chatId: number, messageId: number): string {
    return `${chatId}:${messageId}`;
  }

  function getOrCreateChat(chatId: number): ChatBucketState {
    let state = chats.get(chatId);
    if (!state) {
      state = {
        tokens: burst,
        lastRefillMs: clock.now(),
        blockedUntilMs: 0,
        inFlight: false,
        timer: null,
        queue: [],
      };
      chats.set(chatId, state);
    }
    return state;
  }

  function refillTokens(state: ChatBucketState, nowMs: number): void {
    const elapsed = Math.max(0, nowMs - state.lastRefillMs);
    if (elapsed <= 0) return;
    const gained = Math.floor(elapsed / tokenIntervalMs);
    if (gained > 0) {
      state.tokens = Math.min(burst, state.tokens + gained);
      state.lastRefillMs += gained * tokenIntervalMs;
    }
    if (state.tokens >= burst) {
      state.lastRefillMs = nowMs;
    }
  }

  function clearChatTimer(state: ChatBucketState): void {
    if (state.timer !== null) {
      scheduler.clearTimeout(state.timer);
      state.timer = null;
    }
  }

  function schedulePump(chatId: number, delayMs: number): void {
    if (stopped) return;
    const state = getOrCreateChat(chatId);
    clearChatTimer(state);
    state.timer = scheduler.setTimeout(() => {
      state.timer = null;
      pumpChat(chatId);
    }, Math.max(0, delayMs));
  }

  function pickNextReadyTask(
    state: ChatBucketState,
    nowMs: number,
  ): { task: QueuedTask | null; nextNotBeforeMs: number | null } {
    state.queue = state.queue.filter((t) => !t.cancelled);
    if (state.queue.length === 0) {
      return { task: null, nextNotBeforeMs: null };
    }

    // Strict 4-tier priority order, FIFO (ascending id) within each tier
    state.queue.sort((a, b) => a.priority - b.priority || a.id - b.id);

    let earliestBlocked: number | null = null;
    for (let i = 0; i < state.queue.length; i++) {
      const candidate = state.queue[i]!;
      if (candidate.notBeforeMs <= nowMs) {
        state.queue.splice(i, 1);
        return { task: candidate, nextNotBeforeMs: null };
      }
      if (earliestBlocked === null || candidate.notBeforeMs < earliestBlocked) {
        earliestBlocked = candidate.notBeforeMs;
      }
    }

    return { task: null, nextNotBeforeMs: earliestBlocked };
  }

  function pumpChat(chatId: number): void {
    if (stopped) return;
    const state = chats.get(chatId);
    if (!state || state.inFlight) return;

    state.queue = state.queue.filter((t) => !t.cancelled);
    if (state.queue.length === 0) return;

    const nowMs = clock.now();
    refillTokens(state, nowMs);

    const blockedUntil = Math.max(state.blockedUntilMs, globalBlockedUntilMs);
    if (nowMs < blockedUntil) {
      schedulePump(chatId, blockedUntil - nowMs);
      return;
    }

    if (state.tokens < 1) {
      const nextTokenAt = state.lastRefillMs + tokenIntervalMs;
      schedulePump(chatId, Math.max(1, nextTokenAt - nowMs));
      return;
    }

    const { task, nextNotBeforeMs } = pickNextReadyTask(state, nowMs);
    if (!task) {
      if (nextNotBeforeMs !== null) {
        schedulePump(chatId, Math.max(1, nextNotBeforeMs - nowMs));
      }
      return;
    }

    // Consume 1 token; if bucket was full, anchor refill window to now
    if (state.tokens === burst) {
      state.lastRefillMs = nowMs;
    }
    state.tokens -= 1;
    state.inFlight = true;

    void (async () => {
      try {
        const result = await task.fn();
        for (const r of task.resolvers) {
          r.resolve(result);
        }
      } catch (error) {
        const retryAfter = getTelegramRetryAfterSeconds(error);
        if (retryAfter !== null) {
          const pauseMs = (retryAfter + 1) * 1000;
          const resumeAt = clock.now() + pauseMs;
          state.blockedUntilMs = Math.max(state.blockedUntilMs, resumeAt);
          globalBlockedUntilMs = Math.max(globalBlockedUntilMs, resumeAt);

          // Re-queue at front unless a newer coalesced edit or finish superseded it
          const superseded =
            task.coalesceKey !== undefined &&
            state.queue.some(
              (q) => !q.cancelled && q.coalesceKey === task.coalesceKey,
            );
          if (!task.cancelled && !superseded) {
            state.queue.unshift(task);
          } else {
            for (const r of task.resolvers) {
              r.resolve(undefined);
            }
          }
        } else {
          for (const r of task.resolvers) {
            r.reject(error);
          }
        }
      } finally {
        state.inFlight = false;
        pumpChat(chatId);
      }
    })();
  }

  function enqueue<T>(
    chatId: number,
    priority: PacerPriorityValue,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (stopped) {
      return Promise.reject(new Error('Telegram pacer stopped'));
    }
    const state = getOrCreateChat(chatId);
    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask = {
        id: nextTaskId++,
        chatId,
        priority,
        notBeforeMs: clock.now(),
        fn: () => fn(),
        resolvers: [
          {
            resolve: (v) => resolve(v as T),
            reject,
          },
        ],
        cancelled: false,
      };
      state.queue.push(task);
      pumpChat(chatId);
    });
  }

  function cancelPendingStageEdit(chatId: number, messageId: number): void {
    const state = chats.get(chatId);
    if (!state) return;
    const key = messageKey(chatId, messageId);
    for (const task of state.queue) {
      if (!task.cancelled && task.coalesceKey === key) {
        task.cancelled = true;
        for (const r of task.resolvers) {
          r.resolve(undefined);
        }
      }
    }
  }

  async function executeIdempotentEdit(
    params: TelegramEditMessageTextParams,
  ): Promise<TelegramMessage | true> {
    try {
      const res = await options.telegram.editMessageText(params);
      lastMessageTouchMs.set(messageKey(params.chat_id, params.message_id), clock.now());
      return res;
    } catch (error) {
      if (isTelegramNotModifiedError(error)) {
        lastMessageTouchMs.set(messageKey(params.chat_id, params.message_id), clock.now());
        return true;
      }
      throw error;
    }
  }

  function scheduleStageEdit(params: TelegramEditMessageTextParams): Promise<void> {
    if (stopped) {
      return Promise.reject(new Error('Telegram pacer stopped'));
    }
    const state = getOrCreateChat(params.chat_id);
    const key = messageKey(params.chat_id, params.message_id);
    const nowMs = clock.now();
    const lastTouch = lastMessageTouchMs.get(key);
    const notBeforeMs =
      lastTouch !== undefined ? Math.max(nowMs, lastTouch + minEditIntervalMs) : nowMs;

    const existing = state.queue.find((t) => !t.cancelled && t.coalesceKey === key);
    if (existing) {
      // Latest-wins coalescing: supersede older stage payload and resolve its waiter
      for (const r of existing.resolvers) {
        r.resolve(undefined);
      }
      existing.resolvers = [];
      existing.fn = () => executeIdempotentEdit(params);
      return new Promise<void>((resolve, reject) => {
        existing.resolvers.push({
          resolve: () => resolve(),
          reject,
        });
        pumpChat(params.chat_id);
      });
    }

    return new Promise<void>((resolve, reject) => {
      const task: QueuedTask = {
        id: nextTaskId++,
        chatId: params.chat_id,
        priority: PacerPriority.STAGE_EDIT,
        coalesceKey: key,
        notBeforeMs,
        fn: () => executeIdempotentEdit(params),
        resolvers: [
          {
            resolve: () => resolve(),
            reject,
          },
        ],
        cancelled: false,
      };
      state.queue.push(task);
      pumpChat(params.chat_id);
    });
  }

  function finishMessageEdit(params: TelegramEditMessageTextParams): Promise<void> {
    cancelPendingStageEdit(params.chat_id, params.message_id);
    return enqueue(params.chat_id, PacerPriority.FINAL_CARD, async () => {
      await executeIdempotentEdit(params);
    });
  }

  function sendMessage(
    params: TelegramSendMessageParams,
    priority: PacerPriorityValue = PacerPriority.INTERACTIVE,
  ): Promise<TelegramMessage> {
    return enqueue(params.chat_id, priority, async () => {
      const normalizedParams: TelegramSendMessageParams = params.reply_parameters
        ? {
            ...params,
            reply_parameters: {
              ...params.reply_parameters,
              allow_sending_without_reply:
                params.reply_parameters.allow_sending_without_reply ?? true,
            },
          }
        : params;
      const sent = await options.telegram.sendMessage(normalizedParams);
      lastMessageTouchMs.set(messageKey(params.chat_id, sent.message_id), clock.now());
      return sent;
    });
  }

  function editMessageText(
    params: TelegramEditMessageTextParams,
    priority: PacerPriorityValue = PacerPriority.INTERACTIVE,
  ): Promise<TelegramMessage | true> {
    if (priority === PacerPriority.STAGE_EDIT) {
      return scheduleStageEdit(params).then(() => true);
    }
    cancelPendingStageEdit(params.chat_id, params.message_id);
    return enqueue(params.chat_id, priority, () => executeIdempotentEdit(params));
  }

  async function answerCallbackQuery(
    params: TelegramAnswerCallbackQueryParams,
  ): Promise<boolean> {
    try {
      return await options.telegram.answerCallbackQuery(params);
    } catch (error) {
      const retryAfter = getTelegramRetryAfterSeconds(error);
      if (retryAfter !== null) {
        const resumeAt = clock.now() + (retryAfter + 1) * 1000;
        globalBlockedUntilMs = Math.max(globalBlockedUntilMs, resumeAt);
      }
      throw error;
    }
  }

  function createClient(
    defaultPriority: PacerPriorityValue = PacerPriority.INTERACTIVE,
  ): TelegramApiClient {
    return {
      deleteWebhook(params) {
        return options.telegram.deleteWebhook(params);
      },
      getUpdates(params: TelegramGetUpdatesParams, signal?: AbortSignal): Promise<TelegramUpdate[]> {
        return options.telegram.getUpdates(params, signal);
      },
      sendMessage(params: TelegramSendMessageParams): Promise<TelegramMessage> {
        return sendMessage(params, defaultPriority);
      },
      editMessageText(params: TelegramEditMessageTextParams): Promise<TelegramMessage | true> {
        return editMessageText(params, defaultPriority);
      },
      answerCallbackQuery(params: TelegramAnswerCallbackQueryParams): Promise<boolean> {
        return answerCallbackQuery(params);
      },
      setMyCommands(commands: readonly CapabilityCommand[]): Promise<boolean> {
        return options.telegram.setMyCommands(commands);
      },
    };
  }

  function createStatusReplyFactory(): TelegramStatusReplyFactory {
    function createHandle(chatId: number, messageId: number): TelegramStatusReplyHandle {
      let lastQueuedText: string | null = null;
      let finished = false;

      return {
        chatId,
        messageId,
        async update(text: string, opts?: TelegramStatusReplyOptions): Promise<void> {
          if (finished) return;
          if (lastQueuedText === text && !opts?.reply_markup) return;
          lastQueuedText = text;
          // Non-blocking enqueue into Tier 4 latest-wins coalescing slot (zero artificial worker sleep)
          void scheduleStageEdit({
            chat_id: chatId,
            message_id: messageId,
            text,
            parse_mode: opts?.parse_mode,
            link_preview_options: opts?.link_preview_options ?? { is_disabled: true },
            reply_markup: opts?.reply_markup,
          }).catch(() => {
            // Intermediate stage edits are best-effort; final card will overwrite.
          });
        },
        async finish(text: string, opts?: TelegramStatusReplyOptions): Promise<void> {
          finished = true;
          lastQueuedText = text;
          await finishMessageEdit({
            chat_id: chatId,
            message_id: messageId,
            text,
            parse_mode: opts?.parse_mode,
            link_preview_options: opts?.link_preview_options ?? { is_disabled: true },
            reply_markup: opts?.reply_markup,
          });
        },
      };
    }

    return {
      async openStatusReply(
        chatId: number,
        replyToMessageId: number | undefined,
        initialText: string,
      ): Promise<TelegramStatusReplyHandle> {
        const sent = await sendMessage(
          {
            chat_id: chatId,
            text: initialText,
            link_preview_options: { is_disabled: true },
            reply_parameters:
              replyToMessageId !== undefined
                ? { message_id: replyToMessageId, allow_sending_without_reply: true }
                : undefined,
          },
          PacerPriority.QUEUED_RECEIPT,
        );
        return createHandle(chatId, sent.message_id);
      },
      attachStatusReply(chatId: number, messageId: number): TelegramStatusReplyHandle {
        return createHandle(chatId, messageId);
      },
    };
  }

  return {
    enqueue,
    scheduleStageEdit,
    finishMessageEdit,
    sendMessage,
    editMessageText,
    answerCallbackQuery,
    createClient,
    createStatusReplyFactory,
    pendingCount(chatId?: number): number {
      if (chatId !== undefined) {
        const state = chats.get(chatId);
        return state ? state.queue.filter((t) => !t.cancelled).length : 0;
      }
      let total = 0;
      for (const state of chats.values()) {
        total += state.queue.filter((t) => !t.cancelled).length;
      }
      return total;
    },
    stop(): void {
      stopped = true;
      const stopError = new Error('Telegram pacer stopped');
      for (const state of chats.values()) {
        clearChatTimer(state);
        const pending = state.queue;
        state.queue = [];
        for (const task of pending) {
          task.cancelled = true;
          const resolvers = task.resolvers;
          task.resolvers = [];
          for (const r of resolvers) {
            r.reject(stopError);
          }
        }
      }
    },
  };
}
