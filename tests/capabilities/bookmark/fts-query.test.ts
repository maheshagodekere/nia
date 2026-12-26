import { afterEach, describe, expect, it } from 'vitest';
import { compileFts5Query } from '../../../src/capabilities/bookmark/fts-query.js';
import { createTestDatabase, type TestDatabase } from '../../helpers/test-db.js';

describe('compileFts5Query', () => {
  const dbs: TestDatabase[] = [];

  afterEach(() => {
    while (dbs.length > 0) {
      dbs.pop()?.cleanup();
    }
  });

  it('compiles plain multi-word input into implicit-AND quoted prefix terms', () => {
    expect(compileFts5Query('sqlite wal')).toBe('"sqlite"* "wal"*');
    expect(compileFts5Query('  Rust   Async  ')).toBe('"Rust"* "Async"*');
  });

  it('returns null for empty, whitespace-only, or punctuation-only queries', () => {
    expect(compileFts5Query('')).toBeNull();
    expect(compileFts5Query('   \t\n  ')).toBeNull();
    expect(compileFts5Query('--- ::: "" () *** !!!')).toBeNull();
  });

  it('safely tokenizes hyphens, colons, quotes, punctuation, and FTS5 operators without syntax errors', () => {
    const trickyInputs = [
      'local-first',
      'title:sqlite-wal',
      '"unclosed quote',
      'foo:bar/baz?x=1&y=2',
      'AND OR NOT NEAR',
      'c++ (node.js) [v22] ^start*end',
      'café résumé naïve',
      '---sqlite---',
    ];

    expect(compileFts5Query('local-first')).toBe('"local"* "first"*');
    expect(compileFts5Query('title:sqlite-wal')).toBe('"title"* "sqlite"* "wal"*');
    expect(compileFts5Query('"unclosed quote')).toBe('"unclosed"* "quote"*');
    expect(compileFts5Query('AND OR NOT NEAR')).toBe('"AND"* "OR"* "NOT"* "NEAR"*');
    expect(compileFts5Query('café résumé')).toBe('"café"* "résumé"*');

    // Verify every compiled query executes cleanly against real SQLite FTS5
    const testDb = createTestDatabase('nia-fts-query-');
    dbs.push(testDb);
    const stmt = testDb.sqlite.prepare(
      'SELECT rowid FROM bookmarks_fts WHERE bookmarks_fts MATCH ?',
    );

    for (const input of trickyInputs) {
      const compiled = compileFts5Query(input);
      expect(compiled).not.toBeNull();
      expect(() => stmt.all(compiled!)).not.toThrow();
    }
  });
});
