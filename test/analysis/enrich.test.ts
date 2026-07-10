/**
 * U2 (Mode 2) test scenarios (plan §Implementation Units / U2):
 *  - a line-overlap entry merges onto its chunk; structural facts unchanged
 *  - an entry overlapping two chunks merges onto the larger-overlap chunk
 *  - a symbol-only entry merges onto the matching chunk (via `changedSymbols`,
 *    falling back to a title match for chunks without it); ambiguous symbol
 *    falls back to file-level
 *  - a path absent from the diff drops the entry (issue logged), no throw, others unaffected
 *  - authored title/summary override; authored path/score attempt does NOT override
 *  - empty intent returns chunks unchanged (same references)
 *  - deterministic output across repeated runs
 *
 * Chunks carry TRUE 1-based `line`/`endLine` (as segmentation now produces via
 * `schema.ts`'s `Chunk.line`/`Chunk.endLine`), not the earlier id-encoded
 * start-line approximation.
 */
import { describe, expect, it } from 'vitest';
import { enrichWithIntent, enrichWithIntentDetailed } from '../../src/analysis/enrich.js';
import type { Chunk } from '../../src/manifest-model/schema.js';
import type { IntentFile } from '../../src/manifest-model/intent.js';

function baseChunk(over: Partial<Chunk> & { id: string; path: string }): Chunk {
  return {
    id: over.id,
    contentHash: over.contentHash ?? `hash-${over.id}`,
    path: over.path,
    title: over.title ?? `Chunk ${over.id}`,
    signals: over.signals ?? [],
    provenance: 'structural',
    ...(over.score !== undefined ? { score: over.score } : {}),
    ...(over.previousPath !== undefined ? { previousPath: over.previousPath } : {}),
    ...(over.line !== undefined ? { line: over.line } : {}),
    ...(over.endLine !== undefined ? { endLine: over.endLine } : {}),
    ...(over.changedSymbols !== undefined ? { changedSymbols: over.changedSymbols } : {}),
  };
}

function baseIntent(over: Partial<IntentFile> = {}): IntentFile {
  return {
    schemaVersion: 1,
    capturedAgainst: { owner: 'o', repo: 'r', baseSha: 'base', headSha: 'head' },
    entries: [],
    ...over,
  };
}

