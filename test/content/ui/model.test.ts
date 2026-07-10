/**
 * U6 model tests — the pure, DOM-free reading logic (plan §U6; R3/R5/R9/R10/R11).
 *
 * These exercise partitioning (main vs noise), order resolution (causal/commit),
 * next/prev/skip navigation, the why-panel view-model, and provenance labeling —
 * with no DOM, so the reasoning is verified independently of rendering.
 */
import { describe, expect, it } from 'vitest';
import {
  buildWhy,
  clampIndex,
  nextIndex,
  orderIds,
  prevIndex,
  projectManifest,
  provenanceLabel,
  skipToImportantIndex,
} from '../../../src/content/ui/model.js';
import { chunk, manifest, noise, signal } from './_render.js';

describe('provenanceLabel (R3 — renders all rungs, not just structural)', () => {
  it('maps every provenance rung to its human label', () => {
    expect(provenanceLabel('structural')).toBe('Structural');
    expect(provenanceLabel('inferred-retroactive')).toBe('Inferred');
    expect(provenanceLabel('authored')).toBe('Authored');
  });
});

describe('projectManifest (R5 order + R9 noise partition)', () => {
  it('splits main-flow chunks from collapsed noise', () => {
    const m = manifest([
      chunk({ id: 'a' }),
      chunk({ id: 'b', noise: noise({ reason: 'lockfile churn' }) }),
      chunk({ id: 'c' }),
    ]);
    const proj = projectManifest(m, 'causal');
    expect(proj.main.map((e) => e.chunk.id)).toEqual(['a', 'c']);
    expect(proj.noise.map((e) => e.chunk.id)).toEqual(['b']);
    expect(proj.main.every((e) => !e.isNoise)).toBe(true);
    expect(proj.noise.every((e) => e.isNoise)).toBe(true);
  });

  it('resolves the walk in the selected order (causal vs commit)', () => {
    const m = manifest([chunk({ id: 'a' }), chunk({ id: 'b' }), chunk({ id: 'c' })], {
      causalOrder: ['c', 'a', 'b'],
      commitOrder: ['a', 'b', 'c'],
    });
    expect(projectManifest(m, 'causal').main.map((e) => e.chunk.id)).toEqual(['c', 'a', 'b']);
    expect(projectManifest(m, 'commit').main.map((e) => e.chunk.id)).toEqual(['a', 'b', 'c']);
  });

  it('keeps the noise pile stable across an order toggle', () => {
    const m = manifest(
      [
        chunk({ id: 'a' }),
        chunk({ id: 'n1', noise: noise() }),
        chunk({ id: 'b' }),
        chunk({ id: 'n2', noise: noise() }),
      ],
      { causalOrder: ['b', 'a'], commitOrder: ['a', 'b'] },
    );
    expect(projectManifest(m, 'causal').noise.map((e) => e.chunk.id)).toEqual(['n1', 'n2']);
    expect(projectManifest(m, 'commit').noise.map((e) => e.chunk.id)).toEqual(['n1', 'n2']);
  });

  it('skips dangling ids and appends order-omitted chunks (never loses a chunk)', () => {
    const m = manifest([chunk({ id: 'a' }), chunk({ id: 'b' }), chunk({ id: 'c' })], {
      // References a missing id 'zzz' and omits 'c'.
      causalOrder: ['b', 'zzz'],
      commitOrder: ['a', 'b', 'c'],
    });
    // 'b' first (ordered), then 'a' and 'c' appended in manifest order.
    expect(projectManifest(m, 'causal').main.map((e) => e.chunk.id)).toEqual(['b', 'a', 'c']);
  });

  it('handles an all-noise PR (empty main flow)', () => {
    const m = manifest([chunk({ id: 'n1', noise: noise() }), chunk({ id: 'n2', noise: noise() })]);
    const proj = projectManifest(m, 'causal');
    expect(proj.main).toEqual([]);
    expect(proj.noise.map((e) => e.chunk.id)).toEqual(['n1', 'n2']);
  });
});

describe('projectManifest — importance overrides noise + orders first (U6, R7/R8)', () => {
  it('Covers AE2. a chunk with noise + important:true is in main, absent from the noise pile', () => {
    const m = manifest([
      chunk({ id: 'a' }),
      chunk({ id: 'lockfile', noise: noise({ reason: 'lockfile churn' }), important: true }),
      chunk({ id: 'c' }),
    ]);
    const proj = projectManifest(m, 'causal');
    expect(proj.main.map((e) => e.chunk.id)).toContain('lockfile');
    expect(proj.noise.map((e) => e.chunk.id)).not.toContain('lockfile');
  });

  it('a non-important noise chunk is still in the noise pile (regression)', () => {
    const m = manifest([
      chunk({ id: 'a' }),
      chunk({ id: 'b', noise: noise() }),
      chunk({ id: 'c' }),
    ]);
    const proj = projectManifest(m, 'causal');
    expect(proj.noise.map((e) => e.chunk.id)).toEqual(['b']);
  });

  it('two important chunks appear first in main, in their original relative order', () => {
    const m = manifest([
      chunk({ id: 'a' }),
      chunk({ id: 'important1', important: true }),
      chunk({ id: 'b' }),
      chunk({ id: 'important2', important: true }),
    ]);
    const proj = projectManifest(m, 'causal');
    expect(proj.main.map((e) => e.chunk.id)).toEqual(['important1', 'important2', 'a', 'b']);
  });

  it('the important-first invariant holds across an order toggle', () => {
    const m = manifest(
      [
        chunk({ id: 'a' }),
        chunk({ id: 'important1', important: true }),
        chunk({ id: 'b' }),
      ],
      { causalOrder: ['a', 'important1', 'b'], commitOrder: ['b', 'important1', 'a'] },
    );
    expect(projectManifest(m, 'causal').main.map((e) => e.chunk.id)).toEqual(['important1', 'a', 'b']);
    expect(projectManifest(m, 'commit').main.map((e) => e.chunk.id)).toEqual(['important1', 'b', 'a']);
  });
});

