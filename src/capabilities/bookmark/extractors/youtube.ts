import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  capExtractedText,
  type ExtractedContent,
  type PlatformExtractorAdapter,
  type SubprocessResult,
  type SubprocessRunner,
} from '../extractor.js';

export const YTDLP_TIMEOUT_MS = 30_000;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'");
}

const VTT_TIMESTAMP_LINE = /^(?:\d{2}:)?\d{2}:\d{2}\.\d{3}\s+-->\s+(?:\d{2}:)?\d{2}:\d{2}\.\d{3}/;

/**
 * Strips WebVTT headers, NOTE blocks, cue indices, timestamps, inline tags, and
 * rolling duplicate caption lines before applying the 100k-character extraction cap.
 */
export function deduplicateVttCaptions(vtt: string): string {
  if (!vtt || !vtt.trim()) return '';

  const rawLines = vtt.split(/\r?\n/);
  const output: string[] = [];
  let prev = '';
  let inNoteBlock = false;

  for (const rawLine of rawLines) {
    const trimmedRaw = rawLine.trim();

    if (inNoteBlock) {
      if (trimmedRaw === '') {
        inNoteBlock = false;
      }
      continue;
    }

    if (trimmedRaw === '') continue;
    if (trimmedRaw === 'WEBVTT' || trimmedRaw.startsWith('WEBVTT ')) continue;
    if (trimmedRaw.startsWith('Kind:') || trimmedRaw.startsWith('Language:')) continue;
    if (trimmedRaw === 'NOTE' || trimmedRaw.startsWith('NOTE ')) {
      inNoteBlock = true;
      continue;
    }
    if (VTT_TIMESTAMP_LINE.test(trimmedRaw) || /^\d+$/.test(trimmedRaw)) {
      continue;
    }

    const cleaned = decodeHtmlEntities(
      trimmedRaw
        .replace(/<(?:\d{2}:)?\d{2}:\d{2}\.\d{3}>/g, '')
        .replace(/<\/?c(?:\.[^>]*)?>/gi, '')
        .replace(/<[^>]+>/g, ''),
    )
      .replace(/\s+/g, ' ')
      .trim();

    if (!cleaned) continue;
    if (cleaned === prev) continue;

    if (prev && cleaned.startsWith(prev)) {
      const delta = cleaned.slice(prev.length).trim();
      if (delta) output.push(delta);
    } else {
      output.push(cleaned);
    }
    prev = cleaned;
  }

  return output.join(' ').replace(/\s+/g, ' ').trim();
}

