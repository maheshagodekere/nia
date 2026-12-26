/**
 * Opt-in live URL extraction smoke runner (Ticket #20).
 *
 * Manual / non-CI diagnostic command that executes Nia's production 4-stage extraction
 * waterfall against `docs/fixtures/sample-urls.json` to detect upstream platform breakage.
 *
 * Usage:
 *   npm run smoke:extract
 *   npm run smoke:extract -- --only=x-vibe-coding
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createUrlExtractor,
  type ExtractedContent,
  type ExtractionPorts,
} from '../src/capabilities/bookmark/extractor.js';
import { createLazyPlaywrightManager } from '../src/capabilities/bookmark/playwright.js';

export interface SampleUrlFixtureEntry {
  readonly id: string;
  readonly category: string;
  readonly url: string;
  readonly label: string;
  readonly telegramNote: string | null;
  readonly exercises: readonly string[];
}

export interface SampleUrlFixtureFile {
  readonly count: number;
  readonly samples: readonly SampleUrlFixtureEntry[];
}

export interface SmokeSampleReport {
  readonly id: string;
  readonly extracted: ExtractedContent;
  readonly latencyMs: number;
}

const DEFAULT_FIXTURE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../docs/fixtures/sample-urls.json',
);

export async function runLiveExtractionSmoke(options?: {
  readonly fixturePath?: string;
  readonly onlyId?: string;
  readonly ports?: Partial<ExtractionPorts>;
}): Promise<readonly SmokeSampleReport[]> {
  const fixturePath = options?.fixturePath ?? DEFAULT_FIXTURE_PATH;
  const rawJson = await fs.readFile(fixturePath, 'utf-8');
  const fixture = JSON.parse(rawJson) as SampleUrlFixtureFile;

  const samples = options?.onlyId
    ? fixture.samples.filter((s) => s.id === options.onlyId)
    : fixture.samples;

  const playwrightManager = options?.ports?.fetchWithBrowser
    ? null
    : createLazyPlaywrightManager();

  const extractor = createUrlExtractor({
    ...(options?.ports ?? {}),
    fetchWithBrowser:
      options?.ports?.fetchWithBrowser ?? playwrightManager?.fetchHtml,
  });

  const reports: SmokeSampleReport[] = [];
  try {
    for (const sample of samples) {
      const startedAt = performance.now();
      const extracted = await extractor.extract({
        rawUrl: sample.url,
        userNote: sample.telegramNote,
      });
      reports.push({
        id: sample.id,
        extracted,
        latencyMs: Math.round(performance.now() - startedAt),
      });
    }
    return reports;
  } finally {
    if (playwrightManager) {
      await playwrightManager.close();
    }
  }
}

function formatSmokeTable(reports: readonly SmokeSampleReport[]): string {
  const lines = [
    '| ID | Platform | Extractor | Completeness | Reason | Chars | Latency |',
    '|---|---|---|---|---|---:|---:|',
  ];
  for (const r of reports) {
    lines.push(
      `| ${r.id} | ${r.extracted.platform} | ${r.extracted.extractorUsed} | ${r.extracted.completeness} | ${r.extracted.completenessReason ?? '—'} | ${r.extracted.extractedText.length} | ${r.latencyMs}ms |`,
    );
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const onlyArg = process.argv.find((arg) => arg.startsWith('--only='));
  const onlyId = onlyArg ? onlyArg.slice('--only='.length) : undefined;

  const startedAt = performance.now();
  const reports = await runLiveExtractionSmoke({ onlyId });
  const totalMs = Math.round(performance.now() - startedAt);

  console.log(`\nNia Live Extraction Smoke (${reports.length} URLs, ${totalMs}ms total)\n`);
  console.log(formatSmokeTable(reports));
  console.log('');

  for (const r of reports) {
    const e = r.extracted;
    console.log(
      `[${r.id}] ${e.canonicalUrl} -> ${e.completeness}${e.completenessReason ? ` (${e.completenessReason})` : ''} | title=${JSON.stringify(e.title)} | author=${JSON.stringify(e.author)} | chars=${e.extractedText.length}`,
    );
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  void main();
}
