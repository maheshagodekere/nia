# Multi-Stage URL Extraction Architecture Research

_Research for [maheshagodekere/nia#3](https://github.com/maheshagodekere/nia/issues/3) — informing Nia's **Bookmark** **Capability** and stack selection ([#8](https://github.com/maheshagodekere/nia/issues/8))._

---

## Executive Summary & Recommended Multi-Stage Architecture

Nia runs on a **single-user, CPU-only dedicated Ubuntu PC** (residential ISP) and enforces a strict **No-Denial URL Policy**: a **Capture** must **never** reject or drop a submitted URL because a target is paywalled, login-gated, JS-heavy, or rate-limited. Every submitted URL must resolve to a persisted **Bookmark** with transparent extraction completeness (`full`, `partial`, or `metadata_only`) and always incorporate any user-provided Telegram message text as first-class context.

Because single-user Capture volume is low (tens of URLs/day rather than thousands/minute), **extraction quality, graceful degradation, and zero idle browser overhead** matter far more than raw crawl throughput.

### Recommended 4-Stage Capture Waterfall

```text
Submitted URL (+ optional Telegram message text)
  │
  ▼
Stage 0: Normalize & Guard
  - Canonicalize URL, strip tracking params, block private/loopback SSRF IPs.
  - Route by host/URL pattern to platform-specific extractor or generic web pipeline.
  │
  ▼
Stage 1: Platform-Specific Lightweight Extractors (No Browser, <50 MB RAM, <2 s)
  - x.com / twitter.com  ──► FxEmbed JSON API / Syndication CDN ──► X public oEmbed
  - youtube.com / youtu.be ─► youtube-transcript-api / yt-dlp (metadata+subs) ──► YouTube oEmbed / Data API v3
  - instagram.com        ──► Public HTML OpenGraph + Tokenless Meta oEmbed
  - medium.com           ──► Fast HTTP + JSON-LD/OG + paywall detector (fallback to Stage 3 if Cloudflare JS challenge)
  │
  ▼
Stage 2: Fast Generic HTML Extraction (No Browser, <50 MB RAM, <1 s)
  - Fetch HTML with browser-like headers, timeouts, and size cap (e.g., 10 MB).
  - Extract OpenGraph + JSON-LD + main content via Trafilatura (Python) or Defuddle + linkedom (TS/Node).
  - Detect failure triggers: empty/short body (<200 chars), SPA shell (<div id="root">), or bot interstitial.
  │
  ▼
Stage 3: Resource-Bounded Headless Chromium Fallback (On-Demand Playwright)
  - Only triggered when Stage 2 hits a JS-rendered SPA shell or soft JS gate (never for known hard login walls like Instagram).
  - Lazy-launch Chromium with idle shutdown (0 MB idle RAM), max concurrency = 1–2 via semaphore,
    isolated BrowserContext per Capture, block images/fonts/media, 15–20 s timeout, recycle browser every ~50 Captures.
  - Re-run Stage 2 extractor on rendered DOM.
  │
  ▼
Stage 4: Guaranteed No-Denial Degradation (Never Fails)
  - Persist Bookmark using best available signal:
    public preview/excerpt + OpenGraph/oEmbed metadata + URL structure + user's Telegram message text.
  - Set completeness explicitly (`full`, `partial`, or `metadata_only`) plus structured `extraction_note`
    (e.g., `paywalled`, `login_wall`, `no_captions`, `thread_unexpanded`).
```

### Summary Matrix Across Target URL Classes

| URL Class | Primary Extractor | Secondary Fallback | Guaranteed No-Denial Floor | Typical Completeness | Browser Needed? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **x.com (Twitter)** | FxEmbed API (`api.fxtwitter.com`) or Syndication CDN (`cdn.syndication.twimg.com`) | Official X oEmbed (`publish.x.com/oembed`) | Handle + status ID from URL + Telegram note | `full` (single post / FxEmbed thread); `partial` (unexpanded thread / media-only); `metadata_only` (protected/NSFW) | No |
| **YouTube** | `yt-dlp --skip-download --dump-json` + captions (`youtube-transcript-api` or `yt-dlp --write-auto-subs`) | YouTube oEmbed (`youtube.com/oembed`) / Data API v3 (`videos.list`, 1 unit) | Title + channel + description + chapters + Telegram note | `full` (with transcript); `partial` (no captions, metadata+description only) | No |
| **Medium** | Fast HTTP + Defuddle/Trafilatura + JSON-LD (`isAccessibleForFree`) paywall detector | On-demand Playwright (only if Cloudflare JS challenge blocks HTTP) + public RSS preview | Title + author + subtitle + public preview paragraphs + Telegram note | `full` (unmetered story); `partial` (member-only paywall cleanly detected) | Rarely (Cloudflare challenge only) |
| **Instagram** | Public HTML OpenGraph (`og:title`, `og:description`, `og:image`) | Tokenless Meta oEmbed (`graph.facebook.com/instagram_oembed`) | Shortcode + post/reel type + embed HTML + Telegram note | `partial` (caption via OG) or `metadata_only` (login wall / embed disabled) | No (triggers login wall) |
| **Standard & JS-Heavy Web** | Fast HTTP + Trafilatura / Defuddle (`linkedom`) / Readability | On-demand Playwright + Chromium -> re-extract DOM | OpenGraph/JSON-LD title & description + Telegram note | `full` (article extracted); `partial` / `metadata_only` (paywall or hard WAF) | Only on SPA / JS-rendered pages |

---

## 1. x.com (Twitter) Posts & Threads

### Official Endpoints & Constraints
1. **X Public oEmbed API (`https://publish.x.com/oembed` / `https://publish.twitter.com/oembed`)**
   - **Auth & Cost:** Completely free and requires **no API key or OAuth token** ([X oEmbed API Docs](https://developer.x.com/en/docs/x-for-websites/oembed-api)). Requests to `publish.twitter.com/oembed` remain supported and redirect/resolve similarly to `publish.x.com/oembed`.
   - **Rate Limits:** Not subject to X API v2 developer-console per-window quotas; relies on standard edge/WAF IP throttling, so responses should be cached locally per status ID.
   - **Payload Limitations:** Returns JSON containing `author_name`, `author_url`, and an `html` `<blockquote>` snippet with the focal post's text. It does **not** return structured media arrays, quote-tweet bodies, engagement metrics, or multi-post thread expansions.
2. **Official X API v2**
   - **Pricing Reality:** X discontinued its legacy Free read tier and transitioned to a **pay-per-use prepaid credit model** (retiring legacy Basic/Pro monthly subscriptions for new apps; capped at 3M post reads/month before Enterprise) ([X API Pricing](https://developer.x.com/en/products/x-api)).
   - **Unit Costs:** Standard post reads are **$0.005 per post returned** ($5 per 1,000 posts), deduplicated once per UTC day per unique resource; owned reads cost $0.001/resource.
   - **Fit for Nia:** For a single user saving ~20–50 X posts/month, $0.005/post would cost pennies, making X API v2 a viable *optional* paid escape hatch later—but it adds developer-account setup friction and is unnecessary as the default Stage 1 path.

### Unofficial Syndication & Community JSON APIs
1. **Twitter Syndication CDN (`https://cdn.syndication.twimg.com/tweet-result`)**
   - Documented in open-source production code in Vercel's [`react-tweet`](https://github.com/vercel/react-tweet/blob/main/packages/react-tweet/src/api/fetch-tweet.ts).
   - Accepts `id`, `lang`, `features`, and a deterministic `token` computed directly from the numeric Tweet ID (`((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '')`).
   - **Capabilities & Limits:** Returns rich unauthenticated JSON (full post text including long-form note tweets, author metadata, photos/videos, and quoted post context) without an API key. However, it returns only a **single focal post** (no thread unrolling) and applies IP-based rate limits if called heavily without caching.
2. **FxEmbed / FxTwitter (`https://api.fxtwitter.com`) & BetterTwitFix / vxTwitter (`https://api.vxtwitter.com`)**
   - **FxEmbed** (formerly FixTweet, repo [`FxEmbed/FxEmbed`](https://github.com/FxEmbed/FxEmbed) and [Wiki](https://github.com/FxEmbed/FxEmbed/wiki)) exposes a free, unauthenticated JSON REST API (`GET https://api.fxtwitter.com/:screen_name?/status/:id`) asking callers to pass a descriptive `User-Agent` header.
   - Returns structured JSON including full text, author metadata, `media` (photos/videos), nested `quote` objects, and external link/article card metadata. Its v2 API surface (`/2/`) also adds dedicated `thread` (author chain) and `conversation` routing.
   - **BetterTwitFix / vxTwitter** ([`dylanpdx/BetterTwitFix`](https://github.com/dylanpdx/BetterTwitFix)) offers a similar free JSON endpoint (`GET https://api.vxtwitter.com/:screen_name/status/:id`) with nested quote-tweet and media support.
   - **Operational Risk:** Both are community-run third-party services whose upstream X access can break or throttle without SLA. Nia should treat FxEmbed as a **best-effort primary** (especially for threads/quotes) and **always fall back** to Syndication CDN -> official X oEmbed.

### Threads, X Articles, and Auth-Gated Degradation
- **Threads:** If FxEmbed thread resolution succeeds, concatenate the author's contiguous self-reply chain and mark `full`. If only the focal tweet is retrieved (e.g., via Syndication or oEmbed) and the post indicates a thread (`1/`, `🧵`, or `in_reply_to_status_id`), persist the focal post and mark `partial` (`thread_unexpanded`).
- **Protected / Age-Gated / Deleted Posts:** All unauthenticated endpoints fail or return empty payloads for locked/NSFW posts. Under the No-Denial URL Policy, Capture degrades to `metadata_only` using the parsed `@handle` + `status_id` from the URL plus any Telegram message text.

---

## 2. YouTube Videos

### Primary Transcript & Metadata Extractors
1. **`youtube-transcript-api`** ([`jdepoix/youtube-transcript-api`](https://github.com/jdepoix/youtube-transcript-api))
   - Pure-Python library that retrieves manual and auto-generated YouTube captions directly without a headless browser or YouTube API key.
   - **IP Blocking Reality:** The repository explicitly documents `RequestBlocked` / `IpBlocked` errors triggered primarily on **cloud/datacenter IP ranges** (AWS, GCP, Azure, Hetzner) or bursty request patterns, recommending rotating residential proxies for cloud deployments.
2. **`yt-dlp`** ([`yt-dlp/yt-dlp`](https://github.com/yt-dlp/yt-dlp))
   - Single tool capable of pulling complete video metadata (`--skip-download --dump-json`: title, channel, description, chapters, duration, upload date, tags, thumbnail) AND subtitle tracks (`--write-subs --write-auto-subs --sub-format vtt/json3 --skip-download`).
   - **Bot Checks & PO Tokens:** The [`yt-dlp` PO Token Guide](https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide) documents `"Sign in to confirm you're not a bot"` blocks and Proof-of-Origin (`po_token`) requirements for certain clients (`web`, `mweb`, `web_safari`), which can affect formats and `subs` on flagged IPs.
   - **Home Residential IP Advantage:** Running on a **dedicated Ubuntu PC on a residential ISP** at single-user frequency is a major advantage—home residential IPs avoid cloud/datacenter IP blacklists that routinely trip bot checks. Operational best practices:
     - Cache fetched metadata and transcripts by `video_id` so the same video is never fetched twice.
     - Keep `yt-dlp` updated regularly (`yt-dlp -U` or scheduled package updates), as YouTube player changes break older builds.
     - Avoid exporting personal Google account cookies (`--cookies-from-browser`) by default; `yt-dlp` maintainers warn that automated requests with personal cookies carry account/cookie-ban risk if throttled. If anonymous PO Token challenges ever emerge on the residential IP, prefer a local headless PO Token provider plugin (`bgutil-ytdlp-pot-provider`) before touching cookies.

### Official Fallbacks (Zero-Risk Metadata)
1. **YouTube oEmbed (`https://www.youtube.com/oembed?url=<url>&format=json`)**
   - Unauthenticated, fast, and reliable. Returns `title`, `author_name`, `author_url`, `thumbnail_url`, `width`, `height`, and embed `html` ([oEmbed Spec](https://oembed.com/)). Note that upcoming/unarchived live streams may omit optional fields like `title` or `thumbnail_url`.
2. **YouTube Data API v3 (`videos.list` vs. `captions.download`)**
   - Free default quota is **10,000 units/day**; `videos.list` costs **1 unit** and accepts an API key for public video title, full description, tags, duration, and channel ([YouTube Data API v3 Docs](https://developers.google.com/youtube/v3/docs/videos/list)).
   - **Crucial Constraint on Captions:** [`captions.download`](https://developers.google.com/youtube/v3/docs/captions/download) (50 units) strictly requires **OAuth 2.0** (`youtube.force-ssl` / `youtubepartner`) and **video ownership or content-partner authorization**—it **cannot** download captions for arbitrary third-party videos. Therefore, the official API is a reliable metadata fallback only, not a transcript source.

### Handling Videos Without Captions
- **v1 Default (Recommended):** When `youtube-transcript-api` and `yt-dlp` report no manual or auto-generated subtitles (music videos, freshly uploaded videos, or captions disabled by creator), degrade gracefully to `partial` (`no_captions`) using title + full description + chapter titles + channel name + user's Telegram note. For most bookmarked videos, title + chapters + description + user note already produces a useful Bookmark summary and Tags.
- **Optional Future Local ASR Fallback (CPU-Only Feasibility):** If v2 wants transcripts for uncaptioned videos, [`SYSTRAN/faster-whisper`](https://github.com/SYSTRAN/faster-whisper) with `compute_type="int8"` and `vad_filter=True` is viable on a modern multi-core Ubuntu CPU. Official `faster-whisper` CPU benchmarks (13-minute audio, `beam_size=5`, `int8`):
  - `small` (`int8`): **1m 42s** (~7.6x realtime, **~1.48 GB RAM**) vs. `fp32` 2m 37s (~2.26 GB RAM).
  - `base` / `tiny` (`int8`): ~45–55s / ~20–30s (~14x–30x realtime, ~300–800 MB RAM).
  - **Recommendation:** Do **not** include local Whisper in v1 (avoids audio downloads, ffmpeg/model weights, and long CPU contention on 2-hour podcasts); reserve as an opt-in async fallback capped to short clips (e.g., <=15 min).

---

## 3. Medium Articles (Including Member-Only / Paywalled Previews)

### Paywall & Bot-Protection Realities
1. **RSS Feeds Do Not Expose Full Member-Only Stories:** According to the [Medium Help Center on RSS feeds](https://help.medium.com/hc/en-us/articles/214874118-Using-RSS-feeds-of-profiles-publications-and-topics) and [metered paywall documentation](https://help.medium.com/hc/en-us/articles/360018815633), member-only stories behind the paywall are **not** served in full via RSS (`medium.com/feed/@username` or publication feeds)—only metadata and a truncated preview/abstract are exposed. Free/unmetered stories can be read via public HTML or RSS.
2. **Cloudflare WAF / Bot Management:** Medium sits behind Cloudflare, which applies TLS/HTTP2 fingerprinting and JavaScript challenges (Turnstile/managed challenges) to automated HTTP clients—especially on datacenter IPs. From a residential Ubuntu IP, standard HTTP requests with realistic headers succeed more often, but may still occasionally receive HTTP 403 or a Cloudflare challenge HTML page.

### Cleanly Detecting Member-Only Truncation (Without Bypassing Paywalls)
Under the No-Denial URL Policy, Nia must **not** attempt brittle paywall-bypass hacks, and must **never** misclassify a truncated paywall teaser (or a Cloudflare challenge screen) as a `full` article. Use a deterministic multi-signal paywall & challenge detector:

1. **Reject Cloudflare / Bot Interstitials First:** Check HTTP status (`403`/`503`) and HTML markers (`Just a moment...`, `cf-challenge`, `challenges.cloudflare.com`). If detected on Stage 2 HTTP fetch, escalate once to Stage 3 (on-demand Playwright on residential IP) to obtain the legitimate public preview page; if still blocked, degrade to Stage 4 (RSS feed lookup if author/pub slug is in URL, or URL slug + Telegram note, marked `metadata_only`).
2. **Parse Schema.org JSON-LD (`isAccessibleForFree`):** Per [Google Search Central's Paywalled Content Structured Data spec](https://developers.google.com/search/docs/appearance/structured-data/paywalled-content), subscription publishers declare paywalled articles in JSON-LD (`NewsArticle` / `Article`) with `"isAccessibleForFree": false` (and often `hasPart.cssSelector`). Check both boolean `false` and string `"False"` / `"false"`.
3. **Check Medium-Specific DOM & Meta Signals:**
   - Presence of paywall containers/copy (e.g., `meteredContent` class, `"Member-only story"`, `"Read the rest of this story with a free account"`).
   - **Reading-time vs. Extracted-length sanity check:** Medium exposes reading time in `<meta name="twitter:data1" content="7 min read">`. If declared reading time is >=3 min (~600+ words expected) but extracted text is <250 words, flag as `partial` (`paywalled_or_truncated`).
4. **Persist Public Preview Transparently:** Save the title, author, publication, subtitle (`og:description`), reading time, and the visible public opening paragraphs, marking `completeness: partial` with `extraction_note: "paywalled"`.

---

## 4. Instagram Posts & Reels

### Official Meta oEmbed Read API (Tokenless Update & Field Removals)
Per [Meta for Developers — Instagram oEmbed](https://developers.facebook.com/docs/instagram-platform/oembed) and [Meta oEmbed Read Feature Reference](https://developers.facebook.com/docs/features-reference/oembed-read/):
- **Tokenless Access Enabled:** Meta lifted the mandatory access token and App Review requirement for basic oEmbed usage. Calling `GET https://graph.facebook.com/instagram_oembed?url=<post-or-reel-url>` without an access token is supported at up to **1,000 requests/hour** per endpoint (App Review + Business Verification + access token are only required for up to 5M requests/day).
- **Supported URL Shapes:** Single/carousel posts (`/p/{shortcode}/`), Reels (`/reel/{shortcode}/`), and profiles (`/{username}`). Private, age-restricted, inactive, or embed-disabled posts are rejected.
- **Critical Limitation — Metadata Fields Removed:** Meta **deprecated and removed** `author_name`, `author_url`, `thumbnail_url`, `thumbnail_width`, and `thumbnail_height` from `instagram_oembed` responses. The endpoint now returns only core structural fields (`version`, `provider_name`, `provider_url`, `type`, `width`, `html`). It does **not** return structured caption text in a dedicated JSON field.

### Login-Wall Realities & Cookie-Scraping Hazards
- **Aggressive Login Walls:** Direct unauthenticated requests to Instagram post/reel pages frequently encounter HTTP 302 redirects to `/accounts/login/`, stripped HTML shells without hydrated JSON, or per-IP rate limits.
- **`yt-dlp` Instagram Limitations:** Tracked extensively in [`yt-dlp/yt-dlp` issues](https://github.com/yt-dlp/yt-dlp/issues), anonymous Instagram extraction routinely fails with `Requested content is not available, rate-limit reached or login required`. Working around it requires exporting authenticated browser cookies (`sessionid`, `ds_user_id`, `csrftoken`), which expire frequently and risk temporary locks or bans on the user's Instagram account.
- **Headless Browsers Do Not Solve Login Walls:** Launching Playwright/Chromium unauthenticated against Instagram still lands on the login gate while wasting CPU/RAM—**do not escalate Instagram URLs to Stage 3 Playwright**.

### What Is Realistically Extractable Without Fragile Cookie Scraping
1. **Stage 1a — Public HTML OpenGraph Tags:** From a residential IP at low single-user volume, a lightweight HTTP GET with a clean User-Agent sometimes receives public link-preview `<meta>` tags (`og:title`, `og:description` — which often includes the author handle and post caption — and `og:image`). Parse these opportunistically when present, and verify the response is not a login redirect (`<title>Login • Instagram</title>`).
2. **Stage 1b — Tokenless `instagram_oembed`:** Confirms the post/reel is public and embeddable, returns `type` (`rich` vs `video`) and `html` embed snippet (usable in the Tag Dashboard).
3. **Stage 4 — Guaranteed No-Denial Floor:** Extract URL metadata (post vs. reel, shortcode, username if present in URL) and combine with the user's Telegram message text. Mark `partial` when caption was retrieved via `og:description`, or `metadata_only` (`login_wall`) when only embed/URL/user note is available.
4. **UX Recommendation for Nia's Bookmark Capability:** Because Instagram Reels are video-first and rarely expose transcripts without authenticated scraping, Nia should preserve any caption/commentary the user sends alongside the URL in Telegram (e.g., `"great mobility routine https://instagram.com/reel/..."`) and surface `metadata_only` clearly in the Tag Dashboard so the user can refine the Bookmark or Tags later.

---

## 5. Standard & JS-Heavy Web Articles / Blogs

### Stage 2: Fast HTML Content Extractors (Zero Browser)

| Extractor | Language | Benchmark / Design Profile | Strengths for Nia | Caveats |
| :--- | :--- | :--- | :--- | :--- |
| **Trafilatura** ([`adbar/trafilatura`](https://github.com/adbar/trafilatura), [Eval Docs](https://trafilatura.readthedocs.io/en/latest/evaluation.html)) | Python (Go port: `go-trafilatura`) | **F1 ~0.93–0.95+** (Precision ~0.93, Recall ~0.97–0.98) on article extraction benchmarks | Cascading heuristics + fallback extractors; native metadata extraction (JSON-LD, OG, author, date, site); outputs clean Markdown, text, or JSON | Python-native (Go port exists, TS ports are third-party) |
| **Defuddle** ([`kepano/defuddle`](https://github.com/kepano/defuddle)) | TypeScript / JS (`defuddle/node`) | Built for Obsidian Web Clipper as a forgiving modern alternative to Readability | First-class **Markdown** output; preserves code blocks, math/LaTeX, footnotes, and callouts; extracts schema.org metadata; pairs cleanly with lightweight `linkedom` in Node.js | Newer than Readability/Trafilatura; slightly more permissive (higher recall, occasionally retains minor peripheral blocks) |
| **Mozilla Readability** ([`mozilla/readability`](https://github.com/mozilla/readability)) | JS (ports in Python & Go) | **F1 ~0.92–0.94+** on news/articles (Precision ~0.91, Recall ~0.98); powers Firefox Reader View | Battle-tested, predictable on traditional articles/blogs | Slow upstream maintenance; outputs HTML (requires separate HTML-to-Markdown converter like Turndown); can strip non-standard layouts/code blocks |

*Note on non-article pages:* Across all three extractors, F1 scores drop on non-article layouts (SPAs, documentation portals, GitHub repos, landing pages, forums). Combining the main-content extractor with **OpenGraph + JSON-LD** metadata ensures strong fallback titles and descriptions even on non-prose pages.

### Hosted / Self-Hosted Reader APIs (Jina Reader & Firecrawl)
- **Jina Reader (`r.jina.ai`, [`jina-ai/reader`](https://github.com/jina-ai/reader)):**
  - *Hosted API:* Free keyless usage capped at **20 RPM** per IP; free API key raises cap to **500 RPM** (with 10M free initial tokens) ([Jina Reader](https://jina.ai/reader)).
  - *Self-hosted (`oss` branch):* Runs statelessly in Docker with ~1–2 GB RAM baseline (lightweight when using curl-impersonate, scaling up when Puppeteer renders JS pages).
  - *Tradeoff:* Sending every personal Bookmark URL to a hosted third-party API creates privacy and availability dependencies; self-hosting `jina-ai/reader` duplicates what a thin local HTTP + extractor + on-demand Playwright pipeline already does with less overhead.
- **Firecrawl ([`firecrawl/firecrawl`](https://github.com/firecrawl/firecrawl)):**
  - *Self-hosted footprint:* Multi-container Docker Compose stack (API, workers, Playwright service, Redis, RabbitMQ, PostgreSQL) requiring **~2.5 GB+ idle RAM** and **4–8 GB+ active RAM** with heavy CPU spikes (built-in overload protection rejects jobs above 80–90% host CPU/RAM).
  - *Verdict:* **Overkill** for a single-user CPU-only Ubuntu PC. Do not self-host Firecrawl for Nia v1.

### Stage 3: Headless Browser Fallback (Playwright + Chromium on CPU-Only Ubuntu)
Escalate from Stage 2 to Playwright + Headless Chromium **only** when fast HTTP extraction detects a JS-rendered shell (e.g., extracted body <200 chars alongside `<script>` SPA roots like `__NEXT_DATA__`, `#root`, `#app`, `<noscript>You need to enable JavaScript</noscript>`, or a soft Cloudflare JS challenge).

**Resource Profile & Mandatory Guardrails** ([Playwright Docker Docs](https://playwright.dev/docs/docker), [Browser Contexts](https://playwright.dev/docs/browser-contexts)):
- **Memory & CPU Footprint:** Chromium is multi-process (browser + network + renderer + utility processes), typically consuming **~150–400 MB RAM** per active page and spiking CPU during JS hydration/layout.
- **Zero Idle Footprint (Lazy Launch + Idle Shutdown):** Because single-user Captures are bursty and infrequent, launch Chromium lazily on the first Stage 3 request and automatically `browser.close()` after an idle timeout (e.g., 2–5 minutes). Steady-state RAM usage is **0 MB**.
- **Reuse Browser, Isolate `BrowserContext`:** While warm, reuse a single `Browser` instance and create a fresh `BrowserContext` per Capture, always closing it in `try/finally`. Recycle the entire `Browser` process after ~50 Captures to prevent long-lived renderer/cache leaks.
- **Hard Concurrency Cap & Resource Blocking:**
  - Cap concurrent Playwright Captures to **1 (max 2)** via an in-process semaphore/queue so Chromium never starves the CPU or LLM/database services on the Ubuntu PC.
  - Abort unnecessary requests via `page.route` (`resourceType` in `['image', 'media', 'font', 'stylesheet']` — keep `stylesheet` only if layout visibility checks are needed) to cut CPU time and bandwidth dramatically.
  - Enforce hard `goto` timeout (15–20 s) with `waitUntil: 'domcontentloaded'` plus a short bounded settle wait (e.g., 1–2 s or `networkidle` with a 5 s ceiling) — never block indefinitely on analytics/polling scripts.
- **Linux / Docker Caveats:** If running inside Docker on Ubuntu, **always pass `--ipc=host`** (or enlarge `/dev/shm`), because Docker's default 64 MB `/dev/shm` causes Chromium renderer crashes and CPU thrashing. Use official `glibc`-based Ubuntu/Debian Playwright images (`mcr.microsoft.com/playwright`), never Alpine/`musl`.

---

## 6. Ecosystem Comparison: TypeScript/Node vs. Python vs. Go

Evaluating how well each runtime supports this multi-stage Capture pipeline natively (or with a clean `yt-dlp` subprocess) on a CPU-only Ubuntu PC to inform stack grilling ([#8](https://github.com/maheshagodekere/nia/issues/8)):

| Dimension | TypeScript / Node.js | Python | Go |
| :--- | :--- | :--- | :--- |
| **Fast HTML + Markdown Extraction** | **Strong:** [`defuddle/node`](https://github.com/kepano/defuddle) + `linkedom` (excellent Markdown/code/math preservation), [`@mozilla/readability`](https://github.com/mozilla/readability) | **Strongest:** [`trafilatura`](https://github.com/adbar/trafilatura) (top benchmark F1, built-in metadata + Markdown), `readability-lxml` | **Good:** [`go-trafilatura`](https://github.com/markusmobius/go-trafilatura), [`readeck/go-readability/v2`](https://codeberg.org/readeck/go-readability) (`go-shiori/go-readability` is deprecated) |
| **Structured Metadata (OG / JSON-LD / oEmbed)** | Mature (`metascraper`, `open-graph-scraper`, `linkedom` JSON-LD query) | Mature (`extruct`, `trafilatura.extract_metadata`, `beautifulsoup4`) | Adequate (`go-trafilatura` metadata, `goquery` + stdlib `encoding/json`) |
| **YouTube (Metadata + Captions)** | Subprocess `yt-dlp` (or `youtubei.js` — higher breakage risk than `yt-dlp`) | **Native:** `yt-dlp` importable directly as Python library + `youtube-transcript-api` | Subprocess `yt-dlp` |
| **Headless Browser Fallback** | **First-party:** Official `playwright` (Node is Playwright's native runtime) | **First-party:** Official `playwright` Python SDK (wraps Node driver) | **Community / Native CDP:** [`playwright-go`](https://github.com/playwright-community/playwright-go) (wraps Node driver), or pure-Go `chromedp` / `go-rod/rod` |
| **Subprocess Ergonomics (`yt-dlp`)** | Clean (`execFile` with timeout, JSON stdout, independent `yt-dlp` updates) | Optional (native import, or subprocess for crash/memory isolation) | Very clean (`os/exec` with `context.WithTimeout`) |
| **Idle RAM (Excluding Chromium)** | ~50–100 MB (Node/Bun process) | ~40–90 MB (async worker) | **Lowest:** ~15–30 MB single static binary |
| **Full-Stack Cohesion w/ Tag Dashboard** | **Highest** if Tag Dashboard is also TS/React/Next/Svelte (shared types) | Separate frontend build (or server-rendered Jinja/HTMX) | Separate frontend build (or server-rendered Templ/HTMX) |

### Key Takeaways for Stack Selection (#8)
1. **Python** offers the most complete **zero-subprocess** extraction ecosystem (`trafilatura` + `yt-dlp` + `youtube-transcript-api` + official `playwright`), with benchmark-leading article extraction and immediate access to local ML tooling (`faster-whisper`) if ever added in v2.
2. **TypeScript / Node.js** is nearly on par for web extraction thanks to **`defuddle/node` + `linkedom`** (arguably better Markdown preservation for developer/technical blogs than Readability) and **native first-party Playwright**. Its only gap—YouTube transcripts—is cleanly solved by shelling out to the `yt-dlp` CLI (`yt-dlp --skip-download --dump-json ...`), which is actually an operational advantage because `yt-dlp` can be upgraded independently (`yt-dlp -U`) and hard-killed on timeout without risking the main process.
3. **Go** wins on raw idle RAM and deployment simplicity (`go-trafilatura` + `readeck/go-readability/v2` + `chromedp`/`rod` + `yt-dlp` subprocess), but lacks a native Defuddle equivalent and official Playwright support. Because a single-user Capture worker processes low volume and Chromium dominates peak RAM anyway, Go's lower baseline RAM is less decisive than extractor fidelity and development velocity.

---

## Primary Sources

- **X / Twitter**
  - X Developer Platform — oEmbed API: https://developer.x.com/en/docs/x-for-websites/oembed-api
  - X Developer Platform — X API Products & Pricing: https://developer.x.com/en/products/x-api
  - Vercel `react-tweet` — Syndication API implementation (`fetch-tweet.ts`): https://github.com/vercel/react-tweet/blob/main/packages/react-tweet/src/api/fetch-tweet.ts
  - FxEmbed / FxTwitter repository & API Wiki: https://github.com/FxEmbed/FxEmbed and https://github.com/FxEmbed/FxEmbed/wiki
  - BetterTwitFix / vxTwitter repository: https://github.com/dylanpdx/BetterTwitFix
- **YouTube**
  - `youtube-transcript-api` repository (IP blocking & proxy docs): https://github.com/jdepoix/youtube-transcript-api
  - `yt-dlp` repository & PO Token Guide: https://github.com/yt-dlp/yt-dlp and https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide
  - YouTube Data API v3 — `videos.list`: https://developers.google.com/youtube/v3/docs/videos/list
  - YouTube Data API v3 — `captions.download` (OAuth & owner requirements): https://developers.google.com/youtube/v3/docs/captions/download
  - oEmbed Specification: https://oembed.com/
  - `SYSTRAN/faster-whisper` repository & CPU `int8` benchmarks: https://github.com/SYSTRAN/faster-whisper
- **Medium & Paywalled Content**
  - Medium Help Center — RSS feeds: https://help.medium.com/hc/en-us/articles/214874118-Using-RSS-feeds-of-profiles-publications-and-topics
  - Google Search Central — Subscription & Paywalled Content Structured Data (`isAccessibleForFree`, `cssSelector`): https://developers.google.com/search/docs/appearance/structured-data/paywalled-content
- **Instagram**
  - Meta for Developers — Instagram oEmbed (tokenless access, supported URLs, field deprecations): https://developers.facebook.com/docs/instagram-platform/oembed
  - Meta for Developers — Meta oEmbed Read Feature Reference: https://developers.facebook.com/docs/features-reference/oembed-read/
  - `yt-dlp` Instagram extractor issues (login/rate-limit constraints): https://github.com/yt-dlp/yt-dlp/issues
- **Generic & JS-Heavy Web Extraction / Ecosystems**
  - Trafilatura repository & evaluation benchmarks: https://github.com/adbar/trafilatura and https://trafilatura.readthedocs.io/en/latest/evaluation.html
  - Defuddle repository (`defuddle/node` + `linkedom`/`jsdom`): https://github.com/kepano/defuddle
  - Mozilla Readability repository: https://github.com/mozilla/readability
  - Jina Reader repository & hosted API limits: https://github.com/jina-ai/reader and https://jina.ai/reader
  - Firecrawl repository & self-hosting architecture: https://github.com/firecrawl/firecrawl
  - Playwright Docker (`--ipc=host`, official images) & Browser Contexts docs: https://playwright.dev/docs/docker and https://playwright.dev/docs/browser-contexts
  - Go extractors & automation: https://github.com/markusmobius/go-trafilatura, https://codeberg.org/readeck/go-readability, https://github.com/go-shiori/go-readability, https://github.com/playwright-community/playwright-go
