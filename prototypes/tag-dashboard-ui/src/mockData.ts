// THROWAWAY PROTOTYPE (Issue #7) — Seed 10 and Seed 100 mock Bookmarks + Failed Captures.
// Showcases Full, Partial, and Metadata-Only Extraction Completeness, verbatim userNote, and realistic Tag distributions.

import { Bookmark, CompletenessReason, ExtractionCompleteness, FailedCapture, SourcePlatform } from './types';

export const SEED_10_BOOKMARKS: Bookmark[] = [
  {
    id: 1,
    title: 'SQLite WAL Mode & Single-Writer Concurrency in Practice',
    url: 'https://sqlite.org/wal.html',
    domain: 'sqlite.org',
    platform: 'web',
    summary:
      'Explains how Write-Ahead Logging lets concurrent readers run without blocking writers by appending commits to a separate -wal file before periodic checkpoints.',
    bullets: [
      'Use BEGIN IMMEDIATE for write transactions to avoid mid-transaction SQLITE_BUSY upgrades.',
      'Set synchronous=NORMAL and busy_timeout=5000 for resilient single-node services.',
      'Use VACUUM INTO for hot atomic single-file backups without stopping readers.',
    ],
    tags: ['sqlite', 'systems-design', 'databases'],
    completeness: 'Full',
    completenessReason: null,
    userNote: 'Reference for Nia Capture queue transactions and backup script.',
    capturedAt: '2026-12-21T19:40:00+05:30',
  },
  {
    id: 2,
    title: 'Building Effective Autonomous Coding Agents with Bounded Loops',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    domain: 'youtube.com',
    platform: 'youtube',
    summary:
      'Walkthrough of production agent harnesses emphasizing explicit state machines, structured JSON outputs, and small deterministic tools over open-ended meta-prompts.',
    bullets: [
      'Constrain tool surfaces per step rather than exposing 40 tools at once.',
      'Checkpoint intermediate artifacts to disk before every LLM call so retries are cheap.',
      'Prefer single-pass structured outputs over chained multi-call extraction.',
    ],
    tags: ['ai-agents', 'llm', 'architecture'],
    completeness: 'Full',
    completenessReason: null,
    userNote: 'Great section at 18:40 on pre-LLM checkpointing.',
    capturedAt: '2026-12-21T16:15:00+05:30',
  },
  {
    id: 3,
    title: 'Why Local-First Personal Software Beats SaaS Subscriptions',
    url: 'https://medium.com/swlh/local-first-personal-software-91ab4f2c',
    domain: 'medium.com',
    platform: 'medium',
    summary:
      'Preview argues that single-user tools running on home hardware avoid subscription drift and vendor lock-in while remaining reachable via mesh VPNs. Full essay sits behind a Medium member paywall.',
    bullets: [],
    tags: ['local-first', 'self-hosted', 'software-craft'],
    completeness: 'Partial',
    completenessReason: 'paywall_preview',
    userNote: null,
    capturedAt: '2026-12-21T11:20:00+05:30',
  },
  {
    id: 4,
    title: 'kepano/defuddle — Extract clean Markdown from messy web pages',
    url: 'https://github.com/kepano/defuddle',
    domain: 'github.com',
    platform: 'github',
    summary:
      'Lightweight HTML-to-Markdown content extractor built by the Obsidian team to strip nav chrome, standardize footnotes/code blocks, and outperform legacy Readability heuristics.',
    bullets: [
      'Ships a Node entry (defuddle/node) compatible with linkedom for zero-browser parsing.',
      'Pass useAsync: false when running inside strict SSRF-guarded pipelines.',
      'Preserves math blocks, tables, and author/published metadata cleanly.',
    ],
    tags: ['typescript', 'scraping', 'markdown', 'open-source'],
    completeness: 'Full',
    completenessReason: null,
    userNote: null,
    capturedAt: '2026-12-20T22:05:00+05:30',
  },
  {
    id: 5,
    title: '30-second desk mobility stretch routine for developers (@mobilitylab)',
    url: 'https://www.instagram.com/reel/C8x9kP2vL1m/',
    domain: 'instagram.com',
    platform: 'instagram',
    summary:
      'Public Reel preview caption outlines three thoracic spine openers and wrist flexor stretches designed to do between deep-work blocks.',
    bullets: [],
    tags: ['health', 'ergonomics', 'habits'],
    completeness: 'Partial',
    completenessReason: 'preview_only',
    userNote: 'Try the doorway chest stretch after lunch.',
    capturedAt: '2026-12-20T18:30:00+05:30',
  },
  {
    id: 6,
    title: 'Tailscale Serve vs. Funnel: Zero-Exposure Home Lab Ingress',
    url: 'https://tailscale.com/kb/1312/serve',
    domain: 'tailscale.com',
    platform: 'web',
    summary:
      'Official guide detailing how tailscale serve proxies a localhost port over MagicDNS HTTPS exclusively inside a private Tailnet while injecting verified Tailscale-User-Login headers.',
    bullets: [
      'Binds application strictly to 127.0.0.1 with automatic Let’s Encrypt certificates.',
      'Strips spoofed identity headers before forwarding to localhost.',
      'Keep tailscale funnel disabled for private single-user dashboards.',
    ],
    tags: ['tailscale', 'security', 'self-hosted', 'networking'],
    completeness: 'Full',
    completenessReason: null,
    userNote: null,
    capturedAt: '2026-12-19T20:10:00+05:30',
  },
  {
    id: 7,
    title: 'Private Instagram Post — Homemade Cold Brew Concentrate Ratios',
    url: 'https://www.instagram.com/p/C9zQ2r8N4xK/',
    domain: 'instagram.com',
    platform: 'instagram',
    summary:
      'Instagram login wall prevented content extraction; preserved URL with your note on a 1:5 coarse-grind steep ratio for 16 hours at room temperature.',
    bullets: [],
    tags: ['coffee', 'recipes'],
    completeness: 'Metadata-Only',
    completenessReason: 'login_wall',
    userNote: '1:5 ratio coarse grind, 16h room temp steep, dilute 1:1 with oat milk + pinch of salt.',
    capturedAt: '2026-12-19T09:12:00+05:30',
  },
  {
    id: 8,
    title: 'Thread: Why I Stopped Using Heavy Bot Frameworks for Personal Bots',
    url: 'https://x.com/simonw/status/18701928374655',
    domain: 'x.com',
    platform: 'x',
    summary:
      'Short Note Tweet arguing that personal Telegram bots only call ~7 Bot API endpoints, making a typed native-fetch wrapper with explicit offset commits simpler and easier to debug than middleware frameworks.',
    bullets: [],
    tags: ['telegram', 'typescript', 'architecture'],
    completeness: 'Full',
    completenessReason: null,
    userNote: null,
    capturedAt: '2026-12-18T14:55:00+05:30',
  },
  {
    id: 9,
    title: 'Designing Calm Software Interfaces (Talk Recording)',
    url: 'https://www.youtube.com/watch?v=9xK2mP8qR1s',
    domain: 'youtube.com',
    platform: 'youtube',
    summary:
      'Video lacked captions; summary drawn from description covering visual restraint, typography-led hierarchy, and avoiding notification fatigue in personal tools.',
    bullets: [],
    tags: ['design', 'ui-ux', 'software-craft'],
    completeness: 'Partial',
    completenessReason: 'no_captions',
    userNote: 'Watch on weekend — check the section on tag filtering density.',
    capturedAt: '2026-12-17T21:40:00+05:30',
  },
  {
    id: 10,
    title: '2026-distributed-systems-reading-list.pdf',
    url: 'https://notes.example.org/files/2026-distributed-systems-reading-list.pdf',
    domain: 'notes.example.org',
    platform: 'web',
    summary:
      'Direct PDF binary was not downloaded in v1 (HTML-only capture); saved URL and filename for manual download.',
    bullets: [],
    tags: ['systems-design'],
    completeness: 'Metadata-Only',
    completenessReason: 'binary_content',
    userNote: 'Download on laptop — chapters 3 and 5 cover consensus logs.',
    capturedAt: '2026-12-16T10:05:00+05:30',
  },
];

