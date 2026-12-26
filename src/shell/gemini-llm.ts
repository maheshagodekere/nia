import {
  GoogleGenAI,
  ThinkingLevel,
  type GenerateContentParameters,
  type ThinkingConfig,
} from '@google/genai';
import { z } from 'zod';
import { DEFAULT_LLM_MODEL, type AssistantShellConfig } from './config.js';
import {
  classifyLlmError,
  LlmError,
  type LlmClient,
  type LlmStructuredRequest,
  type LlmStructuredResponse,
} from './llm.js';

export type LlmThinkingLevelName = 'minimal' | 'low' | 'medium' | 'high';

export type GeminiGenerateContentParams = GenerateContentParameters;

export interface GeminiGenerateContentResponseLike {
  readonly text?: string;
  readonly modelVersion?: string;
  readonly promptFeedback?: {
    readonly blockReason?: string;
    readonly blockReasonMessage?: string;
  };
  readonly candidates?: ReadonlyArray<{
    readonly finishReason?: string;
  }>;
  readonly usageMetadata?: {
    readonly promptTokenCount?: number;
    readonly candidatesTokenCount?: number;
  };
}

export type GeminiGenerateContentFn = (
  params: GeminiGenerateContentParams,
) => Promise<GeminiGenerateContentResponseLike>;

export type TimeoutScheduler = (callback: () => void, ms: number) => () => void;

export interface GeminiLlmClientOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly thinkingLevel?: LlmThinkingLevelName;
  readonly defaultTimeoutMs?: number;
  /** Injectable transport port for deterministic unit testing without live Gemini calls. */
  readonly generateContent?: GeminiGenerateContentFn;
  /** Injectable timeout scheduler for deterministic timeout tests without real sleeps. */
  readonly scheduleTimeout?: TimeoutScheduler;
}

const DEFAULT_TIMEOUT_MS = 30_000;

const THINKING_LEVEL_MAP: Record<LlmThinkingLevelName, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

/**
 * Gemini 2.5 models (`gemini-2.5-*`) accept `thinkingBudget` (tokens; 0 = off/minimal)
 * and reject Gemini-3-only `thinkingLevel` with HTTP 400 INVALID_ARGUMENT.
 */
const GEMINI_25_THINKING_BUDGET_MAP: Record<LlmThinkingLevelName, number> = {
  minimal: 0,
  low: 1024,
  medium: 4096,
  high: 8192,
};

export function isGemini25Model(model: string): boolean {
  const normalized = model.trim().replace(/^models\//i, '');
  return /^gemini-2\.5(?:-|$)/i.test(normalized);
}

export function buildThinkingConfigForModel(
  model: string,
  level: LlmThinkingLevelName,
): ThinkingConfig {
  if (isGemini25Model(model)) {
    return {
      thinkingBudget: GEMINI_25_THINKING_BUDGET_MAP[level],
    };
  }
  return {
    thinkingLevel: THINKING_LEVEL_MAP[level],
  };
}

const SAFETY_FINISH_REASONS = new Set([
  'SAFETY',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'RECITATION',
]);

const defaultScheduleTimeout: TimeoutScheduler = (callback, ms) => {
  const handle = setTimeout(callback, ms);
  return () => clearTimeout(handle);
};

function parseRetryAfterHeaderValue(value: string, nowMs: number): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - nowMs);
  }
  return undefined;
}

function extractRetryAfterMs(error: unknown, nowMs = Date.now()): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as Record<string, unknown>;

  if (typeof record.retryAfterMs === 'number' && Number.isFinite(record.retryAfterMs)) {
    return Math.max(0, record.retryAfterMs);
  }

  const headers = record.headers;
  if (headers instanceof Headers) {
    const raw = headers.get('retry-after');
    if (raw) return parseRetryAfterHeaderValue(raw, nowMs);
  } else if (headers && typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === 'retry-after' && typeof value === 'string') {
        const parsed = parseRetryAfterHeaderValue(value, nowMs);
        if (parsed !== undefined) return parsed;
      }
    }
  }

  const message = typeof record.message === 'string' ? record.message : '';
  const retryDelayMatch = message.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (retryDelayMatch?.[1]) {
    const seconds = Number(retryDelayMatch[1]);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000);
    }
  }

  const retryInMatch = message.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
  if (retryInMatch?.[1]) {
    const seconds = Number(retryInMatch[1]);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000);
    }
  }

  return undefined;
}

function extractHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as Record<string, unknown>;
  if (typeof record.status === 'number' && Number.isFinite(record.status)) {
    return record.status;
  }
  if (typeof record.statusCode === 'number' && Number.isFinite(record.statusCode)) {
    return record.statusCode;
  }
  return undefined;
}

function classifyGeminiTransportError(
  error: unknown,
  context: { readonly timedOut: boolean; readonly timeoutMs: number; readonly callerAborted: boolean },
): LlmError {
  if (error instanceof LlmError) {
    return error;
  }

  if (context.timedOut) {
    return new LlmError({
      code: 'llm_unavailable',
      message: `Gemini request timed out after ${context.timeoutMs}ms`,
      retryable: true,
      cause: error,
    });
  }

  if (context.callerAborted) {
    return new LlmError({
      code: 'llm_unavailable',
      message: 'Gemini request was aborted',
      retryable: false,
      cause: error,
    });
  }

  const message = error instanceof Error ? error.message : String(error);
  const status = extractHttpStatus(error);

  if (status === 429 || /RESOURCE_EXHAUSTED/i.test(message)) {
    return new LlmError({
      code: 'llm_rate_limited',
      message: `Gemini rate limited (429): ${message}`,
      retryable: true,
      retryAfterMs: extractRetryAfterMs(error),
      httpStatus: status ?? 429,
      cause: error,
    });
  }

  if (
    status === 401 ||
    status === 403 ||
    /API_KEY_INVALID|UNAUTHENTICATED|PERMISSION_DENIED/i.test(message)
  ) {
    return new LlmError({
      code: 'llm_auth_error',
      message: `Gemini authentication error: ${message}`,
      retryable: false,
      httpStatus: status,
      cause: error,
    });
  }

  if (status !== undefined && status >= 500 && status <= 599) {
    return new LlmError({
      code: 'llm_unavailable',
      message: `Gemini server error (${status}): ${message}`,
      retryable: true,
      httpStatus: status,
      cause: error,
    });
  }

  if (status !== undefined && status >= 400 && status < 500) {
    if (/api key/i.test(message)) {
      return new LlmError({
        code: 'llm_auth_error',
        message: `Gemini API key error (${status}): ${message}`,
        retryable: false,
        httpStatus: status,
        cause: error,
      });
    }
    return new LlmError({
      code: 'llm_unavailable',
      message: `Gemini request rejected (${status}): ${message}`,
      retryable: false,
      httpStatus: status,
      cause: error,
    });
  }

  // Network / socket / fetch failures are retryable
  return new LlmError({
    code: 'llm_unavailable',
    message: `Gemini network error: ${message}`,
    retryable: true,
    cause: error,
  });
}

export class GeminiLlmClient implements LlmClient {
  private readonly model: string;
  private readonly thinkingConfig: ThinkingConfig;
  private readonly defaultTimeoutMs: number;
  private readonly generateContentFn: GeminiGenerateContentFn;
  private readonly scheduleTimeout: TimeoutScheduler;

  constructor(options: GeminiLlmClientOptions) {
    const apiKey = options.apiKey.trim();
    if (!apiKey) {
      throw new LlmError({
        code: 'llm_auth_error',
        message: 'GEMINI_API_KEY is required for GeminiLlmClient',
        retryable: false,
      });
    }

    this.model = options.model?.trim() || DEFAULT_LLM_MODEL;
    this.thinkingConfig = buildThinkingConfigForModel(
      this.model,
      options.thinkingLevel ?? 'minimal',
    );
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.scheduleTimeout = options.scheduleTimeout ?? defaultScheduleTimeout;

    if (options.generateContent) {
      this.generateContentFn = options.generateContent;
    } else {
      const sdk = new GoogleGenAI({ apiKey });
      this.generateContentFn = (params) => sdk.models.generateContent(params);
    }
  }

