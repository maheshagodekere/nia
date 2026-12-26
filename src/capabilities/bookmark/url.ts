import dns from 'node:dns/promises';
import net from 'node:net';
import type { BookmarkPlatform } from './completeness.js';

export interface DnsLookupRecord {
  readonly address: string;
  readonly family: number;
}

export type DnsLookup = (hostname: string) => Promise<readonly DnsLookupRecord[]>;

export const defaultDnsLookup: DnsLookup = async (hostname) => {
  return dns.lookup(hostname, { all: true });
};

const GLOBAL_TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'gbraid',
  'wbraid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  '_hsenc',
  '_hsmi',
  'mkt_tok',
  'yclid',
  'ref_src',
  'ref_url',
  'igsh',
  'igshid',
]);

const X_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
  'fxtwitter.com',
  'www.fxtwitter.com',
  'vxtwitter.com',
  'www.vxtwitter.com',
  'fixupx.com',
  'www.fixupx.com',
]);

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be']);

const GITHUB_RESERVED_OWNERS = new Set([
  'about',
  'collections',
  'contact',
  'enterprise',
  'events',
  'explore',
  'features',
  'issues',
  'login',
  'marketplace',
  'new',
  'notifications',
  'orgs',
  'pricing',
  'pulls',
  'search',
  'security',
  'settings',
  'signup',
  'sponsors',
  'topics',
  'trending',
]);

const MEDIUM_TRACKING_PARAMS = new Set(['source', 'gi', 'sk', 'postpublishedtype']);

export interface CanonicalizedUrl {
  readonly rawUrl: string;
  readonly canonicalUrl: string;
  readonly domain: string;
  readonly platform: BookmarkPlatform;
  readonly strippedParams: readonly string[];
}

function isGlobalTrackingParam(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.startsWith('utm_') || GLOBAL_TRACKING_PARAMS.has(lower);
}

function stripTrailingSlash(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.replace(/\/+$/, '') || '/';
  }
  return pathname || '/';
}

function sortSearchParams(params: URLSearchParams): URLSearchParams {
  const entries = [...params.entries()].sort(([kA, vA], [kB, vB]) => {
    const keyCmp = kA.localeCompare(kB);
    return keyCmp !== 0 ? keyCmp : vA.localeCompare(vB);
  });
  const sorted = new URLSearchParams();
  for (const [k, v] of entries) {
    sorted.append(k, v);
  }
  return sorted;
}

export function classifyPlatform(urlString: string): BookmarkPlatform {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return 'web';
  }
  const host = parsed.hostname.toLowerCase();
  const bareHost = host.replace(/^www\./, '');
  const segs = parsed.pathname.split('/').filter(Boolean);

  if (X_HOSTS.has(host) && segs.length >= 3 && segs[1]?.toLowerCase() === 'status') {
    return 'x';
  }
  if (YOUTUBE_HOSTS.has(host)) {
    if (
      bareHost === 'youtu.be' ||
      (segs[0] === 'watch' && parsed.searchParams.has('v')) ||
      segs[0] === 'shorts' ||
      segs[0] === 'live'
    ) {
      return 'youtube';
    }
  }
  if (bareHost === 'medium.com' || bareHost.endsWith('.medium.com')) {
    return 'medium';
  }
  if (
    bareHost === 'instagram.com' &&
    (segs[0] === 'p' || segs[0] === 'reel' || segs[0] === 'reels')
  ) {
    return 'instagram';
  }
  if (
    bareHost === 'github.com' &&
    segs.length === 2 &&
    segs[0] !== undefined &&
    !GITHUB_RESERVED_OWNERS.has(segs[0].toLowerCase())
  ) {
    return 'github';
  }
  return 'web';
}