export const INITIAL_FAILED_CAPTURES: FailedCapture[] = [
  {
    id: 901,
    url: 'https://martinfowler.com/articles/patterns-of-distributed-systems/',
    domain: 'martinfowler.com',
    titleHint: 'Patterns of Distributed Systems',
    stage: 'Summarizing & tagging',
    error: 'Gemini 429 rate limit exceeded after 3 retries (extracted text checkpointed — retry skips scraping).',
    completenessPreview: 'Full',
    userNote: 'Great write-ahead log and segmented log patterns.',
    failedAt: '2026-12-21T21:12:00+05:30',
  },
  {
    id: 902,
    url: 'https://jvns.ca/blog/2026/11/12/how-dns-works-in-practice/',
    domain: 'jvns.ca',
    titleHint: 'How DNS Works in Practice',
    stage: 'Summarizing & tagging',
    error: 'Gemini request timed out after 30s (extracted text checkpointed).',
    completenessPreview: 'Full',
    userNote: null,
    failedAt: '2026-12-21T20:48:00+05:30',
  },
];

// --- Deterministic Seed 100 generator (builds on Seed 10 + 90 varied, realistic Bookmarks) ---

interface SeedTemplate {
  title: string;
  domain: string;
  path: string;
  platform: SourcePlatform;
  summary: string;
  bullets: string[];
  tags: string[];
  completeness: ExtractionCompleteness;
  reason: CompletenessReason;
  userNote: string | null;
}