  async generateStructured<T>(
    request: LlmStructuredRequest<T>,
  ): Promise<LlmStructuredResponse<T>> {
    const responseJsonSchema = z.toJSONSchema(request.schema);
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;

    const controller = new AbortController();
    let timedOut = false;

    const onCallerAbort = () => {
      controller.abort(request.signal?.reason);
    };

    if (request.signal) {
      if (request.signal.aborted) {
        throw new LlmError({
          code: 'llm_unavailable',
          message: 'Gemini request was aborted before dispatch',
          retryable: false,
        });
      }
      request.signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    let cancelTimeout: (() => void) | undefined;
    let rejectOnTimeout: ((err: Error) => void) | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      rejectOnTimeout = reject;
    });

    if (timeoutMs > 0) {
      cancelTimeout = this.scheduleTimeout(() => {
        timedOut = true;
        const timeoutErr = new LlmError({
          code: 'llm_unavailable',
          message: `Gemini request timed out after ${timeoutMs}ms`,
          retryable: true,
        });
        controller.abort(timeoutErr);
        rejectOnTimeout?.(timeoutErr);
      }, timeoutMs);
    }

    const params: GeminiGenerateContentParams = {
      model: this.model,
      contents: request.userPrompt,
      config: {
        systemInstruction: request.systemPrompt,
        responseMimeType: 'application/json',
        responseJsonSchema,
        thinkingConfig: this.thinkingConfig,
        abortSignal: controller.signal,
      },
    };

    let response: GeminiGenerateContentResponseLike;
    try {
      response = await Promise.race([this.generateContentFn(params), timeoutPromise]);
    } catch (error) {
      throw classifyGeminiTransportError(error, {
        timedOut,
        timeoutMs,
        callerAborted: Boolean(request.signal?.aborted),
      });
    } finally {
      cancelTimeout?.();
      request.signal?.removeEventListener('abort', onCallerAbort);
    }

    const blockReason = response.promptFeedback?.blockReason;
    if (blockReason && blockReason !== 'BLOCKED_REASON_UNSPECIFIED') {
      throw new LlmError({
        code: 'llm_unavailable',
        message: `Gemini blocked prompt due to safety/policy filter (${blockReason})`,
        retryable: false,
      });
    }

    const finishReason = response.candidates?.[0]?.finishReason;
    if (finishReason && SAFETY_FINISH_REASONS.has(finishReason)) {
      throw new LlmError({
        code: 'llm_unavailable',
        message: `Gemini stopped generation due to safety/policy filter (${finishReason})`,
        retryable: false,
      });
    }

    const rawText = response.text?.trim();
    if (!rawText) {
      throw new LlmError({
        code: 'llm_invalid_output',
        message: 'Gemini returned an empty response body',
        retryable: true,
      });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (error) {
      throw classifyLlmError(error);
    }

    const validation = request.schema.safeParse(parsedJson);
    if (!validation.success) {
      throw classifyLlmError(validation.error);
    }

    return {
      data: validation.data,
      model: response.modelVersion ?? this.model,
      usage:
        response.usageMetadata !== undefined
          ? {
              inputTokens: response.usageMetadata.promptTokenCount,
              outputTokens: response.usageMetadata.candidatesTokenCount,
            }
          : undefined,
    };
  }
}

export function createLlmClientFromConfig(
  config: Pick<
    AssistantShellConfig,
    'llmProvider' | 'llmModel' | 'llmThinkingLevel' | 'geminiApiKey'
  >,
): LlmClient {
  if (config.llmProvider !== 'gemini') {
    throw new LlmError({
      code: 'llm_auth_error',
      message: `Unsupported LLM_PROVIDER: ${String(config.llmProvider)}`,
      retryable: false,
    });
  }

  return new GeminiLlmClient({
    apiKey: config.geminiApiKey,
    model: config.llmModel,
    thinkingLevel: config.llmThinkingLevel,
  });
}
