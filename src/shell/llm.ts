import { z } from 'zod';

export type LlmErrorCode =
  | 'llm_rate_limited'
  | 'llm_auth_error'
  | 'llm_unavailable'
  | 'llm_invalid_output';

export interface LlmErrorOptions {
  readonly code: LlmErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly httpStatus?: number;
  readonly cause?: unknown;
}

export class LlmError extends Error {
  readonly code: LlmErrorCode;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly httpStatus?: number;

  constructor(options: LlmErrorOptions) {
    super(options.message, { cause: options.cause });
    this.name = 'LlmError';
    this.code = options.code;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
    this.httpStatus = options.httpStatus;
  }
}

export function classifyLlmError(error: unknown): LlmError {
  if (error instanceof LlmError) {
    return error;
  }
  if (error instanceof z.ZodError) {
    return new LlmError({
      code: 'llm_invalid_output',
      message: `LLM output failed schema validation: ${error.issues.map((i) => i.message).join('; ')}`,
      retryable: true,
      cause: error,
    });
  }
  if (error instanceof SyntaxError) {
    return new LlmError({
      code: 'llm_invalid_output',
      message: `LLM output was not valid JSON: ${error.message}`,
      retryable: true,
      cause: error,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new LlmError({
    code: 'llm_unavailable',
    message,
    retryable: true,
    cause: error,
  });
}

export interface LlmStructuredRequest<T> {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly schema: z.ZodType<T>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface LlmUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface LlmStructuredResponse<T> {
  readonly data: T;
  readonly model?: string;
  readonly usage?: LlmUsage;
}

/**
 * Single-method provider-agnostic LLM seam owned by the Assistant Shell (ADR-0003, ADR-0006).
 */
export interface LlmClient {
  generateStructured<T>(request: LlmStructuredRequest<T>): Promise<LlmStructuredResponse<T>>;
}

export type FakeLlmHandler = (
  request: LlmStructuredRequest<unknown>,
) => unknown | Promise<unknown>;

export class FakeLlmClient implements LlmClient {
  readonly calls: Array<{ systemPrompt: string; userPrompt: string }> = [];
  private readonly handler: FakeLlmHandler;
  private readonly model: string;

  constructor(handler: FakeLlmHandler, model = 'fake-llm') {
    this.handler = handler;
    this.model = model;
  }

  async generateStructured<T>(
    request: LlmStructuredRequest<T>,
  ): Promise<LlmStructuredResponse<T>> {
    this.calls.push({
      systemPrompt: request.systemPrompt,
      userPrompt: request.userPrompt,
    });
    const raw = await this.handler(request);
    try {
      const parsed = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
      const data = request.schema.parse(parsed);
      return {
        data,
        model: this.model,
      };
    } catch (error) {
      throw classifyLlmError(error);
    }
  }
}
