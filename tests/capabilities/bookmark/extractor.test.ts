import { describe, expect, it } from 'vitest';
import {
  createUrlExtractor,
  type ExtractionHttpResponse,
  type ExtractionPorts,
} from '../../../src/capabilities/bookmark/extractor.js';
import { canonicalizeUrl, classifyPlatform } from '../../../src/capabilities/bookmark/url.js';

function createStubPorts(overrides: Partial<ExtractionPorts> = {}): ExtractionPorts & {
  fetchedUrls: string[];
} {
  const fetchedUrls: string[] = [];
  return {
    fetchedUrls,
    dnsLookup:
      overrides.dnsLookup ??
      (async () => [{ address: '93.184.216.34', family: 4 }]),
    httpFetch:
      overrides.httpFetch ??
      (async (url): Promise<ExtractionHttpResponse> => {
        fetchedUrls.push(url);
        return {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: '',
        };
      }),
    runSubprocess: overrides.runSubprocess,
    fetchWithBrowser: overrides.fetchWithBrowser,
  };
}

describe('Stage 0 URL canonicalization and platform classification', () => {
  it('strips unambiguous global tracking params, normalizes scheme/host/ports, and sorts remaining query params', () => {
    const result = canonicalizeUrl(
      'HTTPS://Example.COM:443/articles/intro/?utm_source=x&b=2&fbclid=abc&a=1#section-2',
    );
    expect(result.canonicalUrl).toBe('https://example.com/articles/intro?a=1&b=2');
    expect(result.domain).toBe('example.com');
  });

  it('preserves ambiguous short params on generic web URLs while applying platform-scoped rules', () => {
    const web = canonicalizeUrl('https://forum.example.org/search?s=sqlite&t=42');
    expect(web.canonicalUrl).toBe('https://forum.example.org/search?s=sqlite&t=42');

    const tweet = canonicalizeUrl(
      'https://mobile.twitter.com/OpenAI/status/123456789/photo/1?s=20&t=xyz',
    );
    expect(tweet.canonicalUrl).toBe('https://x.com/openai/status/123456789');
    expect(classifyPlatform(tweet.canonicalUrl)).toBe('x');

    const yt = canonicalizeUrl('https://youtu.be/dQw4w9WgXcQ?si=track123&t=45');
    expect(yt.canonicalUrl).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(classifyPlatform(yt.canonicalUrl)).toBe('youtube');

    const ig = canonicalizeUrl('https://www.instagram.com/reels/C8abc123/?igsh=xyz&avpt=1');
    expect(ig.canonicalUrl).toBe('https://www.instagram.com/reel/C8abc123');
    expect(classifyPlatform(ig.canonicalUrl)).toBe('instagram');

    const medium = canonicalizeUrl(
      'https://towardsdatascience.medium.com/great-post-abc123?sk=friendtoken&source=rss',
    );
    expect(medium.canonicalUrl).toBe('https://towardsdatascience.medium.com/great-post-abc123');
    expect(classifyPlatform(medium.canonicalUrl)).toBe('medium');

    const gh = canonicalizeUrl('https://github.com/Owner/Repo.git/?tab=readme-ov-file');
    expect(gh.canonicalUrl).toBe('https://github.com/owner/repo');
    expect(classifyPlatform(gh.canonicalUrl)).toBe('github');
  });
});

