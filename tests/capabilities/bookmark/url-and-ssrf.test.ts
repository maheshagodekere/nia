import { describe, expect, it } from 'vitest';
import {
  assertSafeUrl,
  canonicalizeUrl,
  classifyPlatform,
  isBlockedIp,
  isBlockedIpv4,
  isLoginOrConsentBounceUrl,
} from '../../../src/capabilities/bookmark/url.js';

describe('Stage 0 URL canonicalization (exhaustive matrix)', () => {
  it('strips all unambiguous global tracking params while preserving ambiguous params on generic web URLs', () => {
    const raw =
      'HTTPS://Example.COM:443/a/b/../c/?utm_source=x&utm_medium=social&utm_campaign=launch&fbclid=1&gclid=2&gbraid=3&wbraid=4&dclid=5&msclkid=6&mc_cid=7&mc_eid=8&_hsenc=9&_hsmi=10&mkt_tok=11&yclid=12&ref_src=13&ref_url=14&igsh=15&igshid=16&s=search&t=99&source=docs&si=abc&sk=token&z=last&a=first#frag';
    const result = canonicalizeUrl(raw);

    expect(result.rawUrl).toBe(raw);
    expect(result.canonicalUrl).toBe(
      'https://example.com/a/c?a=first&s=search&si=abc&sk=token&source=docs&t=99&z=last',
    );
    expect(result.domain).toBe('example.com');
    expect(result.platform).toBe('web');
  });

  it('keeps root slash and strips non-root trailing slash and default http:80 port', () => {
    expect(canonicalizeUrl('HTTP://EXAMPLE.COM:80/').canonicalUrl).toBe('http://example.com/');
    expect(canonicalizeUrl('http://example.com:8080/path///').canonicalUrl).toBe(
      'http://example.com:8080/path',
    );
  });

  it('normalizes all x.com / twitter / mirror hosts, strips media suffixes and all query params', () => {
    const variants = [
      'https://twitter.com/Karpathy/status/1886192184808149383?s=20&t=abc',
      'https://mobile.twitter.com/KARPATHY/status/1886192184808149383/photo/1',
      'https://mobile.x.com/karpathy/status/1886192184808149383/video/2?s=46',
      'https://fxtwitter.com/Karpathy/status/1886192184808149383',
      'https://vxtwitter.com/Karpathy/status/1886192184808149383?utm_source=tg',
      'https://fixupx.com/Karpathy/status/1886192184808149383/',
    ];

    for (const url of variants) {
      const res = canonicalizeUrl(url);
      expect(res.canonicalUrl).toBe('https://x.com/karpathy/status/1886192184808149383');
      expect(res.platform).toBe('x');
      expect(res.domain).toBe('x.com');
    }

    // Non-status x.com profile URL should not be misclassified as a tweet
    const profile = canonicalizeUrl('https://x.com/karpathy');
    expect(profile.platform).toBe('web');
  });

  it('normalizes YouTube watch, youtu.be, m.youtube.com, shorts, and live URLs with case-sensitive video IDs', () => {
    const variants = [
      'https://youtu.be/zjkBMFhNj_g?si=xyz&t=120',
      'https://m.youtube.com/watch?v=zjkBMFhNj_g&list=PL123&index=2&feature=youtu.be&pp=ygU',
      'https://www.youtube.com/shorts/zjkBMFhNj_g?feature=share',
      'https://youtube.com/live/zjkBMFhNj_g?si=live123',
    ];

    for (const url of variants) {
      const res = canonicalizeUrl(url);
      expect(res.canonicalUrl).toBe('https://www.youtube.com/watch?v=zjkBMFhNj_g');
      expect(res.platform).toBe('youtube');
      expect(res.domain).toBe('youtube.com');
    }
  });

  it('normalizes Instagram /p/, /reel/, /reels/, and m.instagram.com stripping all query params', () => {
    expect(
      canonicalizeUrl(
        'https://www.instagram.com/reel/DhB6K9So6dm/?avpt=MXkwa2JkZ2Qyd3Z4aA%3D%3D',
      ).canonicalUrl,
    ).toBe('https://www.instagram.com/reel/DhB6K9So6dm');

    expect(
      canonicalizeUrl('https://m.instagram.com/reels/DgPJZqIJ_Pm/?lqvp=ajNsczlyM2p5b3lz')
        .canonicalUrl,
    ).toBe('https://www.instagram.com/reel/DgPJZqIJ_Pm');

    const post = canonicalizeUrl('https://instagram.com/p/C9AbCdEf123/?igsh=xyz');
    expect(post.canonicalUrl).toBe('https://www.instagram.com/p/C9AbCdEf123');
    expect(post.platform).toBe('instagram');
  });

  it('strips Medium tracking params on medium.com and *.medium.com while preserving rawUrl for Friend Links', () => {
    const friendLink =
      'https://akatekhanh.medium.com/what-actually-goes-inside-an-ai-agent-1a07cd08c898?sk=friend123&source=rss&gi=abc&postPublishedType=initial&keep=1';
    const res = canonicalizeUrl(friendLink);

    expect(res.rawUrl).toBe(friendLink);
    expect(res.canonicalUrl).toBe(
      'https://akatekhanh.medium.com/what-actually-goes-inside-an-ai-agent-1a07cd08c898?keep=1',
    );
    expect(res.platform).toBe('medium');
    expect(classifyPlatform('https://medium.com/@devbehindyou/ai-agent-architecture-patterns-ce4bcf170b3f')).toBe('medium');
  });

  it('normalizes GitHub repo roots while preserving path case on deeper subpaths', () => {
    const root = canonicalizeUrl('https://github.com/OpenHackAI/OpenHack.git/?tab=readme-ov-file');
    expect(root.canonicalUrl).toBe('https://github.com/openhackai/openhack');
    expect(root.platform).toBe('github');

    const deeper = canonicalizeUrl('https://github.com/OpenHackAI/OpenHack/blob/main/README.md');
    expect(deeper.canonicalUrl).toBe('https://github.com/OpenHackAI/OpenHack/blob/main/README.md');
    expect(deeper.platform).toBe('web');

    const reserved = canonicalizeUrl('https://github.com/explore/topics');
    expect(reserved.platform).toBe('web');
  });

  it('identifies login and consent bounce URLs so redirect dedup ignores them', () => {
    expect(isLoginOrConsentBounceUrl('https://www.instagram.com/accounts/login/?next=/reel/123')).toBe(true);
    expect(isLoginOrConsentBounceUrl('https://consent.youtube.com/m?continue=https://youtube.com')).toBe(true);
    expect(isLoginOrConsentBounceUrl('https://consent.google.com/ml')).toBe(true);
    expect(isLoginOrConsentBounceUrl('https://x.com/i/flow/login?redirect_after_login=%2Ffoo')).toBe(true);
    expect(isLoginOrConsentBounceUrl('https://example.com/blog/login-security-best-practices')).toBe(false);
    expect(isLoginOrConsentBounceUrl('https://resources.anthropic.com/building-effective-ai-agents')).toBe(false);
  });
});

