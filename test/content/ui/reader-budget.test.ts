/**
 * U9 safe-stop integration into the Reader walk (plan §U9 / R8).
 *
 * A budget restricts the linear walk to the above-the-line (highest-ranked)
 * chunks and collapses the rest into a "below the safe stop" pile; clearing the
 * budget restores the full walk. The current chunk is preserved across budget
 * changes when it survives above the line.
 */
import { describe, expect, it } from 'vitest';
import { mountReader } from '../../../src/content/ui/reader.js';
import { chunk, findByAttr, findOneByAttr, makeContainer, manifest } from './_render.js';
import type { FakeElement } from '../_dom.js';

/** Reading order a,b,c,d; scores make b(90) > c(50) > d(20) > a(10). */
function scored() {
  return manifest([
    chunk({ id: 'a', score: 10 }),
    chunk({ id: 'b', score: 90 }),
    chunk({ id: 'c', score: 50 }),
    chunk({ id: 'd', score: 20 }),
  ]);
}

describe('Reader — attention budget & safe stop (U9)', () => {
  it('defaults to no budget: the whole flow is walkable, nothing below the line', () => {
    const { root } = makeContainer();
    const reader = mountReader(root as unknown as ShadowRoot, scored());
    expect(reader.budget).toBeUndefined();
    expect(reader.mainCount).toBe(4);
    expect(findByAttr(root as unknown as FakeElement, 'part', 'belowline')).toHaveLength(0);
  });

  it('a top-2 budget walks only the two highest-ranked, in reading order', () => {
    const { root } = makeContainer();
    const reader = mountReader(root as unknown as ShadowRoot, scored());
    reader.setBudget({ kind: 'count', value: 2 });
    expect(reader.mainCount).toBe(2);
    // Above the line = b(90), c(50); reading order keeps b before c.
    expect(reader.currentChunkId).toBe('b'); // 'a' fell below → first above-line
    reader.next();
    expect(reader.currentChunkId).toBe('c');
    reader.next(); // clamped — the walk is only the above-line set
    expect(reader.currentChunkId).toBe('c');
  });

  it('renders the below-the-line pile with the demoted chunks', () => {
    const { root } = makeContainer();
    const reader = mountReader(root as unknown as ShadowRoot, scored());
    reader.setBudget({ kind: 'count', value: 2 });
    const rootEl = root as unknown as FakeElement;
    expect(findByAttr(rootEl, 'part', 'belowline')).toHaveLength(1);
    const summary = findOneByAttr(rootEl, 'part', 'belowline-summary')!;
    expect(summary.getAttribute('data-below')).toBe('2');
    // The two demoted chunks (a, d) are listed by title.
    const items = findByAttr(rootEl, 'part', 'belowline-item').map((i) => i.getAttribute('data-chunk-id'));
    expect(items.sort()).toEqual(['a', 'd']);
  });

  it('preserves the current chunk across a budget change when it stays above the line', () => {
    const { root } = makeContainer();
    const reader = mountReader(root as unknown as ShadowRoot, scored());
    reader.selectChunk('b');
    expect(reader.currentChunkId).toBe('b');
    reader.setBudget({ kind: 'count', value: 2 }); // b is top-ranked → stays
    expect(reader.currentChunkId).toBe('b');
  });

  it('clearing the budget restores the full walk (current chunk kept)', () => {
    const { root } = makeContainer();
    const reader = mountReader(root as unknown as ShadowRoot, scored());
    reader.setBudget({ kind: 'count', value: 2 });
    reader.next(); // → 'c'
    reader.setBudget(undefined);
    expect(reader.mainCount).toBe(4);
    expect(reader.currentChunkId).toBe('c');
    expect(findByAttr(root as unknown as FakeElement, 'part', 'belowline')).toHaveLength(0);
  });

  it('a percent budget mirrors the equivalent count (top 40% of 4 = 2)', () => {
    const { root } = makeContainer();
    const reader = mountReader(root as unknown as ShadowRoot, scored());
    reader.setBudget({ kind: 'percent', value: 40 });
    expect(reader.mainCount).toBe(2);
  });

  it('U5: an important chunk below the structural cutoff still appears in the walk after setBudget', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({ id: 'a', score: 10, important: true }), // below the top-1 cutoff, but important
      chunk({ id: 'b', score: 90 }),
      chunk({ id: 'c', score: 50 }),
      chunk({ id: 'd', score: 20 }),
    ]);
    const reader = mountReader(root as unknown as ShadowRoot, m);
    reader.setBudget({ kind: 'count', value: 1 });
    // Union of top-1 (b) and important (a) → 2 above the line, in reading order.
    expect(reader.mainCount).toBe(2);
    const rootEl = root as unknown as FakeElement;
    const ids = findByAttr(rootEl, 'part', 'chunk').map((c) => c.getAttribute('data-prnr-chunk-id'));
    expect(ids).toContain('a');
  });
});
