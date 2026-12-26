import type { z } from 'zod';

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
    const data = request.schema.parse(raw);
    return {
      data,
      model: this.model,
    };
  }
}