describe('orderIds', () => {
  it('reads the right sequence list per mode', () => {
    const m = manifest([chunk({ id: 'a' }), chunk({ id: 'b' })], {
      causalOrder: ['b', 'a'],
      commitOrder: ['a', 'b'],
    });
    expect(orderIds(m, 'causal')).toEqual(['b', 'a']);
    expect(orderIds(m, 'commit')).toEqual(['a', 'b']);
  });
});

describe('clampIndex / nextIndex / prevIndex (R10 linear walk bounds)', () => {
  it('clamps into range and returns -1 for an empty list', () => {
    expect(clampIndex(5, 3)).toBe(2);
    expect(clampIndex(-2, 3)).toBe(0);
    expect(clampIndex(1, 3)).toBe(1);
    expect(clampIndex(0, 0)).toBe(-1);
  });

  it('next advances but never past the last chunk', () => {
    expect(nextIndex(0, 3)).toBe(1);
    expect(nextIndex(2, 3)).toBe(2); // clamped at end
  });

  it('prev retreats but never before the first chunk', () => {
    expect(prevIndex(2, 3)).toBe(1);
    expect(prevIndex(0, 3)).toBe(0); // clamped at start
  });
});

describe('skipToImportantIndex (R10 — top-ranked unreviewed, past noise)', () => {
  const none = (): boolean => false;

  it('jumps to the highest-scored chunk after the current position', () => {
    const main = [
      { chunk: chunk({ id: 'a', score: 1 }), isNoise: false },
      { chunk: chunk({ id: 'b', score: 9 }), isNoise: false },
      { chunk: chunk({ id: 'c', score: 5 }), isNoise: false },
    ];
    // From index 0, the top-scored unreviewed is 'b' (score 9) at index 1.
    expect(skipToImportantIndex(main, 0, none)).toBe(1);
  });

  it('skips chunks already reviewed and lands on the next best unreviewed', () => {
    const main = [
      { chunk: chunk({ id: 'a', score: 1 }), isNoise: false },
      { chunk: chunk({ id: 'b', score: 9 }), isNoise: false },
      { chunk: chunk({ id: 'c', score: 5 }), isNoise: false },
    ];
    const reviewed = new Set(['b']);
    // 'b' (9) is reviewed → next best unreviewed is 'c' (5) at index 2.
    expect(skipToImportantIndex(main, 0, (id) => reviewed.has(id))).toBe(2);
  });

  it('treats an unscored chunk as lowest priority', () => {
    const main = [
      { chunk: chunk({ id: 'a', score: 3 }), isNoise: false },
      { chunk: chunk({ id: 'b' }), isNoise: false }, // no score
    ];
    // From -1 (nothing selected), 'a' (score 3) beats the unscored 'b'.
    expect(skipToImportantIndex(main, -1, none)).toBe(0);
  });

  it('returns the clamped current index when nothing unreviewed remains', () => {
    const main = [
      { chunk: chunk({ id: 'a', score: 1 }), isNoise: false },
      { chunk: chunk({ id: 'b', score: 9 }), isNoise: false },
    ];
    const reviewed = new Set(['a', 'b']);
    expect(skipToImportantIndex(main, 1, (id) => reviewed.has(id))).toBe(1);
  });

  it('returns -1 on an empty main flow', () => {
    expect(skipToImportantIndex([], 0, none)).toBe(-1);
  });
});

describe('buildWhy (R11 — reasons + place in sequence + KTD3 labels)', () => {
  it('assembles place-in-sequence, score, and per-signal reasons with kinds', () => {
    const c = chunk({
      id: 'a',
      score: 12,
      provenance: 'structural',
      signals: [
        signal({ id: 'auth-path', kind: 'precise', reason: 'Touches an auth path.' }),
        signal({ id: 'within-pr-refs', kind: 'heuristic', reason: 'Referenced by 2 files.' }),
      ],
    });
    const why = buildWhy(c, 2, 5);
    expect(why.position).toBe(2);
    expect(why.total).toBe(5);
    expect(why.score).toBe(12);
    expect(why.reasons).toEqual([
      { id: 'auth-path', kind: 'precise', reason: 'Touches an auth path.', provenance: 'structural' },
      {
        id: 'within-pr-refs',
        kind: 'heuristic',
        reason: 'Referenced by 2 files.',
        provenance: 'structural',
      },
    ]);
  });

  it('flags structuralOnly for a v1 (all-structural) chunk', () => {
    const c = chunk({ id: 'a', provenance: 'structural', signals: [signal({ provenance: 'structural' })] });
    expect(buildWhy(c, 1, 1).structuralOnly).toBe(true);
  });

  it('is NOT structuralOnly when the chunk or a signal is authored/inferred', () => {
    const authoredChunk = chunk({ id: 'a', provenance: 'authored', signals: [] });
    expect(buildWhy(authoredChunk, 1, 1).structuralOnly).toBe(false);

    const inferredSignal = chunk({
      id: 'b',
      provenance: 'structural',
      signals: [signal({ provenance: 'inferred-retroactive' })],
    });
    expect(buildWhy(inferredSignal, 1, 1).structuralOnly).toBe(false);
  });

  it('handles a chunk with no signals (score omitted)', () => {
    const why = buildWhy(chunk({ id: 'a' }), 1, 1);
    expect(why.reasons).toEqual([]);
    expect(why.score).toBeUndefined();
  });
});