export function canonicalizeUrl(rawUrl: string): CanonicalizedUrl {
  const trimmed = rawUrl.trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }

  parsed.hash = '';
  if (
    (parsed.protocol === 'http:' && parsed.port === '80') ||
    (parsed.protocol === 'https:' && parsed.port === '443')
  ) {
    parsed.port = '';
  }

  const host = parsed.hostname.toLowerCase();
  const bareHost = host.replace(/^www\./, '');
  const segs = parsed.pathname.split('/').filter(Boolean);
  const strippedParams: string[] = [];

  // Platform-scoped canonicalization: x.com
  if (
    X_HOSTS.has(host) &&
    segs.length >= 3 &&
    segs[1]?.toLowerCase() === 'status' &&
    segs[0] &&
    segs[2]
  ) {
    const handle = segs[0].toLowerCase();
    const statusId = segs[2];
    for (const key of parsed.searchParams.keys()) {
      strippedParams.push(key);
    }
    const canonicalUrl = `https://x.com/${handle}/status/${statusId}`;
    return {
      rawUrl: trimmed,
      canonicalUrl,
      domain: 'x.com',
      platform: 'x',
      strippedParams,
    };
  }

  // Platform-scoped canonicalization: YouTube
  if (YOUTUBE_HOSTS.has(host)) {
    let videoId: string | null = null;
    if (bareHost === 'youtu.be' && segs[0]) {
      videoId = segs[0];
    } else if (segs[0] === 'watch' && parsed.searchParams.get('v')) {
      videoId = parsed.searchParams.get('v');
    } else if ((segs[0] === 'shorts' || segs[0] === 'live') && segs[1]) {
      videoId = segs[1];
    }

    if (videoId) {
      for (const key of parsed.searchParams.keys()) {
        if (key !== 'v') strippedParams.push(key);
      }
      const canonicalUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
      return {
        rawUrl: trimmed,
        canonicalUrl,
        domain: 'youtube.com',
        platform: 'youtube',
        strippedParams,
      };
    }
  }

  // Platform-scoped canonicalization: Instagram
  if (
    bareHost === 'instagram.com' &&
    segs.length >= 2 &&
    (segs[0] === 'p' || segs[0] === 'reel' || segs[0] === 'reels') &&
    segs[1]
  ) {
    const kind = segs[0] === 'reels' ? 'reel' : segs[0];
    for (const key of parsed.searchParams.keys()) {
      strippedParams.push(key);
    }
    const canonicalUrl = `https://www.instagram.com/${kind}/${segs[1]}`;
    return {
      rawUrl: trimmed,
      canonicalUrl,
      domain: 'instagram.com',
      platform: 'instagram',
      strippedParams,
    };
  }

  // Platform-scoped canonicalization: GitHub repository root
  if (
    bareHost === 'github.com' &&
    segs.length === 2 &&
    segs[0] &&
    segs[1] &&
    !GITHUB_RESERVED_OWNERS.has(segs[0].toLowerCase())
  ) {
    const owner = segs[0].toLowerCase();
    const repo = segs[1].replace(/\.git$/i, '').toLowerCase();
    const kept = new URLSearchParams();
    for (const [key, value] of parsed.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (isGlobalTrackingParam(key) || (lower === 'tab' && value === 'readme-ov-file')) {
        strippedParams.push(key);
      } else {
        kept.append(key, value);
      }
    }
    const sorted = sortSearchParams(kept);
    const query = sorted.toString();
    const canonicalUrl = `https://github.com/${owner}/${repo}${query ? `?${query}` : ''}`;
    return {
      rawUrl: trimmed,
      canonicalUrl,
      domain: 'github.com',
      platform: 'github',
      strippedParams,
    };
  }

  // Medium or generic web
  const isMedium = bareHost === 'medium.com' || bareHost.endsWith('.medium.com');
  const kept = new URLSearchParams();
  for (const [key, value] of parsed.searchParams.entries()) {
    const lower = key.toLowerCase();
    if (isGlobalTrackingParam(key) || (isMedium && MEDIUM_TRACKING_PARAMS.has(lower))) {
      strippedParams.push(key);
    } else {
      kept.append(key, value);
    }
  }

  const sorted = sortSearchParams(kept);
  parsed.pathname = stripTrailingSlash(parsed.pathname);
  parsed.search = sorted.toString();

  // Keep clean root without adding redundant trailing slash if original path was empty?
  // ADR-0007: strip trailing slash (except root `/`). URL.prototype.toString() keeps `/` on root.
  const canonicalUrl = parsed.toString();
  const domain = bareHost;
  const platform: BookmarkPlatform = isMedium ? 'medium' : classifyPlatform(canonicalUrl);

  return {
    rawUrl: trimmed,
    canonicalUrl,
    domain,
    platform,
    strippedParams,
  };
}

export function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const a = parts[0]!;
  const b = parts[1]!;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 Tailscale / CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase();
  const zoneIdx = trimmed.indexOf('%');
  const clean = zoneIdx >= 0 ? trimmed.slice(0, zoneIdx) : trimmed;

  if (net.isIPv4(clean)) {
    return isBlockedIpv4(clean);
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    // IPv4-mapped dotted form (::ffff:127.0.0.1)
    if (clean.startsWith('::ffff:')) {
      const rest = clean.slice('::ffff:'.length);
      if (net.isIPv4(rest)) {
        return isBlockedIpv4(rest);
      }
      // Hex form produced by Node URL parser, e.g. ::ffff:7f00:1
      const hexParts = rest.split(':');
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0]!, 16);
        const lo = Number.parseInt(hexParts[1]!, 16);
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return isBlockedIpv4(ipv4);
        }
      }
    }
    // Expand leading hextet for prefix checks
    const firstHextetStr = clean.split(':')[0] || '0';
    const firstHextet = Number.parseInt(firstHextetStr, 16);
    if (!Number.isNaN(firstHextet)) {
      if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    }
    return false;
  }
  return true;
}

export type SsrfCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly isSsrf: boolean };

export async function assertSafeUrl(
  rawUrl: string,
  dnsLookup: DnsLookup = defaultDnsLookup,
): Promise<SsrfCheckResult> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'invalid_url', isSsrf: true };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `unsupported_protocol:${parsed.protocol}`, isSsrf: true };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { ok: false, reason: `blocked_host:${host}`, isSsrf: true };
  }

  if (net.isIP(host)) {
    return isBlockedIp(host)
      ? { ok: false, reason: `blocked_ip:${host}`, isSsrf: true }
      : { ok: true };
  }

  try {
    const records = await dnsLookup(host);
    if (records.length === 0) {
      return { ok: false, reason: 'dns_empty', isSsrf: false };
    }
    for (const rec of records) {
      if (isBlockedIp(rec.address)) {
        return { ok: false, reason: `blocked_resolved_ip:${rec.address}`, isSsrf: true };
      }
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `dns_error:${error instanceof Error ? error.message : String(error)}`,
      isSsrf: false,
    };
  }
}