describe('enrichWithIntent — anchoring + merge', () => {
  it('merges an entry whose lines overlap exactly one chunk; structural facts stay unchanged', () => {
    // Two chunks in the same file: lines [1,4] (imports) and [5,19] (function).
    const chunkA = baseChunk({
      id: 'a',
      path: 'src/x.ts',
      title: 'Imports (1)',
      score: 3,
      line: 1,
      endLine: 4,
    });
    const chunkB = baseChunk({
      id: 'b',
      path: 'src/x.ts',
      title: 'function validate',
      score: 9,
      line: 5,
      endLine: 19,
    });
    const intent = baseIntent({
      entries: [
        {
          anchor: { path: 'src/x.ts', lines: [6, 10] },
          decision: { chosen: 'Rewrite validate with a guard clause', rationale: 'Handles expired tokens.' },
        },
      ],
    });

    const merged = enrichWithIntent([chunkA, chunkB], intent);
    const mergedB = merged.find((c) => c.id === 'b')!;
    const mergedA = merged.find((c) => c.id === 'a')!;

    expect(mergedB.provenance).toBe('authored');
    expect(mergedB.decision?.chosen).toBe('Rewrite validate with a guard clause');
    expect(mergedB.decision?.rationale).toBe('Handles expired tokens.');
    // Structural facts unchanged.
    expect(mergedB.path).toBe('src/x.ts');
    expect(mergedB.score).toBe(9);
    expect(mergedB.line).toBe(5);
    expect(mergedB.endLine).toBe(19);
    expect(mergedB.title).toBe('function validate'); // no authored title override supplied

    // The other chunk is completely untouched.
    expect(mergedA).toEqual(chunkA);
  });

  it('merges onto the larger-overlap chunk when lines span two chunks', () => {
    const chunkA = baseChunk({ id: 'a', path: 'src/x.ts', title: 'Imports (1)', line: 1, endLine: 4 });
    const chunkB = baseChunk({ id: 'b', path: 'src/x.ts', title: 'function validate', line: 5, endLine: 19 });
    const chunkC = baseChunk({ id: 'c', path: 'src/x.ts', title: 'function other', line: 20, endLine: 30 });
    // [4, 8] overlaps chunkA ([1,4], 1 line) and chunkB ([5,19], 4 lines) -> chunkB wins.
    const intent = baseIntent({
      entries: [{ anchor: { path: 'src/x.ts', lines: [4, 8] }, decision: { chosen: 'x' } }],
    });

    const merged = enrichWithIntent([chunkA, chunkB, chunkC], intent);
    expect(merged.find((c) => c.id === 'b')!.provenance).toBe('authored');
    expect(merged.find((c) => c.id === 'a')!.provenance).toBe('structural');
    expect(merged.find((c) => c.id === 'c')!.provenance).toBe('structural');
  });

  it('merges a symbol-only entry onto the chunk whose changedSymbols matches it exactly', () => {
    const chunkA = baseChunk({
      id: 'a',
      path: 'src/x.ts',
      title: 'function validate',
      changedSymbols: ['validate'],
    });
    const chunkB = baseChunk({
      id: 'b',
      path: 'src/x.ts',
      title: 'function other',
      changedSymbols: ['other'],
    });

    const intent = baseIntent({
      entries: [{ anchor: { path: 'src/x.ts', symbol: 'validate' }, decision: { chosen: 'unique match' } }],
    });
    const merged = enrichWithIntent([chunkA, chunkB], intent);
    expect(merged.find((c) => c.id === 'a')!.decision?.chosen).toBe('unique match');
    expect(merged.find((c) => c.id === 'b')!.provenance).toBe('structural');
  });

  it('falls back to a title match for chunks without changedSymbols; an ambiguous match degrades to file-level', () => {
    // Whole-file/text-fallback chunks carry no changedSymbols (no AST parse).
    const chunkA = baseChunk({ id: 'a', path: 'src/x.ts', title: 'function validate' });
    const chunkB = baseChunk({ id: 'b', path: 'src/x.ts', title: 'function other' });

    const uniqueIntent = baseIntent({
      entries: [{ anchor: { path: 'src/x.ts', symbol: 'validate' }, decision: { chosen: 'unique match' } }],
    });
    const unique = enrichWithIntent([chunkA, chunkB], uniqueIntent);
    expect(unique.find((c) => c.id === 'a')!.decision?.chosen).toBe('unique match');
    expect(unique.find((c) => c.id === 'b')!.provenance).toBe('structural');

    // "function" matches both titles -> ambiguous -> file-level fallback (the
    // representative chunk), never thrown, never silently dropped.
    const ambiguousIntent = baseIntent({
      entries: [{ anchor: { path: 'src/x.ts', symbol: 'function' }, decision: { chosen: 'file-level' } }],
    });
    const ambiguous = enrichWithIntent([chunkA, chunkB], ambiguousIntent);
    const authoredChunks = ambiguous.filter((c) => c.provenance === 'authored');
    expect(authoredChunks).toHaveLength(1);
  });

  it('drops an entry whose path is not in the diff, with a reason, without throwing or affecting others', () => {
    const chunkA = baseChunk({ id: 'a', path: 'src/x.ts' });
    const intent = baseIntent({
      entries: [{ anchor: { path: 'src/does-not-exist.ts', lines: [1, 2] }, decision: { chosen: 'ghost' } }],
    });

    expect(() => enrichWithIntent([chunkA], intent)).not.toThrow();
    const { chunks, issues } = enrichWithIntentDetailed([chunkA], intent);
    expect(chunks).toEqual([chunkA]);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toContain('src/does-not-exist.ts');
  });

  it('authored title/summary override the structural ones; path/score are never overridden', () => {
    const chunkA = baseChunk({ id: 'a', path: 'src/x.ts', title: 'Old title', score: 7 });
    const intent = baseIntent({
      entries: [
        {
          anchor: { path: 'src/x.ts' },
          title: 'New authored title',
          summary: 'New authored summary',
          decision: { chosen: 'y' },
        },
      ],
    });

    const merged = enrichWithIntent([chunkA], intent)[0]!;
    expect(merged.title).toBe('New authored title');
    expect(merged.summary).toBe('New authored summary');
    // Structural-fact guard: path/score are untouched (entries never carry them).
    expect(merged.path).toBe('src/x.ts');
    expect(merged.score).toBe(7);
  });

  it('returns chunks unchanged (same references) when intent is empty or undefined', () => {
    const chunkA = baseChunk({ id: 'a', path: 'src/x.ts' });
    const chunks = [chunkA];

    expect(enrichWithIntent(chunks, baseIntent({ entries: [] }))).toBe(chunks);
    expect(enrichWithIntent(chunks, undefined)).toBe(chunks);
  });

  it('produces deterministic output across repeated runs', () => {
    const chunkA = baseChunk({ id: 'a', path: 'src/x.ts', title: 'function validate', line: 1, endLine: 9 });
    const chunkB = baseChunk({ id: 'b', path: 'src/x.ts', title: 'function other', line: 10, endLine: 20 });
    const intent = baseIntent({
      entries: [
        { anchor: { path: 'src/x.ts', lines: [1, 5] }, decision: { chosen: 'a' } },
        { anchor: { path: 'src/x.ts', lines: [10, 15] }, decision: { chosen: 'b' } },
      ],
    });

    const run1 = enrichWithIntent([chunkA, chunkB], intent);
    const run2 = enrichWithIntent([chunkA, chunkB], intent);
    expect(run1).toEqual(run2);
  });

  it('a chunk with unknown line range (no patch) never wins a line-overlap match but can still win by symbol', () => {
    const noLineChunk = baseChunk({ id: 'nolines', path: 'src/binary.ts', title: 'src/binary.ts' });
    const intent = baseIntent({
      entries: [{ anchor: { path: 'src/binary.ts', lines: [1, 100] }, decision: { chosen: 'irrelevant' } }],
    });
    // No chunk has line/endLine, so the line-overlap match can't fire; falls
    // back to file-level (the only chunk), never throws.
    const merged = enrichWithIntent([noLineChunk], intent);
    expect(merged[0]!.provenance).toBe('authored');
  });
});
