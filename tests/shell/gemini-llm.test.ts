import { ApiError, ThinkingLevel } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DEFAULT_LLM_MODEL } from '../../src/shell/config.js';
import {
  GeminiLlmClient,
  createLlmClientFromConfig,
  type GeminiGenerateContentFn,
  type GeminiGenerateContentParams,
} from '../../src/shell/gemini-llm.js';
import { LlmError } from '../../src/shell/llm.js';

const sampleSchema = z
  .object({
    title: z.string().trim().min(1),
    summary: z.string().trim().min(1),
    tags: z.array(z.string().trim().min(1)).min(1).max(5),
  })
  .strict();

describe('GeminiLlmClient', () => {
  it('constructs a valid @google/genai request for default gemini-2.5-flash using thinkingBudget=0 (not Gemini-3-only thinkingLevel), Zod v4 responseJsonSchema, no forbidden params, and Search Grounding disabled', async () => {
    const capturedRequests: GeminiGenerateContentParams[] = [];

    const generateContent: GeminiGenerateContentFn = async (params) => {
      capturedRequests.push(params);
      return {
        text: JSON.stringify({
          title: 'Durable SQLite Queues',
          summary: 'Explains single-process SQLite queues with BEGIN IMMEDIATE.',
          tags: ['sqlite', 'queues'],
        }),
        modelVersion: 'gemini-2.5-flash',
        usageMetadata: {
          promptTokenCount: 120,
          candidatesTokenCount: 42,
        },
      };
    };

    const client = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      generateContent,
    });

    const result = await client.generateStructured({
      systemPrompt: 'Summarize carefully.',
      userPrompt: '<capture_input>SQLite WAL article</capture_input>',
      schema: sampleSchema,
    });

    expect(capturedRequests).toHaveLength(1);
    const req = capturedRequests[0]!;

    expect(req.model).toBe(DEFAULT_LLM_MODEL);
    expect(req.model).toBe('gemini-2.5-flash');
    expect(req.contents).toBe('<capture_input>SQLite WAL article</capture_input>');
    expect(req.config?.systemInstruction).toBe('Summarize carefully.');
    expect(req.config?.responseMimeType).toBe('application/json');
    expect(req.config?.responseJsonSchema).toEqual(z.toJSONSchema(sampleSchema));
    expect(req.config?.thinkingConfig).toEqual({
      thinkingBudget: 0,
    });
    expect(req.config?.thinkingConfig).not.toHaveProperty('thinkingLevel');

    // Must leave temperature unset, omit unsupported penalties, and keep Search Grounding disabled
    expect(req.config).not.toHaveProperty('temperature');
    expect(req.config).not.toHaveProperty('frequencyPenalty');
    expect(req.config).not.toHaveProperty('presencePenalty');
    expect(req.config).not.toHaveProperty('tools');
    expect(req.config).not.toHaveProperty('responseSchema');

    expect(result).toEqual({
      data: {
        title: 'Durable SQLite Queues',
        summary: 'Explains single-process SQLite queues with BEGIN IMMEDIATE.',
        tags: ['sqlite', 'queues'],
      },
      model: 'gemini-2.5-flash',
      usage: {
        inputTokens: 120,
        outputTokens: 42,
      },
    });
  });

  it('maps LLM_THINKING_LEVEL to thinkingBudget for Gemini 2.5 models and thinkingLevel for Gemini 3 / gemini-helium models', async () => {
    const capturedRequests: GeminiGenerateContentParams[] = [];
    const mockGenerate: GeminiGenerateContentFn = async (params) => {
      capturedRequests.push(params);
      return {
        text: JSON.stringify({
          title: 'Short Note',
          summary: 'Concise note summary.',
          tags: ['notes'],
        }),
      };
    };

    // Gemini 2.5 Flash-Lite with low -> thinkingBudget: 1024 (no thinkingLevel)
    const client25 = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      model: 'gemini-2.5-flash-lite',
      thinkingLevel: 'low',
      generateContent: mockGenerate,
    });
    const res25 = await client25.generateStructured({
      systemPrompt: 'System',
      userPrompt: 'User',
      schema: sampleSchema,
    });
    expect(capturedRequests[0]?.model).toBe('gemini-2.5-flash-lite');
    expect(capturedRequests[0]?.config?.thinkingConfig).toEqual({
      thinkingBudget: 1024,
    });
    expect(capturedRequests[0]?.config?.thinkingConfig).not.toHaveProperty('thinkingLevel');
    expect(res25.model).toBe('gemini-2.5-flash-lite');

    // Gemini 3 Flash with minimal -> thinkingLevel: MINIMAL (no thinkingBudget)
    const client3 = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      model: 'gemini-3-flash-preview',
      thinkingLevel: 'minimal',
      generateContent: mockGenerate,
    });
    await client3.generateStructured({
      systemPrompt: 'System',
      userPrompt: 'User',
      schema: sampleSchema,
    });
    expect(capturedRequests[1]?.model).toBe('gemini-3-flash-preview');
    expect(capturedRequests[1]?.config?.thinkingConfig).toEqual({
      thinkingLevel: ThinkingLevel.MINIMAL,
    });
    expect(capturedRequests[1]?.config?.thinkingConfig).not.toHaveProperty('thinkingBudget');

    // gemini-helium with high -> thinkingLevel: HIGH (no thinkingBudget)
    const clientHelium = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      model: 'gemini-helium',
      thinkingLevel: 'high',
      generateContent: mockGenerate,
    });
    await clientHelium.generateStructured({
      systemPrompt: 'System',
      userPrompt: 'User',
      schema: sampleSchema,
    });
    expect(capturedRequests[2]?.model).toBe('gemini-helium');
    expect(capturedRequests[2]?.config?.thinkingConfig).toEqual({
      thinkingLevel: ThinkingLevel.HIGH,
    });
    expect(capturedRequests[2]?.config?.thinkingConfig).not.toHaveProperty('thinkingBudget');
  });

  it('classifies 429 RESOURCE_EXHAUSTED as retryable llm_rate_limited and parses retryDelay / Retry-After', async () => {
    const clientWithBodyDelay = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      generateContent: async () => {
        throw new ApiError({
          status: 429,
          message: JSON.stringify({
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              message: 'Quota exceeded',
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: '7s',
                },
              ],
            },
          }),
        });
      },
    });

    await expect(
      clientWithBodyDelay.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: sampleSchema,
      }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      code: 'llm_rate_limited',
      retryable: true,
      retryAfterMs: 7000,
      httpStatus: 429,
    });

    const clientWithHeaderDelay = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      generateContent: async () => {
        const err = Object.assign(new Error('Too Many Requests'), {
          status: 429,
          headers: new Headers({ 'Retry-After': '12' }),
        });
        throw err;
      },
    });

    await expect(
      clientWithHeaderDelay.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: sampleSchema,
      }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      code: 'llm_rate_limited',
      retryable: true,
      retryAfterMs: 12000,
    });
  });

  it('classifies 401 and 403 errors as non-retryable llm_auth_error', async () => {
    for (const status of [401, 403]) {
      const client = new GeminiLlmClient({
        apiKey: 'AIzaSyTestKey123',
        generateContent: async () => {
          throw new ApiError({ status, message: `HTTP ${status} API_KEY_INVALID` });
        },
      });

      await expect(
        client.generateStructured({
          systemPrompt: 'sys',
          userPrompt: 'usr',
          schema: sampleSchema,
        }),
      ).rejects.toMatchObject({
        name: 'LlmError',
        code: 'llm_auth_error',
        retryable: false,
        httpStatus: status,
      });
    }
  });

  it('classifies 5xx and network reset errors as retryable llm_unavailable', async () => {
    const serverErrClient = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      generateContent: async () => {
        throw new ApiError({ status: 503, message: 'Service Unavailable' });
      },
    });

    await expect(
      serverErrClient.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: sampleSchema,
      }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      code: 'llm_unavailable',
      retryable: true,
      httpStatus: 503,
    });

    const netErrClient = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      generateContent: async () => {
        const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        throw err;
      },
    });

    await expect(
      netErrClient.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: sampleSchema,
      }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      code: 'llm_unavailable',
      retryable: true,
    });
  });

  it('classifies malformed JSON and Zod schema mismatches as retryable llm_invalid_output', async () => {
    const badJsonClient = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      generateContent: async () => ({ text: '{ not valid json' }),
    });

    await expect(
      badJsonClient.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: sampleSchema,
      }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      code: 'llm_invalid_output',
      retryable: true,
    });

    const zodMismatchClient = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      generateContent: async () => ({
        text: JSON.stringify({
          title: 'Missing tags',
          summary: 'No tags returned',
          tags: [],
          extraField: 'not allowed',
        }),
      }),
    });

    await expect(
      zodMismatchClient.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: sampleSchema,
      }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      code: 'llm_invalid_output',
      retryable: true,
    });
  });

  it('classifies safety blocks and 400 config errors as non-retryable llm_unavailable', async () => {
    const promptBlockedClient = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      generateContent: async () => ({
        promptFeedback: { blockReason: 'SAFETY' },
      }),
    });

    await expect(
      promptBlockedClient.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: sampleSchema,
      }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      code: 'llm_unavailable',
      retryable: false,
    });

    const finishBlockedClient = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      generateContent: async () => ({
        candidates: [{ finishReason: 'PROHIBITED_CONTENT' }],
      }),
    });

    await expect(
      finishBlockedClient.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: sampleSchema,
      }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      code: 'llm_unavailable',
      retryable: false,
    });

    const badConfigClient = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      generateContent: async () => {
        throw new ApiError({ status: 400, message: 'INVALID_ARGUMENT: bad schema' });
      },
    });

    await expect(
      badConfigClient.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: sampleSchema,
      }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      code: 'llm_unavailable',
      retryable: false,
      httpStatus: 400,
    });
  });

  it('enforces timeoutMs with an injectable timer and aborts the SDK signal with retryable llm_unavailable', async () => {
    let observedAbortSignal: AbortSignal | undefined;
    let scheduledCallback: (() => void) | undefined;
    let scheduledMs: number | undefined;

    const client = new GeminiLlmClient({
      apiKey: 'AIzaSyTestKey123',
      scheduleTimeout: (cb, ms) => {
        scheduledCallback = cb;
        scheduledMs = ms;
        return () => {
          scheduledCallback = undefined;
        };
      },
      generateContent: (params) => {
        observedAbortSignal = params.config?.abortSignal;
        // Simulate a hanging request until our fake timeout triggers immediately
        const promise = new Promise<never>((_, reject) => {
          params.config?.abortSignal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
        scheduledCallback?.();
        return promise;
      },
    });

    await expect(
      client.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: sampleSchema,
        timeoutMs: 30_000,
      }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      code: 'llm_unavailable',
      retryable: true,
    });

    expect(scheduledMs).toBe(30_000);
    expect(observedAbortSignal?.aborted).toBe(true);
  });

  it('rejects empty GEMINI_API_KEY and wires createLlmClientFromConfig', () => {
    expect(() => new GeminiLlmClient({ apiKey: '   ' })).toThrowError(LlmError);

    const client = createLlmClientFromConfig({
      llmProvider: 'gemini',
      llmModel: DEFAULT_LLM_MODEL,
      llmThinkingLevel: 'minimal',
      geminiApiKey: 'AIzaSyTestKey123',
    });
    expect(client).toBeInstanceOf(GeminiLlmClient);
  });

  it('pins every LLM_THINKING_LEVEL against DEFAULT_LLM_MODEL to the model-family-valid thinkingConfig contract', async () => {
    const isGemini25 = /(?:^|\/)gemini-2\.5(?:-|$)/i.test(DEFAULT_LLM_MODEL);
    const levels = ['minimal', 'low', 'medium', 'high'] as const;

    for (const level of levels) {
      let observed: GeminiGenerateContentParams | undefined;
      const client = new GeminiLlmClient({
        apiKey: 'AIzaSyTestKey123',
        model: DEFAULT_LLM_MODEL,
        thinkingLevel: level,
        generateContent: async (params) => {
          observed = params;
          return {
            text: JSON.stringify({
              title: 'Contract Check',
              summary: 'Verifies thinkingConfig against DEFAULT_LLM_MODEL.',
              tags: ['gemini'],
            }),
          };
        },
      });

      await client.generateStructured({
        systemPrompt: 'System',
        userPrompt: 'User',
        schema: sampleSchema,
      });

      expect(observed?.model).toBe(DEFAULT_LLM_MODEL);
      const thinkingConfig = observed?.config?.thinkingConfig;
      expect(thinkingConfig).toBeDefined();

      if (isGemini25) {
        expect(typeof thinkingConfig?.thinkingBudget).toBe('number');
        expect(thinkingConfig).not.toHaveProperty('thinkingLevel');
      } else {
        expect(thinkingConfig?.thinkingLevel).toBeDefined();
        expect(thinkingConfig).not.toHaveProperty('thinkingBudget');
      }
    }
  });
});
