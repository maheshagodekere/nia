import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  COMPLETENESS_REASON_LABELS,
  COMPLETENESS_REASON_VALUES,
  EXTRACTION_COMPLETENESS_VALUES,
  isCompletenessUpgrade,
  type CompletenessReason,
  type ExtractionCompleteness,
} from '../../src/capabilities/bookmark/completeness.js';
import {
  CapabilityRegistryError,
  validateCapabilities,
  type Capability,
} from '../../src/shell/capability.js';
import { FakeLlmClient, type LlmClient } from '../../src/shell/llm.js';

describe('Canonical Extraction Completeness types', () => {
  it('defines the 3 canonical Extraction Completeness states and 9 non-null reasons with labels', () => {
    const states: readonly ExtractionCompleteness[] = EXTRACTION_COMPLETENESS_VALUES;
    expect(states).toEqual(['full', 'partial', 'metadata_only']);

    const reasons: readonly Exclude<CompletenessReason, null>[] = COMPLETENESS_REASON_VALUES;
    expect(reasons).toEqual([
      'paywalled',
      'no_captions',
      'thread_unexpanded',
      'preview_only',
      'login_wall',
      'bot_blocked',
      'unreachable',
      'unsupported_content_type',
      'ssrf_blocked',
    ]);

    for (const reason of reasons) {
      expect(COMPLETENESS_REASON_LABELS[reason].length).toBeGreaterThan(0);
    }
  });

  it('orders Extraction Completeness strictly as full > partial > metadata_only', () => {
    expect(isCompletenessUpgrade('metadata_only', 'partial')).toBe(true);
    expect(isCompletenessUpgrade('metadata_only', 'full')).toBe(true);
    expect(isCompletenessUpgrade('partial', 'full')).toBe(true);

    expect(isCompletenessUpgrade('full', 'full')).toBe(false);
    expect(isCompletenessUpgrade('full', 'partial')).toBe(false);
    expect(isCompletenessUpgrade('partial', 'metadata_only')).toBe(false);
    expect(isCompletenessUpgrade('metadata_only', 'metadata_only')).toBe(false);
  });
});

describe('Static Capability contract validation', () => {
  function makeCapability(overrides: Partial<Capability> = {}): Capability {
    return {
      metadata: {
        id: 'bookmarks',
        name: 'Bookmarks',
        description: 'Capture and recall URLs with summaries and Tags.',
        routePath: '/bookmarks',
      },
      telegram: {
        commands: [
          { command: 'tags', description: 'Browse saved Tags' },
          { command: 'recent', description: 'Show recent Bookmarks' },
        ],
        callbackPrefix: 'bm:',
        match: () => false,
      },
      ...overrides,
    };
  }

  it('accepts a valid list of statically registered Capabilities', () => {
    const caps = [
      makeCapability(),
      makeCapability({
        metadata: {
          id: 'notes',
          name: 'Notes',
          description: 'Quick personal notes.',
          routePath: '/notes',
        },
        telegram: {
          commands: [{ command: 'note', description: 'Create a note' }],
          callbackPrefix: 'nt:',
          match: () => false,
        },
      }),
    ];

    expect(() => validateCapabilities(caps)).not.toThrow();
  });

  it('rejects duplicate Capability IDs', () => {
    const caps = [makeCapability(), makeCapability({ telegram: undefined })];
    expect(() => validateCapabilities(caps)).toThrowError(CapabilityRegistryError);
  });

  it('rejects slash command collisions with Assistant Shell built-ins', () => {
    const cap = makeCapability({
      telegram: {
        commands: [{ command: 'status', description: 'Conflicts with shell /status' }],
      },
    });
    expect(() => validateCapabilities([cap])).toThrowError(CapabilityRegistryError);
  });

  it('rejects duplicate slash commands across Capabilities', () => {
    const caps = [
      makeCapability(),
      makeCapability({
        metadata: { id: 'other', name: 'Other', description: 'Other', routePath: '/other' },
        telegram: {
          commands: [{ command: 'tags', description: 'Duplicate command' }],
          callbackPrefix: 'ot:',
        },
      }),
    ];
    expect(() => validateCapabilities(caps)).toThrowError(CapabilityRegistryError);
  });

  it('rejects duplicate callback prefixes across Capabilities', () => {
    const caps = [
      makeCapability(),
      makeCapability({
        metadata: { id: 'other', name: 'Other', description: 'Other', routePath: '/other' },
        telegram: {
          commands: [{ command: 'other', description: 'Other command' }],
          callbackPrefix: 'bm:',
        },
      }),
    ];
    expect(() => validateCapabilities(caps)).toThrowError(CapabilityRegistryError);
  });
});

describe('Assistant Shell LlmClient contract', () => {
  it('validates structured responses against the caller Zod schema', async () => {
    const outputSchema = z.object({
      title: z.string().min(1),
      summary: z.string().min(1),
      tags: z.array(z.string()).min(1).max(5),
    });

    const client: LlmClient = new FakeLlmClient(() => ({
      title: 'SQLite WAL Architecture',
      summary: 'Explains WAL concurrency and FTS5 indexing.',
      tags: ['sqlite', 'architecture'],
    }));

    const response = await client.generateStructured({
      systemPrompt: 'Summarize the Bookmark.',
      userPrompt: 'Article body...',
      schema: outputSchema,
    });

    expect(response.data).toEqual({
      title: 'SQLite WAL Architecture',
      summary: 'Explains WAL concurrency and FTS5 indexing.',
      tags: ['sqlite', 'architecture'],
    });
  });

  it('rejects structured responses that violate the Zod schema', async () => {
    const outputSchema = z.object({
      title: z.string().min(1),
      tags: z.array(z.string()).min(1),
    });

    const client = new FakeLlmClient(() => ({ title: '', tags: [] }));

    await expect(
      client.generateStructured({
        systemPrompt: 'Summarize.',
        userPrompt: 'Body.',
        schema: outputSchema,
      }),
    ).rejects.toThrow();
  });
});