describe('URL Extractor — Stage 0 SSRF, Stage 2 Defuddle/OG, and Stage 4 No-Denial', () => {
  it('blocks loopback, RFC1918, link-local, Tailscale CGNAT, and IPv6 ULA with zero outbound HTTP fetch and preserves userNote', async () => {
    const blockedUrls = [
      'http://127.0.0.1:3000/secret',
      'http://localhost/admin',
      'http://10.0.0.5/internal',
      'http://172.16.4.2/internal',
      'http://192.168.1.10/router',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.12.34/tailscale-node',
      'http://[fd12:3456:789a::1]/ula',
      'http://[::1]/loopback',
    ];

    for (const rawUrl of blockedUrls) {
      const ports = createStubPorts();
      const extractor = createUrlExtractor(ports);
      const result = await extractor.extract({
        rawUrl,
        userNote: 'Keep my private note verbatim',
      });

      expect(ports.fetchedUrls, `expected zero fetch for ${rawUrl}`).toHaveLength(0);
      expect(result.completeness).toBe('metadata_only');
      expect(result.completenessReason).toBe('ssrf_blocked');
      expect(result.userNote).toBe('Keep my private note verbatim');
      expect(result.extractedText).toBe('');
    }
  });

  it('blocks DNS resolutions and redirect hops pointing to private/CGNAT IPs', async () => {
    const dnsPorts = createStubPorts({
      dnsLookup: async () => [{ address: '100.100.100.100', family: 4 }],
    });
    const dnsExtractor = createUrlExtractor(dnsPorts);
    const dnsRes = await dnsExtractor.extract({
      rawUrl: 'https://rebind.example.com/page',
      userNote: 'note',
    });
    expect(dnsPorts.fetchedUrls).toHaveLength(0);
    expect(dnsRes.completeness).toBe('metadata_only');
    expect(dnsRes.completenessReason).toBe('ssrf_blocked');

    const redirectFetched: string[] = [];
    const redirectPorts = createStubPorts({
      dnsLookup: async (host) =>
        host === 'public.example.com'
          ? [{ address: '93.184.216.34', family: 4 }]
          : [{ address: '192.168.1.1', family: 4 }],
      httpFetch: async (url) => {
        redirectFetched.push(url);
        return {
          status: 302,
          headers: { location: 'http://internal.example.com/secret' },
          body: '',
        };
      },
    });
    const redirectExtractor = createUrlExtractor(redirectPorts);
    const redirectRes = await redirectExtractor.extract({
      rawUrl: 'https://public.example.com/go',
      userNote: 'redirect note',
    });
    expect(redirectFetched).toEqual(['https://public.example.com/go']);
    expect(redirectRes.completeness).toBe('metadata_only');
    expect(redirectRes.completenessReason).toBe('ssrf_blocked');
    expect(redirectRes.userNote).toBe('redirect note');
  });

  it('extracts a full HTML article via Stage 2 HTTP + defuddle/node and OpenGraph/JSON-LD metadata', async () => {
    const html = `<!doctype html>
<html lang="en">
  <head>
    <title>Understanding SQLite WAL Mode — Example Blog</title>
    <meta property="og:title" content="Understanding SQLite WAL Mode" />
    <meta property="og:description" content="How write-ahead logging improves SQLite concurrency." />
    <meta name="author" content="Ada Lovelace" />
    <script type="application/ld+json">
      {"@context":"https://schema.org","@type":"Article","datePublished":"2026-01-15T10:00:00Z","author":{"@type":"Person","name":"Ada Lovelace"}}
    </script>
  </head>
  <body>
    <article>
      <h1>Understanding SQLite WAL Mode</h1>
      <p>SQLite write-ahead logging separates readers from a single writer so web requests remain fast even while background jobs commit transactions.</p>
      <p>By pairing WAL mode with synchronous NORMAL and a busy timeout, single-process applications achieve predictable durability and low latency without external database daemons.</p>
      <p>Periodic checkpoints keep the write-ahead log file bounded on disk while preserving clean recovery semantics across unexpected power loss.</p>
    </article>
  </body>
</html>`;

    const ports = createStubPorts({
      httpFetch: async (url) => {
        ports.fetchedUrls.push(url);
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: html,
        };
      },
    });

    const extractor = createUrlExtractor(ports);
    const result = await extractor.extract({
      rawUrl: 'https://example.com/sqlite-wal?utm_source=newsletter',
      userNote: 'Great reference for Nia DB setup',
    });

    expect(result.canonicalUrl).toBe('https://example.com/sqlite-wal');
    expect(result.completeness).toBe('full');
    expect(result.completenessReason).toBeNull();
    expect(result.title).toContain('Understanding SQLite WAL Mode');
    expect(result.author).toBe('Ada Lovelace');
    expect(result.extractedText).toContain('write-ahead logging');
    expect(result.userNote).toBe('Great reference for Nia DB setup');
    expect(result.extractorUsed).toContain('stage2');
  });

  it('handles empty or non-HTML responses safely without throwing from linkedom and falls through to Stage 4 Metadata-Only', async () => {
    const emptyPorts = createStubPorts({
      httpFetch: async () => ({
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '   ',
      }),
    });
    const emptyRes = await createUrlExtractor(emptyPorts).extract({
      rawUrl: 'https://example.com/empty-page',
      userNote: 'Empty page note',
    });
    expect(emptyRes.completeness).toBe('metadata_only');
    expect(emptyRes.userNote).toBe('Empty page note');

    const binaryPorts = createStubPorts({
      httpFetch: async () => ({
        status: 200,
        headers: { 'content-type': 'application/pdf' },
        body: '%PDF-1.7 binary content',
      }),
    });
    const binaryRes = await createUrlExtractor(binaryPorts).extract({
      rawUrl: 'https://example.com/paper.pdf',
      userNote: 'Read this PDF later',
    });
    expect(binaryRes.completeness).toBe('metadata_only');
    expect(binaryRes.completenessReason).toBe('unsupported_content_type');
    expect(binaryRes.userNote).toBe('Read this PDF later');
  });

  it('falls through cleanly to Stage 4 Metadata-Only (unreachable) when HTTP fetch fails or returns 404/5xx', async () => {
    const errorPorts = createStubPorts({
      httpFetch: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    const errorRes = await createUrlExtractor(errorPorts).extract({
      rawUrl: 'https://down.example.com/post',
      userNote: 'Server was offline when saved',
    });
    expect(errorRes.completeness).toBe('metadata_only');
    expect(errorRes.completenessReason).toBe('unreachable');
    expect(errorRes.userNote).toBe('Server was offline when saved');
  });
});