const TEMPLATES: SeedTemplate[] = [
  {
    title: 'Hono Middleware Patterns for Modular Monoliths',
    domain: 'hono.dev',
    path: '/docs/guides/middleware',
    platform: 'web',
    summary: 'Shows how to mount isolated Capability sub-routers with typed context variables and strict same-origin CSRF checks.',
    bullets: [
      'Compose route-scoped middleware before mounting sub-apps with app.route().',
      'Use Hono streaming helpers for lightweight SSE event broadcasts.',
    ],
    tags: ['typescript', 'hono', 'architecture'],
    completeness: 'Full',
    reason: null,
    userNote: null,
  },
  {
    title: 'SQLite FTS5 Prefix Queries, BM25 Ranking, and External Content Tables',
    domain: 'sqlite.org',
    path: '/fts5.html',
    platform: 'web',
    summary: 'Reference guide for keeping an FTS5 virtual table synchronized with a normalized Bookmarks table via triggers and custom column weights.',
    bullets: [
      'Weight title higher than body text in bm25(bookmarks_fts, 5.0, 1.0, 2.0).',
      'Use unicode61 remove_diacritics 2 tokenizer for clean ASCII/accent search.',
    ],
    tags: ['sqlite', 'search', 'databases'],
    completeness: 'Full',
    reason: null,
    userNote: 'Use for /find and Tag Dashboard instant search.',
  },
  {
    title: 'Structured Outputs & JSON Schema Pitfalls with Gemini',
    domain: 'ai.google.dev',
    path: '/gemini-api/docs/structured-output',
    platform: 'web',
    summary: 'Covers responseJsonSchema best practices, avoiding huge dynamic enums, and validating outputs with Zod v4.',
    bullets: [
      'Keep schemas flat with additionalProperties: false.',
      'Avoid injecting dynamic tag lists into schema enums; guide reuse via prompt context.',
    ],
    tags: ['llm', 'ai-agents', 'typescript'],
    completeness: 'Full',
    reason: null,
    userNote: null,
  },
  {
    title: 'The Quiet Return of Server-Sent Events Over WebSockets',
    domain: 'medium.com',
    path: '/@eng-notes/sse-over-websockets',
    platform: 'medium',
    summary: 'Preview contrasts SSE automatic reconnection and HTTP/2 multiplexing against WebSocket state overhead. Full benchmark table is behind Medium paywall.',
    bullets: [],
    tags: ['networking', 'architecture', 'typescript'],
    completeness: 'Partial',
    reason: 'paywall_preview',
    userNote: 'Remember 25s keepalive heartbeat for Tailscale Serve.',
  },
  {
    title: 'Drizzle ORM SQLite Migrations Without Downtime',
    domain: 'orm.drizzle.team',
    path: '/docs/migrations',
    platform: 'web',
    summary: 'Walks through generating deterministic SQL migration folders and running migrate() synchronously at startup with better-sqlite3.',
    bullets: [
      'Keep raw SQL migrations for FTS5 virtual tables alongside Drizzle tables.',
      'Run PRAGMA foreign_keys = ON immediately upon opening the connection.',
    ],
    tags: ['sqlite', 'typescript', 'databases'],
    completeness: 'Full',
    reason: null,
    userNote: null,
  },
  {
    title: 'systemd Hardening Directives for Node.js Home Services',
    domain: 'wiki.archlinux.org',
    path: '/title/Systemd/User',
    platform: 'web',
    summary: 'Practical checklist for Restart=on-failure, EnvironmentFile permissions, memory ceilings, and journald log retention on Ubuntu.',
    bullets: [
      'Use ProtectSystem=strict and ReadWritePaths for the SQLite data directory.',
      'Pair RestartSec=5 with StartLimitBurst to avoid tight crash loops.',
    ],
    tags: ['linux', 'self-hosted', 'devops'],
    completeness: 'Full',
    reason: null,
    userNote: 'Check during Ubuntu deployment ticket.',
  },
  {
    title: 'Prompt Injection Defenses When Summarizing Untrusted Web Pages',
    domain: 'simonwillison.net',
    path: '/2026/prompt-injection-delimiters/',
    platform: 'web',
    summary: 'Details delimiter isolation, disabling tool calling during summarization, and keeping provenance metadata outside model control.',
    bullets: [
      'Never let the summarization model emit trust/completeness status fields.',
      'Wrap untrusted scraped HTML text and user notes in distinct XML tags.',
    ],
    tags: ['security', 'llm', 'ai-agents'],
    completeness: 'Full',
    reason: null,
    userNote: null,
  },
  {
    title: 'Playwright Memory Management on Low-RAM Linux Boxes',
    domain: 'github.com',
    path: '/microsoft/playwright/issues/mem-tuning',
    platform: 'github',
    summary: 'Community thread benchmarking lazy browser launch, blocking images/fonts, and recycling Chromium every 50 pages to keep idle RAM at 0 MB.',
    bullets: [
      'Always close isolated BrowserContext in a finally block.',
      'Auto-close the browser instance after 3 minutes of queue inactivity.',
    ],
    tags: ['scraping', 'devops', 'performance'],
    completeness: 'Full',
    reason: null,
    userNote: null,
  },
  {
    title: '1-Pan Crispy Chickpea & Lemon Orzo (@weeknightcooks)',
    domain: 'instagram.com',
    path: '/reel/D1kL9mN2pQr/',
    platform: 'instagram',
    summary: 'Public Reel preview lists roasted garlic, smoked paprika, lemon zest, and toasted orzo cooked in vegetable stock.',
    bullets: [],
    tags: ['recipes', 'cooking'],
    completeness: 'Partial',
    reason: 'preview_only',
    userNote: 'Make this Sunday — double the lemon zest.',
  },
  {
    title: 'Private Instagram Reel — Strength Split for Busy Weeks',
    domain: 'instagram.com',
    path: '/reel/D2zX8cV4bNm/',
    platform: 'instagram',
    summary: 'Instagram login wall blocked extraction; URL saved with your workout summary note.',
    bullets: [],
    tags: ['health', 'habits'],
    completeness: 'Metadata-Only',
    reason: 'login_wall',
    userNote: '3x/week: squat/press, hinge/pull, split-squat/rows — 35 mins max.',
  },
  {
    title: 'Designing Tag Taxonomies That Do Not Rot After 500 Bookmarks',
    domain: 'pinboard.in',
    path: '/howto/tag-hygiene',
    platform: 'web',
    summary: 'Argues for strict lowercase kebab-case tags, reusing an existing top-N vocabulary before minting new ones, and instant orphan pruning on rename/merge.',
    bullets: [
      'Avoid generic filler tags like article, blog, or read-later.',
      'Cap tags at 3–5 per Bookmark so multi-tag AND filtering stays razor sharp.',
    ],
    tags: ['productivity', 'ui-ux', 'design'],
    completeness: 'Full',
    reason: null,
    userNote: 'Core inspiration for Nia tag hygiene.',
  },
  {
    title: 'Deep Dive: How WireGuard Handshakes Traverse Carrier-Grade NAT',
    domain: 'youtube.com',
    path: '/watch?v=wgNAT2026',
    platform: 'youtube',
    summary: 'Visual explanation of STUN hole-punching, DERP relays, and why Tailscale achieves direct peer-to-peer tunnels without opening router ports.',
    bullets: [
      'DERP relays carry only end-to-end encrypted WireGuard packets.',
      'Split DNS avoids funneling all mobile traffic through home broadband.',
    ],
    tags: ['tailscale', 'networking', 'security'],
    completeness: 'Full',
    reason: null,
    userNote: null,
  },
  {
    title: 'Keyboard-First Navigation Patterns for Personal Web Tools',
    domain: 'x.com',
    path: '/rauno/status/1984726152',
    platform: 'x',
    summary: 'Note Tweet cataloging /, j/k, Esc, and instant filter chips as the highest-leverage shortcuts for daily-driver tools.',
    bullets: [],
    tags: ['ui-ux', 'design', 'productivity'],
    completeness: 'Full',
    reason: null,
    userNote: null,
  },
  {
    title: 'yt-dlp Subtitle Extraction Tricks Without Browser Cookies',
    domain: 'github.com',
    path: '/yt-dlp/yt-dlp/wiki/FAQ',
    platform: 'github',
    summary: 'Documents --no-simulate --dump-single-json with --write-subs and deduplicating overlapping WebVTT auto-caption cues.',
    bullets: [
      'Manual captions reduce token count by ~40% compared to auto-generated rolling cues.',
      'Strip timestamp headers and consecutive duplicate lines before truncation.',
    ],
    tags: ['scraping', 'open-source', 'devops'],
    completeness: 'Full',
    reason: null,
    userNote: null,
  },
  {
    title: 'CSS Container Queries & Fluid Typography Without Media-Query Soup',
    domain: 'ishadeed.com',
    path: '/article/container-queries-guide/',
    platform: 'web',
    summary: 'Shows how container queries let sidebar and reading-pane cards adapt cleanly between desktop split views and 390px phone screens.',
    bullets: [
      'Use clamp() for fluid heading scales without jarring breakpoint jumps.',
      'Keep touch targets at least 40px tall on mobile drawers.',
    ],
    tags: ['css', 'ui-ux', 'design'],
    completeness: 'Full',
    reason: null,
    userNote: null,
  },
  {
    title: 'Why Personal Knowledge Graphs Fail (and Flat Tags Survive)',
    domain: 'medium.com',
    path: '/@pkm-notes/flat-tags-survive',
    platform: 'medium',
    summary: 'Preview argues hierarchical folders and complex bi-directional graphs create filing friction, whereas flat multi-tag intersection scales effortlessly. Remainder paywalled.',
    bullets: [],
    tags: ['productivity', 'software-craft'],
    completeness: 'Partial',
    reason: 'paywall_preview',
    userNote: null,
  },
  {
    title: 'Zero-Downtime SQLite Backups to Backblaze B2 with Litestream vs Cron',
    domain: 'jvns.ca',
    path: '/blog/sqlite-backups/',
    platform: 'web',
    summary: 'Compares continuous WAL streaming against nightly VACUUM INTO snapshots encrypted with age and uploaded via rclone.',
    bullets: [
      'Nightly VACUUM INTO + rclone is dead-simple for single-user workloads.',
      'Verify restore integrity weekly in a temporary directory.',
    ],
    tags: ['sqlite', 'devops', 'self-hosted'],
    completeness: 'Full',
    reason: null,
    userNote: null,
  },
  {
    title: 'Unreachable Internal Blog Post — Home Router VLAN Setup Notes',
    domain: 'blog.old-homelab.invalid',
    path: '/posts/vlan-isolation',
    platform: 'web',
    summary: 'Source returned DNS/timeout failure after bounded retries; preserved URL with your note.',
    bullets: [],
    tags: ['networking', 'self-hosted'],
    completeness: 'Metadata-Only',
    reason: 'unreachable',
    userNote: 'Put IoT devices on VLAN 30, keep Ubuntu NUC on trusted LAN.',
  },
  {
    title: 'Live Coding a Minimalist RSS Reader in 300 Lines of React',
    domain: 'youtube.com',
    path: '/watch?v=rss300react',
    platform: 'youtube',
    summary: 'Video had no captions; description covers optimistic mutations, keyboard shortcuts, and readable 65ch line lengths.',
    bullets: [],
    tags: ['react', 'ui-ux', 'typescript'],
    completeness: 'Partial',
    reason: 'no_captions',
    userNote: null,
  },
  {
    title: 'Evaluating Small vs. Frontier Models for Summarization Latency',
    domain: 'arxiv.org',
    path: '/abs/2604.01928',
    platform: 'web',
    summary: 'Benchmark finding that fast thinking-minimal models match frontier models on grounded bullet summaries while cutting p95 latency by 4.2x.',
    bullets: [
      'Explicitly setting thinking_level=minimal prevents runaway hidden-token billing.',
      'Grounding instructions cut hallucinated claims by 87% on partial previews.',
    ],
    tags: ['llm', 'performance', 'ai-agents'],
    completeness: 'Full',
    reason: null,
    userNote: null,
  },
];

