import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createUrlExtractor,
  DEFAULT_EXTRACTION_CEILING_MS,
  MAX_EXTRACTED_TEXT_CHARS,
  type ExtractionHttpResponse,
} from '../../../src/capabilities/bookmark/extractor.js';
import { runLiveExtractionSmoke } from '../../../scripts/smoke-extract.js';
import {
  createShellTestHarness,
  type ShellTestHarness,
} from '../../helpers/shell-harness.js';

describe('Stage 1 Platform Adapters & Waterfall (via Composition-Root Harness)', () => {
  const harnesses: ShellTestHarness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      await harnesses.pop()?.cleanup();
    }
  });

  function createHarness(
    options: Parameters<typeof createShellTestHarness>[0] = {},
  ): ShellTestHarness {
    const h = createShellTestHarness(options);
    harnesses.push(h);
    return h;
  }

  describe('x.com adapter (FxEmbed -> X oEmbed -> Stage 4 floor; no Syndication CDN, no Playwright)', () => {
    it('extracts Note Tweet + quoted post via FxEmbed as full, and marks replies as partial (thread_unexpanded)', async () => {
      const requestedUrls: string[] = [];
      let browserCalls = 0;

      const harness = createHarness({
        httpFetch: async (url) => {
          requestedUrls.push(url);
          if (url === 'https://api.fxtwitter.com/karpathy/status/1886192184808149383') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                code: 200,
                tweet: {
                  id: '1886192184808149383',
                  text: "There's a new kind of coding I call \"vibe coding\", where you fully give in to the vibes, embrace exponentials, and forget that the code even exists.",
                  author: { name: 'Andrej Karpathy', screen_name: 'karpathy' },
                  created_at: 'Sun Feb 02 22:00:00 +0000 2025',
                  quote: {
                    author: { name: 'Tobi Lutke', screen_name: 'tobi' },
                    text: 'Context engineering is the delicate art of filling the context window.',
                  },
                },
              }),
            };
          }
          if (url === 'https://api.fxtwitter.com/karpathy/status/1937902205765607626') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                code: 200,
                tweet: {
                  id: '1937902205765607626',
                  text: '+1 for "context engineering" over "prompt engineering".',
                  author: { name: 'Andrej Karpathy', screen_name: 'karpathy' },
                  replying_to: 'tobi',
                  replying_to_status: '1937000000000000000',
                },
              }),
            };
          }
          return { status: 404, headers: { 'content-type': 'text/html' }, body: '' };
        },
        fetchWithBrowser: async (url) => {
          browserCalls += 1;
          return { ok: true, status: 200, finalUrl: url, html: '' };
        },
        llmHandler: (req) => {
          if (req.userPrompt.includes('1886192184808149383')) {
            expect(req.userPrompt).toContain('vibe coding');
            expect(req.userPrompt).toContain('Tobi Lutke');
            return {
              title: 'Andrej Karpathy on Vibe Coding',
              summary: 'Karpathy introduces vibe coding along with quoted context engineering commentary.',
              tags: ['ai-coding', 'llms'],
            };
          }
          return {
            title: 'Karpathy on Context Engineering',
            summary: 'Reply endorsing context engineering over prompt engineering.',
            tags: ['context-engineering'],
          };
        },
      });

      harness.telegram.enqueueMessage({
        updateId: 101,
        text: 'https://twitter.com/Karpathy/status/1886192184808149383?s=20&t=abc',
      });
      harness.telegram.enqueueMessage({
        updateId: 102,
        text: 'https://x.com/karpathy/status/1937902205765607626',
      });

      await harness.pollOnce();
      await harness.drainCaptures();

      const res = await harness.request('/api/bookmarks');
      const body = (await res.json()) as {
        items: Array<{
          canonicalUrl: string;
          platform: string;
          completeness: string;
          completenessReason: string | null;
          extractorUsed: string;
        }>;
      };

      const vibe = body.items.find((b) => b.canonicalUrl.includes('1886192184808149383'))!;
      expect(vibe).toMatchObject({
        canonicalUrl: 'https://x.com/karpathy/status/1886192184808149383',
        platform: 'x',
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'stage1:x:fxembed',
      });

      const reply = body.items.find((b) => b.canonicalUrl.includes('1937902205765607626'))!;
      expect(reply).toMatchObject({
        platform: 'x',
        completeness: 'partial',
        completenessReason: 'thread_unexpanded',
        extractorUsed: 'stage1:x:fxembed',
      });

      expect(requestedUrls.some((u) => u.includes('syndication.twimg.com'))).toBe(false);
      expect(browserCalls).toBe(0);
    });

    it('falls back from FxEmbed to X oEmbed and then to Stage 4 floor without ever launching Playwright', async () => {
      const requestedUrls: string[] = [];
      let browserCalls = 0;

      const harness = createHarness({
        httpFetch: async (url) => {
          requestedUrls.push(url);
          if (url.includes('api.fxtwitter.com')) {
            return { status: 503, headers: { 'content-type': 'application/json' }, body: '{}' };
          }
          if (url.startsWith('https://publish.twitter.com/oembed?') && url.includes('1111111111')) {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                author_name: 'Ada Lovelace',
                html: '<blockquote class="twitter-tweet"><p lang="en">Analytical engines can weave algebraic patterns.</p>&mdash; Ada Lovelace</blockquote>',
              }),
            };
          }
          return { status: 500, headers: { 'content-type': 'text/plain' }, body: 'error' };
        },
        fetchWithBrowser: async (url) => {
          browserCalls += 1;
          return { ok: true, status: 200, finalUrl: url, html: '' };
        },
        llmHandler: (req) => ({
          title: req.userPrompt.includes('1111111111') ? 'Ada oEmbed Post' : 'Unavailable X Post',
          summary: 'Saved tweet summary.',
          tags: ['notes'],
        }),
      });

      harness.telegram.enqueueMessage({
        updateId: 201,
        text: 'https://x.com/ada/status/1111111111',
      });
      harness.telegram.enqueueMessage({
        updateId: 202,
        text: 'Important tweet to revisit https://x.com/ada/status/2222222222',
      });

      await harness.pollOnce();
      await harness.drainCaptures();

      const res = await harness.request('/api/bookmarks');
      const body = (await res.json()) as {
        items: Array<{
          canonicalUrl: string;
          completeness: string;
          completenessReason: string | null;
          extractorUsed: string;
          userNote: string | null;
        }>;
      };

      const oembedSaved = body.items.find((b) => b.canonicalUrl.includes('1111111111'))!;
      expect(oembedSaved).toMatchObject({
        completeness: 'partial',
        completenessReason: 'preview_only',
        extractorUsed: 'stage1:x:oembed',
      });

      const floorSaved = body.items.find((b) => b.canonicalUrl.includes('2222222222'))!;
      expect(floorSaved).toMatchObject({
        completeness: 'metadata_only',
        completenessReason: 'unreachable',
        userNote: 'Important tweet to revisit',
      });

      expect(requestedUrls.some((u) => u.includes('syndication.twimg.com'))).toBe(false);
      expect(browserCalls).toBe(0);
    });
  });

  describe('YouTube adapter (yt-dlp + manual-over-auto VTT dedup -> oEmbed -> Stage 4 floor)', () => {
    it('passes required yt-dlp flags without cookies, prefers manual en captions over auto en-orig, and deduplicates VTT before 100k cap', async () => {
      let capturedCmd = '';
      let capturedArgs: readonly string[] = [];
      let llmPromptSeen = '';

      const harness = createHarness({
        runSubprocess: async (cmd, args, opts) => {
          capturedCmd = cmd;
          capturedArgs = args;
          const outDir = opts?.cwd ?? path.dirname(args[args.indexOf('-o') + 1]!);

          // Write BOTH auto (en-orig) and manual (en) VTT files to verify manual wins over alphabetical en-orig
          await fs.writeFile(
            path.join(outDir, 'zjkBMFhNj_g.en-orig.vtt'),
            'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nAUTO_CAPTION_SHOULD_NOT_WIN\n',
          );
          await fs.writeFile(
            path.join(outDir, 'zjkBMFhNj_g.en.vtt'),
            [
              'WEBVTT',
              'Kind: captions',
              'Language: en',
              '',
              '00:00:01.000 --> 00:00:03.000',
              'Large language models are two files:',
              'parameters and a small run binary.',
              '',
              '00:00:03.000 --> 00:00:05.000',
              'parameters and a small run binary.',
              'This manual transcript explains pretraining, fine-tuning, and tool use in detail.',
            ].join('\n'),
          );

          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: 'zjkBMFhNj_g',
              title: 'Intro to Large Language Models',
              channel: 'Andrej Karpathy',
              duration_string: '59:47',
              description: 'A 1 hour general-audience introduction to LLMs.',
              chapters: [{ title: 'Introduction', start_time: 0 }],
              subtitles: { en: [{ ext: 'vtt' }] },
              automatic_captions: { 'en-orig': [{ ext: 'vtt' }] },
            }),
            stderr: '',
          };
        },
        llmHandler: (req) => {
          llmPromptSeen = req.userPrompt;
          return {
            title: 'Intro to Large Language Models',
            summary: 'Karpathy explains LLM weights, pretraining, and fine-tuning.',
            tags: ['llms', 'machine-learning'],
          };
        },
      });

      harness.telegram.enqueueMessage({
        updateId: 301,
        text: 'https://youtu.be/zjkBMFhNj_g?si=track&t=42',
      });

      await harness.pollOnce();
      await harness.drainCaptures();

      expect(capturedCmd).toBe('yt-dlp');
      expect(capturedArgs).toEqual(
        expect.arrayContaining([
          '--skip-download',
          '--no-simulate',
          '--dump-single-json',
          '--write-subs',
          '--write-auto-subs',
        ]),
      );
      expect(capturedArgs.some((a) => a.includes('cookies'))).toBe(false);
      expect(llmPromptSeen).toContain('Large language models are two files:');
      expect(llmPromptSeen).toContain('manual transcript explains pretraining');
      expect(llmPromptSeen).not.toContain('AUTO_CAPTION_SHOULD_NOT_WIN');

      const res = await harness.request('/api/bookmarks');
      const body = (await res.json()) as {
        items: Array<{
          canonicalUrl: string;
          completeness: string;
          completenessReason: string | null;
          extractorUsed: string;
          author: string | null;
        }>;
      };
      expect(body.items[0]).toMatchObject({
        canonicalUrl: 'https://www.youtube.com/watch?v=zjkBMFhNj_g',
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'stage1:youtube:yt-dlp',
        author: 'Andrej Karpathy',
      });
    });

    it('returns partial (no_captions) when yt-dlp has metadata without subtitles, and falls back to oEmbed / Stage 4 when yt-dlp fails', async () => {
      const harness = createHarness({
        runSubprocess: async (_cmd, args) => {
          const url = args.at(-1) ?? '';
          if (url.includes('NoSubsVideo1')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                id: 'NoSubsVideo1',
                title: 'Silent Demo Video',
                channel: 'Demo Lab',
                description: 'Visual walkthrough of robotics assembly with chapters.',
                subtitles: {},
                automatic_captions: {},
              }),
              stderr: '',
            };
          }
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'ERROR: Sign in to confirm you are not a bot',
          };
        },
        httpFetch: async (url) => {
          if (url.startsWith('https://www.youtube.com/oembed?') && url.includes('BotBlocked1')) {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                title: 'Bot Blocked Talk',
                author_name: 'Conference Channel',
              }),
            };
          }
          return { status: 404, headers: { 'content-type': 'text/plain' }, body: '' };
        },
        llmHandler: (req) => ({
          title: req.userPrompt.includes('NoSubsVideo1')
            ? 'Silent Demo Video'
            : req.userPrompt.includes('BotBlocked1')
              ? 'Bot Blocked Talk'
              : 'Unreachable Video',
          summary: 'Summary of YouTube item.',
          tags: ['robotics'],
        }),
      });

      harness.telegram.enqueueMessage({
        updateId: 302,
        text: 'https://www.youtube.com/watch?v=NoSubsVideo1',
      });
      harness.telegram.enqueueMessage({
        updateId: 303,
        text: 'https://www.youtube.com/watch?v=BotBlocked1',
      });
      harness.telegram.enqueueMessage({
        updateId: 304,
        text: 'Watch later https://www.youtube.com/watch?v=TotalFail01',
      });

      await harness.pollOnce();
      await harness.drainCaptures();

      const res = await harness.request('/api/bookmarks');
      const body = (await res.json()) as {
        items: Array<{
          canonicalUrl: string;
          completeness: string;
          completenessReason: string | null;
          extractorUsed: string;
          userNote: string | null;
        }>;
      };

      expect(body.items.find((b) => b.canonicalUrl.includes('NoSubsVideo1'))).toMatchObject({
        completeness: 'partial',
        completenessReason: 'no_captions',
        extractorUsed: 'stage1:youtube:yt-dlp',
      });
      expect(body.items.find((b) => b.canonicalUrl.includes('BotBlocked1'))).toMatchObject({
        completeness: 'metadata_only',
        completenessReason: 'bot_blocked',
        extractorUsed: 'stage1:youtube:oembed',
      });
      expect(body.items.find((b) => b.canonicalUrl.includes('TotalFail01'))).toMatchObject({
        completeness: 'metadata_only',
        completenessReason: 'unreachable',
        userNote: 'Watch later',
      });
    });
  });

  describe('Medium adapter (medium.com & *.medium.com: HTTP -> Playwright on CF -> 4-signal paywall -> RSS -> Floor)', () => {
    it('fetches raw_url (preserving Friend Link ?sk=), escalates to single Playwright attempt on Cloudflare 403, and classifies free vs 4-signal paywalled posts', async () => {
      const httpFetched: string[] = [];
      const browserFetched: string[] = [];

      const freeArticleHtml = `<!doctype html>
<html>
  <head>
    <title>AI Agent Architecture Patterns</title>
    <meta property="og:title" content="AI Agent Architecture Patterns" />
    <meta name="author" content="Dev Behind You" />
    <meta name="twitter:data1" content="4 min read" />
    <script type="application/ld+json">{"@type":"NewsArticle","isAccessibleForFree":true}</script>
  </head>
  <body>
    <article>
      <h1>AI Agent Architecture Patterns</h1>
      <p>${'Designing reliable agentic workflows requires clear state boundaries, deterministic tool contracts, and durable checkpoints across every execution step. '.repeat(25)}</p>
    </article>
  </body>
</html>`;

      const paywalledHtml = `<!doctype html>
<html>
  <head>
    <title>What Actually Goes Inside an AI Agent</title>
    <meta property="og:title" content="What Actually Goes Inside an AI Agent" />
    <meta name="author" content="Aka Te Khanh" />
    <meta name="twitter:data1" content="9 min read" />
    <script type="application/ld+json">{"@type":"NewsArticle","isAccessibleForFree":false}</script>
  </head>
  <body>
    <article class="meteredContent">
      <h1>What Actually Goes Inside an AI Agent</h1>
      <p>Member-only story. Modern AI agents combine planning loops, tool execution, and memory layers. Read the rest of this story with a free account.</p>
      <p>This short preview paragraph introduces the motivation behind modular agent harnesses before hitting the member paywall cutoff.</p>
    </article>
  </body>
</html>`;

      const harness = createHarness({
        httpFetch: async (url) => {
          httpFetched.push(url);
          return {
            status: 403,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cf-mitigated': 'challenge',
            },
            body: '<html><head><title>Just a moment...</title></head><body>_cf_chl_opt</body></html>',
          };
        },
        fetchWithBrowser: async (url) => {
          browserFetched.push(url);
          if (url.includes('ai-agent-architecture-patterns')) {
            return { ok: true, status: 200, finalUrl: url, html: freeArticleHtml };
          }
          return { ok: true, status: 200, finalUrl: url, html: paywalledHtml };
        },
        llmHandler: (req) => ({
          title: req.userPrompt.includes('ce4bcf170b3f')
            ? 'AI Agent Architecture Patterns'
            : 'What Actually Goes Inside an AI Agent',
          summary: 'Summary of Medium post.',
          tags: ['ai-agents'],
        }),
      });

      // Friend Link with ?sk=... must be fetched using raw_url while canonicalUrl strips ?sk=
      harness.telegram.enqueueMessage({
        updateId: 401,
        text: 'https://medium.com/@devbehindyou/ai-agent-architecture-patterns-ce4bcf170b3f?sk=friendSecret123',
      });
      harness.telegram.enqueueMessage({
        updateId: 402,
        text: 'https://akatekhanh.medium.com/what-actually-goes-inside-an-ai-agent-1a07cd08c898',
      });

      await harness.pollOnce();
      await harness.drainCaptures();

      expect(httpFetched[0]).toContain('?sk=friendSecret123');
      expect(browserFetched[0]).toContain('?sk=friendSecret123');
      expect(browserFetched).toHaveLength(2);

      const res = await harness.request('/api/bookmarks');
      const body = (await res.json()) as {
        items: Array<{
          canonicalUrl: string;
          completeness: string;
          completenessReason: string | null;
          extractorUsed: string;
        }>;
      };

      expect(body.items.find((b) => b.canonicalUrl.includes('ce4bcf170b3f'))).toMatchObject({
        canonicalUrl:
          'https://medium.com/@devbehindyou/ai-agent-architecture-patterns-ce4bcf170b3f',
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'stage3:medium:playwright+defuddle',
      });

      expect(body.items.find((b) => b.canonicalUrl.includes('1a07cd08c898'))).toMatchObject({
        completeness: 'partial',
        completenessReason: 'paywalled',
        extractorUsed: 'stage3:medium:playwright+defuddle',
      });
    });

    it('detects paywall via reading-time vs word-count ratio alone and falls back to public Medium RSS when HTTP and Playwright are blocked', async () => {
      const ratioPaywallHtml = `<!doctype html>
<html>
  <head>
    <title>Deep Systems Post</title>
    <meta name="twitter:data1" content="10 min read" />
  </head>
  <body>
    <article>
      <h1>Deep Systems Post</h1>
      <p>This article purports to be a ten minute read, which normally exceeds sixteen hundred words, yet only a brief two hundred character teaser was delivered to the crawler before truncation stopped the rest.</p>
    </article>
  </body>
</html>`;

      const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <item>
      <title>RSS Rescued Post</title>
      <link>https://writer.medium.com/rss-rescued-post-abcdef123456</link>
      <dc:creator>Writer Name</dc:creator>
      <content:encoded><![CDATA[<p>${'Full RSS body content explaining distributed SQLite replication and operational reliability in plain prose. '.repeat(8)}</p>]]></content:encoded>
    </item>
  </channel>
</rss>`;

      const harness = createHarness({
        httpFetch: async (url): Promise<ExtractionHttpResponse> => {
          if (url.includes('deep-systems-ratio')) {
            return {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: ratioPaywallHtml,
            };
          }
          if (url === 'https://writer.medium.com/feed') {
            return {
              status: 200,
              headers: { 'content-type': 'application/rss+xml' },
              body: rssXml,
            };
          }
          return {
            status: 403,
            headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
            body: 'Just a moment...',
          };
        },
        fetchWithBrowser: async (url) => ({
          ok: false,
          status: 403,
          finalUrl: url,
          html: '<html><title>Just a moment...</title><body>_cf_chl_opt</body></html>',
        }),
        llmHandler: (req) => ({
          title: req.userPrompt.includes('deep-systems-ratio')
            ? 'Deep Systems Post'
            : 'RSS Rescued Post',
          summary: 'Summary.',
          tags: ['systems'],
        }),
      });

      harness.telegram.enqueueMessage({
        updateId: 403,
        text: 'https://medium.com/@author/deep-systems-ratio-999999999999',
      });
      harness.telegram.enqueueMessage({
        updateId: 404,
        text: 'https://writer.medium.com/rss-rescued-post-abcdef123456',
      });

      await harness.pollOnce();
      await harness.drainCaptures();

      const res = await harness.request('/api/bookmarks');
      const body = (await res.json()) as {
        items: Array<{
          canonicalUrl: string;
          completeness: string;
          completenessReason: string | null;
          extractorUsed: string;
        }>;
      };

      expect(body.items.find((b) => b.canonicalUrl.includes('deep-systems-ratio'))).toMatchObject({
        completeness: 'partial',
        completenessReason: 'paywalled',
        extractorUsed: 'stage1:medium:http+defuddle',
      });

      expect(body.items.find((b) => b.canonicalUrl.includes('rss-rescued-post'))).toMatchObject({
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'stage1:medium:rss',
      });
    });
  });

  describe('Instagram adapter (facebookexternalhit/1.1 public OG -> Stage 4 login_wall; no oEmbed, no Playwright)', () => {
    it('upgrades public Reel with link-preview UA OG creator + caption to partial (preview_only) and falls back to metadata_only (login_wall) on /accounts/login/ redirect', async () => {
      const seenRequests: Array<{ url: string; ua: string | undefined }> = [];
      let browserCalls = 0;

      const harness = createHarness({
        httpFetch: async (url, opts): Promise<ExtractionHttpResponse> => {
          seenRequests.push({ url, ua: opts?.headers?.['User-Agent'] });
          if (url.includes('DhB6K9So6dm')) {
            return {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: `<!doctype html>
<html>
  <head>
    <meta property="og:title" content="AI Builder (@aibuilder) on Instagram: &quot;5 Claude security checks before shipping&quot;" />
    <meta property="og:description" content="12K likes, 180 comments - aibuilder on March 10, 2026: &quot;Here is my complete vibe-coding security checklist before shipping to production.&quot;" />
  </head>
  <body></body>
</html>`,
            };
          }
          if (url.includes('DgPJZqIJ_Pm')) {
            return {
              status: 302,
              headers: { location: 'https://www.instagram.com/accounts/login/?next=/reel/DgPJZqIJ_Pm/' },
              body: '',
            };
          }
          return { status: 404, headers: { 'content-type': 'text/html' }, body: '' };
        },
        fetchWithBrowser: async (url) => {
          browserCalls += 1;
          return { ok: true, status: 200, finalUrl: url, html: '' };
        },
        llmHandler: (req) => ({
          title: req.userPrompt.includes('DhB6K9So6dm')
            ? 'AI Builder — Vibe-Coding Security Checklist'
            : 'Claude Security Checklist Reel',
          summary: 'Security checklist Reel summary.',
          tags: ['security', 'ai-coding'],
        }),
      });

      harness.telegram.enqueueMessage({
        updateId: 501,
        text: 'https://www.instagram.com/reel/DhB6K9So6dm/?avpt=MXkwa2JkZ2Qyd3Z4aA%3D%3D',
      });
      harness.telegram.enqueueMessage({
        updateId: 502,
        text: 'Great Claude vibe-coding security checklist https://www.instagram.com/reel/DgPJZqIJ_Pm/?lqvp=ajNsczlyM2p5b3lz',
      });

      await harness.pollOnce();
      await harness.drainCaptures();

      expect(seenRequests.every((r) => r.ua?.includes('facebookexternalhit/1.1'))).toBe(true);
      expect(seenRequests.some((r) => r.url.includes('instagram_oembed') || r.url.includes('/oembed'))).toBe(false);
      expect(seenRequests.some((r) => r.url.includes('/accounts/login'))).toBe(false);
      expect(browserCalls).toBe(0);

      const res = await harness.request('/api/bookmarks');
      const body = (await res.json()) as {
        items: Array<{
          canonicalUrl: string;
          completeness: string;
          completenessReason: string | null;
          extractorUsed: string;
          author: string | null;
          userNote: string | null;
        }>;
      };

      expect(body.items.find((b) => b.canonicalUrl.includes('DhB6K9So6dm'))).toMatchObject({
        canonicalUrl: 'https://www.instagram.com/reel/DhB6K9So6dm',
        completeness: 'partial',
        completenessReason: 'preview_only',
        extractorUsed: 'stage1:instagram:public-og',
        author: 'AI Builder (@aibuilder)',
      });

      expect(body.items.find((b) => b.canonicalUrl.includes('DgPJZqIJ_Pm'))).toMatchObject({
        canonicalUrl: 'https://www.instagram.com/reel/DgPJZqIJ_Pm',
        completeness: 'metadata_only',
        completenessReason: 'login_wall',
        userNote: 'Great Claude vibe-coding security checklist',
      });
    });
  });

  describe('GitHub adapter (REST API + README -> Stage 2 HTML + Defuddle -> Stage 4 floor)', () => {
    it('extracts repo metadata and raw README via REST API, and falls through to Stage 2 HTML on API rate limit', async () => {
      let llmPromptApi = '';

      const harness = createHarness({
        httpFetch: async (url) => {
          if (url === 'https://api.github.com/repos/openhackai/openhack') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                full_name: 'openhackai/OpenHack',
                description: 'Open-source hackathon and agent toolkit.',
                stargazers_count: 1420,
                forks_count: 180,
                language: 'TypeScript',
                topics: ['agents', 'cli'],
                homepage: 'https://openhack.ai',
                owner: { login: 'openhackai' },
                created_at: '2025-01-10T00:00:00Z',
              }),
            };
          }
          if (url === 'https://api.github.com/repos/openhackai/openhack/readme') {
            return {
              status: 200,
              headers: { 'content-type': 'text/plain; charset=utf-8' },
              body: '# OpenHack\n\nOpenHack provides modular developer agents for local repositories with strict sandboxing.',
            };
          }
          if (url.startsWith('https://api.github.com/repos/ratelimited/repo')) {
            return {
              status: 403,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ message: 'API rate limit exceeded' }),
            };
          }
          if (url === 'https://github.com/ratelimited/repo') {
            return {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: `<!doctype html><html><head><title>ratelimited/repo</title></head><body><article><h1>ratelimited/repo</h1><p>${'Fallback HTML README documentation explaining how to install, configure, and operate the tool cleanly. '.repeat(6)}</p></article></body></html>`,
            };
          }
          return { status: 404, headers: { 'content-type': 'text/html' }, body: '' };
        },
        llmHandler: (req) => {
          if (req.userPrompt.includes('openhack')) {
            llmPromptApi = req.userPrompt;
            return {
              title: 'openhackai/OpenHack',
              summary: 'Open-source modular agent toolkit.',
              tags: ['github', 'agents'],
            };
          }
          return {
            title: 'ratelimited/repo',
            summary: 'HTML-extracted repository documentation.',
            tags: ['github'],
          };
        },
      });

      harness.telegram.enqueueMessage({
        updateId: 601,
        text: 'https://github.com/OpenHackAI/OpenHack.git/?tab=readme-ov-file',
      });
      harness.telegram.enqueueMessage({
        updateId: 602,
        text: 'https://github.com/ratelimited/repo',
      });

      await harness.pollOnce();
      await harness.drainCaptures();

      expect(llmPromptApi).toContain('OpenHack provides modular developer agents');
      expect(llmPromptApi).toContain('Stars: 1420');

      const res = await harness.request('/api/bookmarks');
      const body = (await res.json()) as {
        items: Array<{
          canonicalUrl: string;
          completeness: string;
          completenessReason: string | null;
          extractorUsed: string;
        }>;
      };

      expect(body.items.find((b) => b.canonicalUrl === 'https://github.com/openhackai/openhack')).toMatchObject({
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'stage1:github:rest-api',
      });

      expect(body.items.find((b) => b.canonicalUrl === 'https://github.com/ratelimited/repo')).toMatchObject({
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'stage2:http+defuddle',
      });
    });
  });

  describe('Stage 2 -> Stage 3 Playwright escalation, guardrails, and post-redirect dedup', () => {
    it('escalates to Stage 3 Playwright ONLY on thin SPA shell or Cloudflare JS challenge, and never on normal pages or plain 404s', async () => {
      const browserUrls: string[] = [];

      const harness = createHarness({
        httpFetch: async (url): Promise<ExtractionHttpResponse> => {
          if (url.includes('/spa-app')) {
            return {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: '<!doctype html><html><head><title>App</title></head><body><div id="__next"></div><noscript>Please enable JavaScript</noscript></body></html>',
            };
          }
          if (url.includes('/cf-blocked')) {
            return {
              status: 403,
              headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
              body: '<html><head><title>Just a moment...</title></head><body>challenges.cloudflare.com</body></html>',
            };
          }
          if (url.includes('/normal-article')) {
            return {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: `<!doctype html><html><head><title>Normal Article</title></head><body><article><h1>Normal Article</h1><p>${'Standard static HTML article content that easily passes the two hundred character threshold without needing headless Chromium. '.repeat(4)}</p></article></body></html>`,
            };
          }
          return {
            status: 404,
            headers: { 'content-type': 'text/html' },
            body: '<html><body>Not Found</body></html>',
          };
        },
        fetchWithBrowser: async (url) => {
          browserUrls.push(url);
          if (url.includes('/spa-app')) {
            return {
              ok: true,
              status: 200,
              finalUrl: url,
              html: `<!doctype html><html><head><title>Hydrated SPA Article</title></head><body><article><h1>Hydrated SPA Article</h1><p>${'Client-side hydrated content rendered cleanly after Stage 3 lazy Playwright execution with full article paragraphs. '.repeat(4)}</p></article></body></html>`,
            };
          }
          return {
            ok: false,
            status: 403,
            finalUrl: url,
            html: '<html><head><title>Just a moment...</title></head><body>_cf_chl_opt</body></html>',
          };
        },
        llmHandler: (req) => ({
          title: req.userPrompt.includes('/spa-app')
            ? 'Hydrated SPA Article'
            : req.userPrompt.includes('/cf-blocked')
              ? 'Blocked CF Page'
              : req.userPrompt.includes('/normal-article')
                ? 'Normal Article'
                : 'Missing Page',
          summary: 'Summary.',
          tags: ['web'],
        }),
      });

      harness.telegram.enqueueMessage({ updateId: 701, text: 'https://docs.example.com/spa-app' });
      harness.telegram.enqueueMessage({ updateId: 702, text: 'Note https://docs.example.com/cf-blocked' });
      harness.telegram.enqueueMessage({ updateId: 703, text: 'https://docs.example.com/normal-article' });
      harness.telegram.enqueueMessage({ updateId: 704, text: 'Missing https://docs.example.com/missing-404' });

      await harness.pollOnce();
      await harness.drainCaptures();

      // Playwright called ONLY for /spa-app and /cf-blocked (never for /normal-article or /missing-404)
      expect([...browserUrls].sort()).toEqual([
        'https://docs.example.com/cf-blocked',
        'https://docs.example.com/spa-app',
      ]);

      const res = await harness.request('/api/bookmarks');
      const body = (await res.json()) as {
        items: Array<{
          canonicalUrl: string;
          completeness: string;
          completenessReason: string | null;
          extractorUsed: string;
        }>;
      };

      expect(body.items.find((b) => b.canonicalUrl.includes('/spa-app'))).toMatchObject({
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'stage3:playwright+defuddle',
      });
      expect(body.items.find((b) => b.canonicalUrl.includes('/cf-blocked'))).toMatchObject({
        completeness: 'metadata_only',
        completenessReason: 'bot_blocked',
      });
      expect(body.items.find((b) => b.canonicalUrl.includes('/normal-article'))).toMatchObject({
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'stage2:http+defuddle',
      });
      expect(body.items.find((b) => b.canonicalUrl.includes('/missing-404'))).toMatchObject({
        completeness: 'metadata_only',
        completenessReason: 'unreachable',
      });
    });

    it('enforces the 45s per-Capture extraction ceiling, 100k-char head+tail cap, and transient retries', async () => {
      expect(DEFAULT_EXTRACTION_CEILING_MS).toBe(45_000);

      // 1. Ceiling aborts a hanging fetch cleanly into Stage 4 metadata_only (unreachable)
      const hangingExtractor = createUrlExtractor(
        {
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          httpFetch: () => new Promise(() => {}),
        },
        { extractionCeilingMs: 50, maxTransientRetries: 0 },
      );

      const ceilingRes = await hangingExtractor.extract({
        rawUrl: 'https://slow.example.com/hangs',
        userNote: 'Still save this link',
      });
      expect(ceilingRes.completeness).toBe('metadata_only');
      expect(ceilingRes.completenessReason).toBe('unreachable');
      expect(ceilingRes.userNote).toBe('Still save this link');

      // 2. 100,000-char cap preserves head and tail
      const longHead = 'HEADMARKERSTART '.repeat(20);
      const longMiddle = 'middle body sentence content '.repeat(5000);
      const longTail = ' TAILMARKEREND'.repeat(20);
      const hugeHtml = `<!doctype html><html><head><title>Huge Essay</title></head><body><article><p>${longHead}${longMiddle}${longTail}</p></article></body></html>`;

      let attempts = 0;
      const retryExtractor = createUrlExtractor(
        {
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          httpFetch: async () => {
            attempts += 1;
            if (attempts === 1) {
              return { status: 503, headers: { 'content-type': 'text/plain' }, body: 'temporary' };
            }
            return {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: hugeHtml,
            };
          },
        },
        { retryDelayMs: 0 },
      );

      const hugeRes = await retryExtractor.extract({
        rawUrl: 'https://essay.example.com/huge',
      });
      expect(attempts).toBe(2);
      expect(hugeRes.completeness).toBe('full');
      expect(hugeRes.extractedText.length).toBeLessThanOrEqual(MAX_EXTRACTED_TEXT_CHARS);
      expect(hugeRes.extractedText).toContain('HEADMARKERSTART');
      expect(hugeRes.extractedText).toContain('TAILMARKEREND');
    });

    it('deduplicates post-redirect resolved_canonical_url collisions (skipping LLM and appending distinct userNote) while ignoring /accounts/login/ bounces', async () => {
      let llmCalls = 0;

      const harness = createHarness({
        httpFetch: async (url): Promise<ExtractionHttpResponse> => {
          if (url === 'https://short.example.org/guide') {
            return {
              status: 301,
              headers: { location: 'https://example.com/final-guide?utm_source=short' },
              body: '',
            };
          }
          if (url.startsWith('https://example.com/final-guide')) {
            return {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: `<!doctype html><html><head><title>Final Guide</title></head><body><article><h1>Final Guide</h1><p>${'Comprehensive engineering guide on resilient local-first software architecture and SQLite operations. '.repeat(5)}</p></article></body></html>`,
            };
          }
          if (url === 'https://walled.example.org/a' || url === 'https://walled.example.org/b') {
            return {
              status: 302,
              headers: { location: 'https://walled.example.org/accounts/login/?next=/private' },
              body: '',
            };
          }
          if (url.includes('/accounts/login/')) {
            return {
              status: 200,
              headers: { 'content-type': 'text/html' },
              body: '<html><head><title>Log in</title></head><body>Please sign in</body></html>',
            };
          }
          return { status: 404, headers: { 'content-type': 'text/html' }, body: '' };
        },
        llmHandler: (req) => {
          llmCalls += 1;
          return {
            title: req.userPrompt.includes('final-guide') ? 'Final Guide' : `Walled Item ${llmCalls}`,
            summary: 'Summary text.',
            tags: ['architecture'],
          };
        },
      });

      // 1. Save canonical URL directly
      harness.telegram.enqueueMessage({
        updateId: 801,
        text: 'First note https://example.com/final-guide',
      });
      await harness.pollOnce();
      await harness.drainCaptures();
      expect(llmCalls).toBe(1);

      // 2. Submit shortlink that redirects to the same canonical URL with a second note
      harness.telegram.enqueueMessage({
        updateId: 802,
        text: 'Second note via shortlink https://short.example.org/guide',
      });
      await harness.pollOnce();
      await harness.drainCaptures();

      // LLM MUST NOT be called again!
      expect(llmCalls).toBe(1);

      // Telegram reply should show "Already saved · added your note"
      const dedupEdit = harness.telegram.editedMessages.at(-1)!;
      expect(dedupEdit.text).toContain('Already saved · added your note');

      // 3. Two distinct URLs bouncing to /accounts/login/ must NOT collide with each other
      harness.telegram.enqueueMessage({
        updateId: 803,
        text: 'Private note A https://walled.example.org/a',
      });
      harness.telegram.enqueueMessage({
        updateId: 804,
        text: 'Private note B https://walled.example.org/b',
      });
      await harness.pollOnce();
      await harness.drainCaptures();

      const res = await harness.request('/api/bookmarks');
      const body = (await res.json()) as {
        items: Array<{ canonicalUrl: string; userNote: string | null }>;
      };

      expect(body.items).toHaveLength(3);
      expect(body.items.find((b) => b.canonicalUrl === 'https://example.com/final-guide')?.userNote).toBe(
        'First note\n\nSecond note via shortlink',
      );
      expect(body.items.find((b) => b.canonicalUrl === 'https://walled.example.org/a')?.userNote).toBe(
        'Private note A',
      );
      expect(body.items.find((b) => b.canonicalUrl === 'https://walled.example.org/b')?.userNote).toBe(
        'Private note B',
      );
    });

    it('persists redirect-hop SSRF blocks, binary Content-Type aborts, and 404/unreachable URLs end-to-end as metadata_only with canonical reasons and verbatim userNote', async () => {
      const fetchedUrls: string[] = [];

      const harness = createHarness({
        dnsLookup: async (host) =>
          host === 'internal.tailnet.example'
            ? [{ address: '100.64.55.12', family: 4 }]
            : [{ address: '93.184.216.34', family: 4 }],
        httpFetch: async (url): Promise<ExtractionHttpResponse> => {
          fetchedUrls.push(url);
          if (url === 'https://public.example.com/hop-to-private') {
            return {
              status: 302,
              headers: { location: 'http://internal.tailnet.example/admin' },
              body: '',
            };
          }
          if (url === 'https://files.example.com/whitepaper.pdf') {
            return {
              status: 200,
              headers: { 'content-type': 'application/pdf' },
              body: '',
            };
          }
          return {
            status: 404,
            headers: { 'content-type': 'text/html' },
            body: 'Not found',
          };
        },
        llmHandler: (req) => ({
          title: req.userPrompt.includes('hop-to-private')
            ? 'Private Hop Link'
            : req.userPrompt.includes('whitepaper.pdf')
              ? 'Architecture Whitepaper PDF'
              : 'Broken Link',
          summary: 'Metadata-only bookmark saved with user note.',
          tags: ['reference'],
        }),
      });

      harness.telegram.enqueueMessage({
        updateId: 851,
        text: 'SSRF hop note https://public.example.com/hop-to-private',
      });
      harness.telegram.enqueueMessage({
        updateId: 852,
        text: 'Read PDF on flight https://files.example.com/whitepaper.pdf',
      });
      harness.telegram.enqueueMessage({
        updateId: 853,
        text: 'Check archive later https://gone.example.com/404-page',
      });

      await harness.pollOnce();
      await harness.drainCaptures();

      expect(fetchedUrls.some((u) => u.includes('internal.tailnet.example'))).toBe(false);

      const res = await harness.request('/api/bookmarks');
      const body = (await res.json()) as {
        items: Array<{
          canonicalUrl: string;
          completeness: string;
          completenessReason: string | null;
          userNote: string | null;
        }>;
      };

      expect(body.items.find((b) => b.canonicalUrl.includes('hop-to-private'))).toMatchObject({
        completeness: 'metadata_only',
        completenessReason: 'ssrf_blocked',
        userNote: 'SSRF hop note',
      });
      expect(body.items.find((b) => b.canonicalUrl.includes('whitepaper.pdf'))).toMatchObject({
        completeness: 'metadata_only',
        completenessReason: 'unsupported_content_type',
        userNote: 'Read PDF on flight',
      });
      expect(body.items.find((b) => b.canonicalUrl.includes('404-page'))).toMatchObject({
        completeness: 'metadata_only',
        completenessReason: 'unreachable',
        userNote: 'Check archive later',
      });
    });

    it('runs the opt-in live smoke script runner cleanly over all 11 URLs in docs/fixtures/sample-urls.json when ports are stubbed', async () => {
      const reports = await runLiveExtractionSmoke({
        ports: {
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          httpFetch: async () => ({
            status: 404,
            headers: { 'content-type': 'text/html' },
            body: '',
          }),
          runSubprocess: async () => ({ exitCode: 1, stdout: '', stderr: 'stub' }),
          fetchWithBrowser: async (url) => ({ ok: false, status: 404, finalUrl: url, html: '' }),
        },
      });

      expect(reports).toHaveLength(11);
      expect(reports.map((r) => r.extracted.platform)).toEqual([
        'x',
        'x',
        'youtube',
        'youtube',
        'medium',
        'medium',
        'instagram',
        'instagram',
        'web',
        'web',
        'github',
      ]);
    });
  });
});
