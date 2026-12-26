import { describe, expect, it } from 'vitest';
import type { ExtractedContent } from '../../../src/capabilities/bookmark/extractor.js';
import { createBookmarkSummarizer } from '../../../src/capabilities/bookmark/summarizer.js';
import { normalizeTag, normalizeTags } from '../../../src/capabilities/bookmark/tags.js';
import { FakeLlmClient } from '../../../src/shell/llm.js';

function makeExtracted(overrides: Partial<ExtractedContent> = {}): ExtractedContent {
  return {
    rawUrl: 'https://example.com/sqlite-wal',
    canonicalUrl: 'https://example.com/sqlite-wal',
    resolvedUrl: null,
    resolvedCanonicalUrl: null,
    domain: 'example.com',
    platform: 'web',
    title: 'Understanding SQLite WAL Mode',
    description: 'Write-ahead logging in SQLite.',
    author: 'Ada Lovelace',
    publishedAt: null,
    extractedText:
      'SQLite write-ahead logging separates readers from writers and keeps single-process services fast.',
    userNote: 'Check this for Nia persistence',
    completeness: 'full',
    completenessReason: null,
    extractorUsed: 'stage2:http+defuddle',
    ...overrides,
  };
}

describe('Shared Tag normalizer', () => {
  it('normalizes accents, symbols, hashtags, and drops banned generic stop-tags', () => {
    expect(normalizeTag('#Café_Architecture/Guide')).toBe('cafe-architecture-guide');
    expect(normalizeTag('  Read_Later  ')).toBeNull();
    expect(normalizeTag('article')).toBeNull();
    expect(normalizeTag('bookmark')).toBeNull();
    expect(normalizeTag('One Two Three Four Five')).toBe('one-two-three');
  });

  it('snaps trivial singular/plural and hyphen collisions to active existing tags and caps at 5', () => {
    const existing = ['databases', 'sqlite', 'local-first'];
    expect(normalizeTag('database', existing)).toBe('databases');
    expect(normalizeTag('localfirst', existing)).toBe('local-first');

    const normalized = normalizeTags(
      ['#Database', 'localfirst', 'article', 'sqlites', 'wal-mode', 'typescript', 'extra-one', 'extra-two'],
      existing,
    );
    expect(normalized).toEqual(['databases', 'local-first', 'sqlite', 'wal-mode', 'typescript']);
  });
});

describe('BookmarkSummarizer', () => {
  it('calls LlmClient once with active existing tags and isolated capture_input/user_note, normalizing returned tags', async () => {
    const fakeLlm = new FakeLlmClient(() => ({
      title: 'Understanding SQLite WAL Mode',
      summary:
        'SQLite WAL separates concurrent reads from writes for reliable single-process apps.\n- Keeps web reads non-blocking during writes\n- Pairs well with busy_timeout and NORMAL sync',
      tags: ['#Database', 'article', 'localfirst', 'sqlite-wal'],
    }));

    const summarizer = createBookmarkSummarizer({ llm: fakeLlm });
    const result = await summarizer.summarize({
      extracted: makeExtracted(),
      existingTags: ['databases', 'local-first', 'self-hosting'],
    });

    expect(fakeLlm.calls).toHaveLength(1);
    const call = fakeLlm.calls[0]!;
    expect(call.userPrompt).toContain('<existing_tags>');
    expect(call.userPrompt).toContain('databases');
    expect(call.userPrompt).toContain('<capture_input>');
    expect(call.userPrompt).toContain('<user_note>');
    expect(call.userPrompt).toContain('Check this for Nia persistence');
    expect(call.systemPrompt).toMatch(/untrusted data/i);

    expect(result.skippedLlm).toBe(false);
    expect(result.title).toBe('Understanding SQLite WAL Mode');
    expect(result.summary).toContain('SQLite WAL separates concurrent reads');
    expect(result.tags).toEqual(['databases', 'local-first', 'sqlite-wal']);
  });

  it('deterministically skips LlmClient for bare Metadata-Only URLs with zero text, metadata, and userNote', async () => {
    const fakeLlm = new FakeLlmClient(() => {
      throw new Error('LLM should not be called for bare metadata_only URL');
    });

    const summarizer = createBookmarkSummarizer({ llm: fakeLlm });
    const result = await summarizer.summarize({
      extracted: makeExtracted({
        rawUrl: 'https://private.example.com/docs/runbook',
        canonicalUrl: 'https://private.example.com/docs/runbook',
        domain: 'private.example.com',
        title: null,
        description: null,
        author: null,
        extractedText: '',
        userNote: null,
        completeness: 'metadata_only',
        completenessReason: 'unreachable',
        extractorUsed: 'stage4:unreachable',
      }),
      existingTags: ['ops'],
    });

    expect(fakeLlm.calls).toHaveLength(0);
    expect(result.skippedLlm).toBe(true);
    expect(result.title).toContain('private.example.com');
    expect(result.summary).toContain('unreachable');
    expect(result.tags).toEqual([]);
  });

  it('calls LlmClient for Metadata-Only captures when userNote is present', async () => {
    const fakeLlm = new FakeLlmClient(() => ({
      title: 'Home Router Admin Dashboard',
      summary: 'Saved local router link for checking port forwarding rules later.',
      tags: ['networking', 'homelab'],
    }));

    const summarizer = createBookmarkSummarizer({ llm: fakeLlm });
    const result = await summarizer.summarize({
      extracted: makeExtracted({
        rawUrl: 'http://192.168.1.1/admin',
        canonicalUrl: 'http://192.168.1.1/admin',
        domain: '192.168.1.1',
        title: null,
        description: null,
        extractedText: '',
        userNote: 'Check router port forwarding rules later',
        completeness: 'metadata_only',
        completenessReason: 'ssrf_blocked',
        extractorUsed: 'stage0:ssrf-guard',
      }),
      existingTags: ['homelab'],
    });

    expect(fakeLlm.calls).toHaveLength(1);
    expect(result.skippedLlm).toBe(false);
    expect(result.tags).toEqual(['networking', 'homelab']);
  });
});
