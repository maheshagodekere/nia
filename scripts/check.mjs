#!/usr/bin/env node
/**
 * Deterministic repository guardrail checks (`npm run check`).
 * Catches mechanical violations before review or CI:
 *   1. Layer boundaries (src/shell free of src/capabilities/* & Bookmark tables; src/db free of src/shell)
 *   2. No console.* in server runtime (src/shell/, src/capabilities/)
 *   3. Shell script syntax validation (bash -n scripts/*.sh)
 *   4. Dynamic runtime package imports declared in package.json dependencies
 *   5. GLOSSARY.md _Avoid_ identifiers/filenames in src/ and web/src/
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const violations = [];

function fail(check, file, detail) {
  const rel = file ? path.relative(repoRoot, file) : '';
  violations.push(`[${check}]${rel ? ` ${rel}:` : ''} ${detail}`);
}

function walkFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results.sort();
}

function stripLineComment(line) {
  const trimmed = line.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
    return '';
  }
  return line;
}

function packageRootName(specifier) {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0];
}

// 1. Layer boundaries
const shellFiles = walkFiles(path.join(repoRoot, 'src/shell'), ['.ts']);
for (const file of shellFiles) {
  const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/);
  lines.forEach((rawLine, idx) => {
    const line = stripLineComment(rawLine);
    if (!line) return;
    if (/\b(?:from|import)\s*\(?['"][^'"]*capabilities\//.test(line)) {
      fail('layer-boundary', file, `L${idx + 1} src/shell must not import from src/capabilities/*`);
    }
    if (/\b(?:from|import)\s*\(?['"][^'"]*db\/fts(?:\.js|\.ts)?['"]/.test(line)) {
      fail('layer-boundary', file, `L${idx + 1} src/shell must not import Bookmark FTS helper src/db/fts`);
    }
    if (/\b(?:bookmarks_fts|(?:FROM|INTO|UPDATE|JOIN)\s+(?:bookmarks|bookmark_tags|tags|captures))\b/i.test(line)) {
      fail('layer-boundary', file, `L${idx + 1} src/shell must not query Bookmark Capability tables directly`);
    }
  });
}

const dbFiles = walkFiles(path.join(repoRoot, 'src/db'), ['.ts']);
for (const file of dbFiles) {
  const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/);
  lines.forEach((rawLine, idx) => {
    const line = stripLineComment(rawLine);
    if (!line) return;
    if (/\b(?:from|import)\s*\(?['"][^'"]*\.\.\/shell\//.test(line)) {
      fail('layer-boundary', file, `L${idx + 1} src/db must not import from src/shell/* (acyclic DB layer)`);
    }
  });
}

// 2. No console.* in server runtime (src/shell/ and src/capabilities/)
const runtimeFiles = [
  ...shellFiles,
  ...walkFiles(path.join(repoRoot, 'src/capabilities'), ['.ts']),
];
for (const file of runtimeFiles) {
  const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/);
  lines.forEach((rawLine, idx) => {
    const line = stripLineComment(rawLine);
    if (!line) return;
    if (/\bconsole\.(?:log|info|warn|error|debug|trace)\s*\(/.test(line)) {
      fail('no-console', file, `L${idx + 1} use ShellLogger instead of console.* in server runtime`);
    }
  });
}

// 3. Shell script syntax validation (bash -n scripts/*.sh)
const shellScripts = walkFiles(path.join(repoRoot, 'scripts'), ['.sh']);
for (const script of shellScripts) {
  try {
    execFileSync('bash', ['-n', script], { stdio: 'pipe' });
  } catch (err) {
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr).trim() : String(err);
    fail('bash-syntax', script, stderr || 'bash -n failed');
  }
}

// 4. Dynamic runtime package imports declared in package.json dependencies
const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'));
const declaredDeps = new Set(Object.keys(pkgJson.dependencies ?? {}));
const allSrcFiles = walkFiles(path.join(repoRoot, 'src'), ['.ts']);

for (const file of allSrcFiles) {
  const content = fs.readFileSync(file, 'utf-8');

  // 4a. Direct literal dynamic imports: import('pkg-name')
  for (const match of content.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const spec = match[1];
    if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) continue;
    const pkg = packageRootName(spec);
    if (!declaredDeps.has(pkg)) {
      fail('dynamic-dep', file, `dynamically imports '${spec}' which is not listed in package.json dependencies`);
    }
  }

  // 4b. Candidate-array dynamic imports: const names = ['a', 'b']; ... import(item)
  if (/\bimport\(\s*[a-zA-Z_$][\w$]*\s*\)/.test(content)) {
    for (const arrMatch of content.matchAll(
      /\bconst\s+\w*(?:module|pkg|package)\w*\s*=\s*\[([^\]]+)\]/gi,
    )) {
      const candidates = [...arrMatch[1].matchAll(/['"]([^'"]+)['"]/g)]
        .map((m) => m[1])
        .filter((s) => !s.startsWith('.') && !s.startsWith('/') && !s.startsWith('node:'));
      if (candidates.length > 0 && !candidates.some((c) => declaredDeps.has(packageRootName(c)))) {
        fail(
          'dynamic-dep',
          file,
          `dynamic import candidates [${candidates.join(', ')}] have no matching package in package.json dependencies`,
        );
      }
    }
  }
}

// 5. GLOSSARY.md _Avoid_ filenames & exported type names in src/ and web/src/
const domainSourceFiles = [
  ...allSrcFiles,
  ...walkFiles(path.join(repoRoot, 'web/src'), ['.ts', '.tsx']),
];
const FORBIDDEN_FILENAME_RE = /^(?:runtime|plugin)\.(?:ts|tsx|js)$/;
const FORBIDDEN_EXPORT_RE =
  /\bexport\s+(?:interface|type|class)\s+(AssistantShellRuntime\w*|Plugin\w*|(?:Bookmark|BookmarkTag|TagCount|FailedCapture|Capture)Item)\b/;

for (const file of domainSourceFiles) {
  const base = path.basename(file);
  if (FORBIDDEN_FILENAME_RE.test(base)) {
    fail('glossary-naming', file, `filename '${base}' uses a GLOSSARY.md _Avoid_ term`);
  }
  const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/);
  lines.forEach((rawLine, idx) => {
    const line = stripLineComment(rawLine);
    if (!line) return;
    const match = FORBIDDEN_EXPORT_RE.exec(line);
    if (match) {
      fail('glossary-naming', file, `L${idx + 1} exported type '${match[1]}' uses a GLOSSARY.md _Avoid_ term`);
    }
  });
}

if (violations.length > 0) {
  process.stderr.write(`Repository check failed (${violations.length} violation${violations.length === 1 ? '' : 's'}):\n`);
  for (const v of violations) {
    process.stderr.write(`  - ${v}\n`);
  }
  process.exit(1);
}

process.stdout.write(
  `Repository check passed: ${shellFiles.length} shell files, ${dbFiles.length} db files, ${runtimeFiles.length} runtime files, ${shellScripts.length} shell scripts, ${domainSourceFiles.length} domain files verified.\n`,
);