describe('Stage 0 SSRF IPv4/IPv6/CIDR blocking', () => {
  it('blocks all private, loopback, link-local, Tailscale CGNAT, multicast, and reserved IPv4 ranges', () => {
    const blocked = [
      '0.0.0.0',
      '0.255.255.255',
      '10.0.0.1',
      '10.255.255.255',
      '100.64.0.0',
      '100.100.100.100',
      '100.127.255.255',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.0.1',
      '192.168.255.255',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
    ];
    for (const ip of blocked) {
      expect(isBlockedIpv4(ip), `expected ${ip} blocked`).toBe(true);
      expect(isBlockedIp(ip), `expected ${ip} blocked`).toBe(true);
    }

    const allowed = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '100.63.255.255',
      '100.128.0.0',
      '172.15.255.255',
      '172.32.0.1',
      '192.167.1.1',
      '192.169.1.1',
    ];
    for (const ip of allowed) {
      expect(isBlockedIpv4(ip), `expected ${ip} allowed`).toBe(false);
      expect(isBlockedIp(ip), `expected ${ip} allowed`).toBe(false);
    }
  });

  it('blocks loopback, unspecified, link-local, ULA, multicast, and IPv4-mapped IPv6 addresses in compressed or expanded forms', () => {
    const blocked = [
      '::',
      '::1',
      '0:0:0:0:0:0:0:1',
      '0000:0000:0000:0000:0000:0000:0000:0000',
      'fe80::1',
      'febf:ffff::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fdff:ffff::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:100.64.1.5',
      '::ffff:7f00:1',
      '::ffff:6440:0001',
      '0:0:0:0:0:ffff:192.168.1.1',
      '0:0:0:0:0:ffff:c0a8:0101',
    ];
    for (const ip of blocked) {
      expect(isBlockedIp(ip), `expected ${ip} blocked`).toBe(true);
    }

    const allowed = [
      '2606:2800:220:1:248:1893:25c8:1946',
      '2001:4860:4860::8888',
      'fbff::1',
      'fe00::1',
      '::ffff:93.184.216.34',
      '::ffff:5db8:d822',
    ];
    for (const ip of allowed) {
      expect(isBlockedIp(ip), `expected ${ip} allowed`).toBe(false);
    }
  });

  it('rejects non-http(s) protocols and .localhost / .local / .internal hostnames before DNS', async () => {
    let dnsCalled = false;
    const dnsLookup = async () => {
      dnsCalled = true;
      return [{ address: '93.184.216.34', family: 4 }];
    };

    for (const url of [
      'file:///etc/passwd',
      'ftp://example.com/file',
      'http://localhost:8080/api',
      'http://app.localhost/admin',
      'http://printer.local/status',
      'http://metadata.google.internal/computeMetadata/v1/',
    ]) {
      const res = await assertSafeUrl(url, dnsLookup);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.isSsrf).toBe(true);
    }
    expect(dnsCalled).toBe(false);
  });
});