const SERIES_MODIFIERS = [
  { prefix: '', tagBoost: null, dayOffset: 0 },
  { prefix: 'Field Notes: ', tagBoost: 'systems-design', dayOffset: 6 },
  { prefix: 'Checklist — ', tagBoost: 'productivity', dayOffset: 13 },
  { prefix: 'Case Study: ', tagBoost: 'architecture', dayOffset: 21 },
  { prefix: '2026 Update: ', tagBoost: 'ai-agents', dayOffset: 30 },
];

export function generateSeed100(): Bookmark[] {
  const result: Bookmark[] = [...SEED_10_BOOKMARKS];
  let nextId = 11;
  const baseTime = new Date('2026-12-15T20:00:00+05:30').getTime();

  for (let round = 0; round < 5 && result.length < 100; round++) {
    const mod = SERIES_MODIFIERS[round];
    for (let i = 0; i < TEMPLATES.length && result.length < 100; i++) {
      const tpl = TEMPLATES[i];
      const hoursBack = (round * TEMPLATES.length + i) * 7 + mod.dayOffset * 3;
      const capturedAt = new Date(baseTime - hoursBack * 3600 * 1000).toISOString();

      const tags = [...tpl.tags];
      if (mod.tagBoost && !tags.includes(mod.tagBoost) && tags.length < 4) {
        tags.push(mod.tagBoost);
      }

      const suffix = round === 0 ? '' : `?v=${round + 1}`;
      result.push({
        id: nextId++,
        title: `${mod.prefix}${tpl.title}`,
        url: `https://${tpl.domain}${tpl.path}${suffix}`,
        domain: tpl.domain,
        platform: tpl.platform,
        summary: tpl.summary,
        bullets: tpl.bullets,
        tags,
        completeness: tpl.completeness,
        completenessReason: tpl.reason,
        userNote: round === 0 ? tpl.userNote : i % 4 === 0 ? tpl.userNote : null,
        capturedAt,
      });
    }
  }

  return result;
}
