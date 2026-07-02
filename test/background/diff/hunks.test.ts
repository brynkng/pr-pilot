/**
 * U7 hunk-parser tests (plan §U7 / KTD6). The parser is the source of truth for
 * which lines the Reviews API will accept an inline comment on:
 *  - an added (`+`) line → anchorable on the RIGHT (its new-side line);
 *  - a deleted (`-`) line → anchorable on the LEFT (its old-side line);
 *  - a context (` `) line → anchorable on the RIGHT (its new-side line);
 *  - the hunk header seeds both running line counters correctly;
 *  - `firstAnchorForFile` prefers a RIGHT line, falls back to LEFT, else undefined;
 *  - an omitted/binary patch yields no anchorable positions (→ file-level fallback).
 */
import { describe, expect, it } from 'vitest';
import { anchorablePositions, firstAnchorForFile } from '../../../src/background/diff/hunks.js';

/** A representative patch: a modification hunk with context/added/deleted lines. */
const PATCH = [
  '@@ -10,4 +10,5 @@ function greet() {',
  ' const a = 1;', // context → RIGHT 10 (old 10)
  '-const b = 2;', // deleted → LEFT 11
  '+const b = 3;', // added   → RIGHT 11
  '+const c = 4;', // added   → RIGHT 12
  ' return a;', // context → RIGHT 13 (old 12)
].join('\n');

describe('anchorablePositions', () => {
  it('maps added/deleted/context lines to the correct line + side', () => {
    expect(anchorablePositions(PATCH)).toEqual([
      { line: 10, side: 'RIGHT' }, // ' const a = 1;'
      { line: 11, side: 'LEFT' }, //  '-const b = 2;'
      { line: 11, side: 'RIGHT' }, // '+const b = 3;'
      { line: 12, side: 'RIGHT' }, // '+const c = 4;'
      { line: 13, side: 'RIGHT' }, // ' return a;'
    ]);
  });

  it('advances old/new counters independently across a multi-hunk patch', () => {
    const patch = [
      '@@ -1,2 +1,2 @@',
      '-old first', // LEFT 1
      '+new first', // RIGHT 1
      ' shared', //    RIGHT 2 (old 2)
      '@@ -20,1 +21,2 @@', // second hunk reseeds counters
      ' ctx', //       RIGHT 21 (old 20)
      '+added at end', // RIGHT 22
    ].join('\n');
    expect(anchorablePositions(patch)).toEqual([
      { line: 1, side: 'LEFT' },
      { line: 1, side: 'RIGHT' },
      { line: 2, side: 'RIGHT' },
      { line: 21, side: 'RIGHT' },
      { line: 22, side: 'RIGHT' },
    ]);
  });

  it('handles a pure-addition hunk (new file) — all RIGHT, sequential', () => {
    const patch = ['@@ -0,0 +1,3 @@', '+line one', '+line two', '+line three'].join('\n');
    expect(anchorablePositions(patch)).toEqual([
      { line: 1, side: 'RIGHT' },
      { line: 2, side: 'RIGHT' },
      { line: 3, side: 'RIGHT' },
    ]);
  });

  it('handles a pure-deletion hunk — all LEFT, sequential', () => {
    const patch = ['@@ -5,2 +4,0 @@', '-gone one', '-gone two'].join('\n');
    expect(anchorablePositions(patch)).toEqual([
      { line: 5, side: 'LEFT' },
      { line: 6, side: 'LEFT' },
    ]);
  });

  it('ignores a "No newline at end of file" marker and any diff preamble', () => {
    const patch = [
      'diff --git a/f b/f', // preamble — skipped (not in a hunk yet)
      'index abc..def 100644',
      '--- a/f',
      '+++ b/f',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '\\ No newline at end of file', // metadata — not anchorable
    ].join('\n');
    expect(anchorablePositions(patch)).toEqual([
      { line: 1, side: 'LEFT' },
      { line: 1, side: 'RIGHT' },
    ]);
  });

  it('tolerates the count-less single-line header form (@@ -a +c @@)', () => {
    const patch = ['@@ -7 +7 @@', '-x', '+y'].join('\n');
    expect(anchorablePositions(patch)).toEqual([
      { line: 7, side: 'LEFT' },
      { line: 7, side: 'RIGHT' },
    ]);
  });

  it('returns [] for an omitted/empty patch (binary/oversized file)', () => {
    expect(anchorablePositions(undefined)).toEqual([]);
    expect(anchorablePositions('')).toEqual([]);
  });
});

describe('firstAnchorForFile', () => {
  it('prefers the first RIGHT (added/context) line', () => {
    expect(firstAnchorForFile(PATCH)).toEqual({ line: 10, side: 'RIGHT' });
  });

  it('falls back to the first LEFT line when the file is deletion-only', () => {
    const patch = ['@@ -5,2 +4,0 @@', '-gone one', '-gone two'].join('\n');
    expect(firstAnchorForFile(patch)).toEqual({ line: 5, side: 'LEFT' });
  });

  it('returns undefined when there is no anchorable hunk line', () => {
    expect(firstAnchorForFile(undefined)).toBeUndefined();
    expect(firstAnchorForFile('')).toBeUndefined();
  });
});
