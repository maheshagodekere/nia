# Throwaway Prototype: URL Extraction Waterfall Spike

> **THROWAWAY PRIMARY SOURCE — NEVER MERGE TO `main`.**
> Created for [Prototype: Validate URL extraction waterfall against the 11 sample URLs](https://github.com/maheshagodekere/nia/issues/14).

## Question Answered

Do Nia's provisional Stage 1/2/3 URL extractors and paywall/login-wall/SPA detectors (ADR-0002) work in practice against the 11 real-world URLs in `docs/fixtures/sample-urls.json`?

## How to Run

Requires Node.js 24+ (native TypeScript execution), `yt-dlp` on `PATH`, and a local Chromium or Google Chrome binary (auto-detected from Playwright's cache or `/Applications/Google Chrome.app`).

```bash
cd prototypes/url-extraction-spike
npm install
npm run spike
```

## Key Empirical Verdict

- **x.com:** FxEmbed (`api.fxtwitter.com`) + X oEmbed passed; Syndication CDN returned `403 Forbidden` → dropped.
- **YouTube:** `yt-dlp` passed in 3.2–4.0 s without cookies, **provided `--no-simulate` is passed alongside `--dump-single-json`**, VTT timestamps/rolling duplicates are stripped (~9.4x reduction, fitting under 100k chars), and manual `en` captions are prioritized over auto-generated `en-orig`.
- **Medium (`medium.com` & `*.medium.com`):** Fast HTTP hit Cloudflare `403` on 100% of samples; Stage 3 lazy Playwright cleared both in 4.7–5.7 s and accurately separated `Full` vs. `Partial (paywalled)` via all 4 paywall signals; Medium RSS is an emergency fallback only (latest ~10 posts).
- **Instagram (`/reel/`):** Tokenless `instagram_oembed` returned an empty shell (`author=null`, `title=null`) and legacy `/oembed` returned HTML → dropped. Public HTML with a link-preview UA (`facebookexternalhit/1.1`) returned creator + caption OG tags on both Reels (~1.2 s, no cookies/Playwright), upgrading public Reels to `Partial (preview_only)` while retaining Stage 4 `Metadata-Only (login_wall)` + verbatim `userNote`.
- **GitHub & Web/Feed:** GitHub REST API + raw README (with Stage 2 HTML fallback) and Stage 2 HTTP + `defuddle/node` (`useAsync: false`, empty-body `linkedom` guard) extracted cleanly with zero Playwright over-triggering.
