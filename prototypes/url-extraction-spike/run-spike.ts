/**
 * THROWAWAY PROTOTYPE RUNNER — Issue #14
 * Run via: npm run spike (from prototypes/url-extraction-spike)
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWaterfallOnSamples } from './waterfall.ts';
import type { ExtractionSample } from './waterfall.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(__dirname, '../../docs/fixtures/sample-urls.json');
const outPath = path.resolve(__dirname, 'spike-results.json');

const fixture = JSON.parse(await fs.readFile(fixturePath, 'utf-8')) as {
  samples: ExtractionSample[];
};

console.log(`\nRunning Nia provisional 4-stage extraction waterfall on ${fixture.samples.length} real URLs...\n`);
const totalStart = performance.now();
const { results, playwrightStats } = await runWaterfallOnSamples(fixture.samples);
const totalMs = Math.round(performance.now() - totalStart);

await fs.writeFile(outPath, JSON.stringify({ runAt: new Date().toISOString(), totalMs, playwrightStats, results }, null, 2));

// Compact table
console.log('| ID | Platform | Stage Used | Completeness | Reason | Chars | Waterfall Latency | PW? |');
console.log('|---|---|---|---|---|---:|---:|---|');
for (const r of results) {
  console.log(
    `| ${r.id} | ${r.platform} | ${r.stageUsed} | ${r.completeness} | ${r.reason ?? '—'} | ${r.contentChars}${r.truncatedTo100k ? ' (cap)' : ''} | ${r.waterfallLatencyMs}ms | ${r.playwrightUsed ? 'yes' : 'no'} |`,
  );
}

console.log(`\nTotal elapsed: ${totalMs}ms | Playwright launches: ${playwrightStats.launchCount} (launch: ${playwrightStats.launchLatencyMs}ms)\n`);

for (const r of results) {
  console.log(`=== ${r.id} (${r.platform}) ===`);
  console.log(`  Canonical: ${r.canonicalUrl}${r.strippedParams.length ? ` [stripped: ${r.strippedParams.join(', ')}]` : ''}`);
  console.log(`  Title: ${r.title ?? 'null'} | Author: ${r.author ?? 'null'}`);
  console.log(`  Completeness: ${r.completeness}${r.reason ? ` (${r.reason})` : ''} | Raw chars: ${r.rawContentChars} -> Stored: ${r.contentChars}`);
  if (r.userNote) console.log(`  User Note (verbatim): "${r.userNote}"`);
  console.log(`  Excerpt: ${r.excerpt}`);
  console.log(`  Signals: ${JSON.stringify(r.signals)}`);
  for (const p of r.fallbackProbes) {
    console.log(`  Probe [${p.ok ? 'OK' : 'FAIL'}] ${p.name} (${p.status}, ${p.latencyMs}ms): ${p.detail}`);
  }
  if (r.pitfalls.length > 0) {
    for (const pit of r.pitfalls) console.log(`  PITFALL: ${pit}`);
  }
  console.log('');
}