export const defaultSubprocessRunner: SubprocessRunner = (
  command,
  args,
  options,
): Promise<SubprocessResult> => {
  const timeoutMs = options?.timeoutMs ?? YTDLP_TIMEOUT_MS;
  const useProcessGroup = process.platform !== 'win32';
  return new Promise((resolve) => {
    const proc = spawn(command, [...args], {
      cwd: options?.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: useProcessGroup,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const killProc = () => {
      if (useProcessGroup && proc.pid !== undefined) {
        try {
          process.kill(-proc.pid, 'SIGKILL');
          return;
        } catch {
          // Process group already exited or inaccessible; fall back to direct kill
        }
      }
      try {
        proc.kill('SIGKILL');
      } catch {
        // Process already exited
      }
    };

    const timer = setTimeout(killProc, timeoutMs);
    const onAbort = () => killProc();
    options?.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (result: SubprocessResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8');
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
    });
    proc.on('close', (code) => {
      finish({ exitCode: code ?? -1, stdout, stderr });
    });
    proc.on('error', (error) => {
      finish({ exitCode: -1, stdout, stderr: error.message });
    });
  });
};

interface YtDlpChapter {
  readonly title?: string;
  readonly start_time?: number;
}

interface YtDlpMetadata {
  readonly id?: string;
  readonly title?: string;
  readonly channel?: string;
  readonly uploader?: string;
  readonly duration_string?: string;
  readonly description?: string;
  readonly upload_date?: string;
  readonly timestamp?: number;
  readonly chapters?: readonly YtDlpChapter[];
  readonly subtitles?: Record<string, unknown>;
  readonly automatic_captions?: Record<string, unknown>;
}

interface YouTubeOEmbedResponse {
  readonly title?: string;
  readonly author_name?: string;
}

function parseYtPublishedAt(meta: YtDlpMetadata): number | null {
  if (typeof meta.timestamp === 'number' && Number.isFinite(meta.timestamp)) {
    return meta.timestamp * 1000;
  }
  if (typeof meta.upload_date === 'string' && /^\d{8}$/.test(meta.upload_date)) {
    const iso = `${meta.upload_date.slice(0, 4)}-${meta.upload_date.slice(4, 6)}-${meta.upload_date.slice(6, 8)}T00:00:00Z`;
    const parsed = Date.parse(iso);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function findMatchingVttFile(
  vttFiles: readonly string[],
  langKeys: readonly string[],
): string | null {
  const preferredOrder = ['en', 'en-US', 'en-GB', 'en-orig'];
  const sortedKeys = [...langKeys].sort((a, b) => {
    const idxA = preferredOrder.indexOf(a);
    const idxB = preferredOrder.indexOf(b);
    if (idxA !== -1 || idxB !== -1) {
      return (idxA === -1 ? 999 : idxA) - (idxB === -1 ? 999 : idxB);
    }
    return a.localeCompare(b);
  });

  for (const lang of sortedKeys) {
    const suffix = `.${lang.toLowerCase()}.vtt`;
    const match = vttFiles.find((file) => file.toLowerCase().endsWith(suffix));
    if (match) return match;
  }
  return null;
}

function selectPreferredVttFile(
  vttFiles: readonly string[],
  meta: YtDlpMetadata | null,
): string | null {
  if (vttFiles.length === 0) return null;

  // 1. Prefer manual English captions declared in meta.subtitles over auto-generated tracks
  const manualEnKeys = meta?.subtitles
    ? Object.keys(meta.subtitles).filter((k) => k.toLowerCase() === 'en' || k.toLowerCase().startsWith('en-'))
    : [];
  if (manualEnKeys.length > 0) {
    const manualFile = findMatchingVttFile(vttFiles, manualEnKeys);
    if (manualFile) return manualFile;
  }

  // 2. Fallback to auto-generated English captions declared in meta.automatic_captions
  const autoEnKeys = meta?.automatic_captions
    ? Object.keys(meta.automatic_captions).filter(
        (k) => k.toLowerCase() === 'en' || k.toLowerCase().startsWith('en-'),
      )
    : [];
  if (autoEnKeys.length > 0) {
    const autoFile = findMatchingVttFile(vttFiles, autoEnKeys);
    if (autoFile) return autoFile;
  }

  // 3. Last resort: prefer .en.vtt over .en-orig.vtt
  return (
    findMatchingVttFile(vttFiles, ['en', 'en-US', 'en-GB', 'en-orig']) ??
    vttFiles[0] ??
    null
  );
}

export interface YouTubeAdapterOptions {
  readonly onYtDlpResult?: (result: { readonly ok: boolean; readonly error?: string }) => void;
}

/**
 * Creates a concurrency-1 bounded YouTube adapter (ADR-0002):
 * yt-dlp (--skip-download --no-simulate --dump-single-json --write-subs --write-auto-subs,
 * 30s hard kill, concurrency 1, manual English over auto captions, VTT dedup) ->
 * YouTube oEmbed -> Stage 4 floor. No cookies, no local Whisper.
 */
export function createYouTubePlatformAdapter(
  adapterOptions: YouTubeAdapterOptions = {},
): PlatformExtractorAdapter {
  let ytdlpQueue: Promise<void> = Promise.resolve();

  async function withYtDlpConcurrencyOne<T>(fn: () => Promise<T>): Promise<T> {
    const prev = ytdlpQueue;
    let release!: () => void;
    ytdlpQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  return async (ctx): Promise<ExtractedContent> => {
    const runSubprocess = ctx.ports.runSubprocess ?? defaultSubprocessRunner;
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nia-ytdlp-'));

    try {
      const args = [
        '--skip-download',
        '--no-simulate',
        '--dump-single-json',
        '--write-subs',
        '--write-auto-subs',
        '--sub-langs',
        'en,en-orig,en-US',
        '--sub-format',
        'vtt/best',
        '--no-playlist',
        '--no-warnings',
        '-o',
        path.join(tmpDir, '%(id)s'),
        ctx.canonicalUrl,
      ];

      const procRes = await withYtDlpConcurrencyOne(() =>
        runSubprocess('yt-dlp', args, {
          timeoutMs: YTDLP_TIMEOUT_MS,
          cwd: tmpDir,
          signal: ctx.signal,
        }),
      );

      let meta: YtDlpMetadata | null = null;
      if (procRes.stdout.trim()) {
        try {
          meta = JSON.parse(procRes.stdout) as YtDlpMetadata;
        } catch {
          meta = null;
        }
      }

      if (meta) {
        adapterOptions.onYtDlpResult?.({ ok: true });
        const files = await fs.readdir(tmpDir).catch(() => [] as string[]);
        const vttFiles = files.filter((f) => f.toLowerCase().endsWith('.vtt')).sort();
        const chosenSub = selectPreferredVttFile(vttFiles, meta);

        let cleanTranscript = '';
        if (chosenSub) {
          const rawVtt = await fs.readFile(path.join(tmpDir, chosenSub), 'utf-8').catch(() => '');
          cleanTranscript = deduplicateVttCaptions(rawVtt);
        }

        const title = meta.title?.trim() || null;
        const author = meta.channel?.trim() || meta.uploader?.trim() || null;
        const description = meta.description?.trim() || null;
        const chapters = meta.chapters ?? [];

        const sections: string[] = [];
        if (title) sections.push(`Title: ${title}`);
        if (author) sections.push(`Channel: ${author}`);
        if (meta.duration_string) sections.push(`Duration: ${meta.duration_string}`);
        if (chapters.length > 0) {
          const chapterLines = chapters.map((ch) => {
            const secs = Math.max(0, Math.floor(ch.start_time ?? 0));
            const mm = Math.floor(secs / 60);
            const ss = String(secs % 60).padStart(2, '0');
            return `- [${mm}:${ss}] ${ch.title ?? ''}`.trim();
          });
          sections.push(`Chapters (${chapters.length}):\n${chapterLines.join('\n')}`);
        }
        if (description) sections.push(`Description:\n${description}`);
        if (cleanTranscript) sections.push(`Transcript:\n${cleanTranscript}`);

        const hasTranscript = cleanTranscript.length > 50;
        return {
          rawUrl: ctx.rawUrl,
          canonicalUrl: ctx.canonicalUrl,
          resolvedUrl: null,
          resolvedCanonicalUrl: null,
          domain: ctx.domain,
          platform: 'youtube',
          title,
          description: description ? description.slice(0, 500) : null,
          author,
          publishedAt: parseYtPublishedAt(meta),
          extractedText: capExtractedText(sections.join('\n\n')),
          userNote: ctx.userNote,
          completeness: hasTranscript ? 'full' : 'partial',
          completenessReason: hasTranscript ? null : 'no_captions',
          extractorUsed: 'stage1:youtube:yt-dlp',
        };
      }

      // yt-dlp did not produce valid metadata JSON
      adapterOptions.onYtDlpResult?.({
        ok: false,
        error: procRes.stderr.trim() || `yt-dlp exited with code ${procRes.exitCode}`,
      });

      // Fallback: YouTube oEmbed
      const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(ctx.canonicalUrl)}&format=json`;
      const oeRes = await ctx.safeFetch(oembedUrl, { allowJson: true });
      if (oeRes.ok) {
        try {
          const payload = JSON.parse(oeRes.body) as YouTubeOEmbedResponse;
          const title = payload.title?.trim() || null;
          const author = payload.author_name?.trim() || null;
          if (title || author) {
            const isBotBlocked = /bot|sign in|429|too many requests/i.test(procRes.stderr);
            const text = [
              title ? `YouTube Video: ${title}` : null,
              author ? `Channel: ${author}` : null,
            ]
              .filter(Boolean)
              .join('\n');
            return {
              rawUrl: ctx.rawUrl,
              canonicalUrl: ctx.canonicalUrl,
              resolvedUrl: null,
              resolvedCanonicalUrl: null,
              domain: ctx.domain,
              platform: 'youtube',
              title,
              description: null,
              author,
              publishedAt: null,
              extractedText: capExtractedText(text),
              userNote: ctx.userNote,
              completeness: 'metadata_only',
              completenessReason: isBotBlocked ? 'bot_blocked' : 'unreachable',
              extractorUsed: 'stage1:youtube:oembed',
            };
          }
        } catch {
          // Fall through to Stage 4 floor
        }
      }

      // Stage 4 No-Denial floor
      return {
        rawUrl: ctx.rawUrl,
        canonicalUrl: ctx.canonicalUrl,
        resolvedUrl: null,
        resolvedCanonicalUrl: null,
        domain: ctx.domain,
        platform: 'youtube',
        title: null,
        description: null,
        author: null,
        publishedAt: null,
        extractedText: '',
        userNote: ctx.userNote,
        completeness: 'metadata_only',
        completenessReason: 'unreachable',
        extractorUsed: 'stage4:youtube-unreachable',
      };
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}
