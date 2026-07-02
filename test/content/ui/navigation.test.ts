/**
 * U6 navigation tests (plan §U6 test scenarios):
 *  - next/prev traverses the sequence;
 *  - skip jumps to the top-ranked unreviewed chunk (and past noise);
 *  - why-panel renders the correct reason strings with precise/heuristic labels;
 *  - a provenance badge renders per element;
 *  - a noise node expands to its reason;
 *  - the order toggle re-sequences the walk;
 *  - empty / one-chunk PRs behave.
 *
 * Uses the U2 dependency-free DOM stub via `_render.ts`; the controller exposes
 * queryable state so navigation is asserted directly, and the produced elements
 * are traversed for the render assertions.
 */
import { describe, expect, it } from 'vitest';
import { mountReader } from '../../../src/content/ui/reader.js';
import { CHUNK_ID_ATTR, CURRENT_CHUNK_ATTR } from '../../../src/content/ui/view.js';
import { chunk, findByAttr, findOneByAttr, makeContainer, manifest, noise, signal } from './_render.js';
import type { FakeElement } from '../_dom.js';

describe('linear walk — next/prev (R10)', () => {
  it('traverses the sequence forward and back, clamped at the ends', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a' }), chunk({ id: 'b' }), chunk({ id: 'c' })]);
    const reader = mountReader(root as unknown as ShadowRoot, m);

    expect(reader.currentChunkId).toBe('a');
    reader.next();
    expect(reader.currentChunkId).toBe('b');
    reader.next();
    expect(reader.currentChunkId).toBe('c');
    reader.next(); // clamped at last
    expect(reader.currentChunkId).toBe('c');
    reader.prev();
    expect(reader.currentChunkId).toBe('b');
    reader.prev();
    reader.prev(); // clamped at first
    expect(reader.currentChunkId).toBe('a');
  });

  it('renders exactly one current chunk card, marked with the U7 hook attrs', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', title: 'First' }), chunk({ id: 'b', title: 'Second' })]);
    const reader = mountReader(root as unknown as ShadowRoot, m);
    reader.next();

    const current = findByAttr(root as unknown as FakeElement, CURRENT_CHUNK_ATTR, 'true');
    expect(current).toHaveLength(1);
    expect(current[0]?.getAttribute(CHUNK_ID_ATTR)).toBe('b');
    // The current chunk's title renders.
    expect((root as unknown as FakeElement).collectText()).toContain('Second');
  });
});

describe('keyboard map (R10 keyboard-first)', () => {
  it('j/k advance and retreat; n skips; o toggles order', () => {
    const { root } = makeContainer();
    const m = manifest(
      [chunk({ id: 'a', score: 1 }), chunk({ id: 'b', score: 9 }), chunk({ id: 'c', score: 2 })],
      { causalOrder: ['a', 'b', 'c'], commitOrder: ['c', 'b', 'a'] },
    );
    const reader = mountReader(root as unknown as ShadowRoot, m);

    expect(reader.handleKey('j')).toBe(true);
    expect(reader.currentChunkId).toBe('b');
    expect(reader.handleKey('k')).toBe(true);
    expect(reader.currentChunkId).toBe('a');
    expect(reader.handleKey('ArrowDown')).toBe(true);
    expect(reader.currentChunkId).toBe('b');

    // 'o' toggles to commit order; the same chunk stays selected.
    expect(reader.handleKey('o')).toBe(true);
    expect(reader.order).toBe('commit');
    expect(reader.currentChunkId).toBe('b');

    // An unmapped key is ignored.
    expect(reader.handleKey('x')).toBe(false);
  });

  it('space/n skip to the top-ranked unreviewed chunk', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({ id: 'a', score: 1 }),
      chunk({ id: 'b', score: 9 }),
      chunk({ id: 'c', score: 5 }),
    ]);
    const reader = mountReader(root as unknown as ShadowRoot, m);
    expect(reader.handleKey(' ')).toBe(true);
    expect(reader.currentChunkId).toBe('b');
  });
});

describe('skip-to-next-important (R10)', () => {
  it('jumps to the highest-scored chunk, then to the next best, skipping reviewed', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({ id: 'a', score: 1 }),
      chunk({ id: 'b', score: 9 }),
      chunk({ id: 'c', score: 5 }),
    ]);
    const reader = mountReader(root as unknown as ShadowRoot, m);

    reader.skipToNextImportant();
    expect(reader.currentChunkId).toBe('b'); // top score

    reader.toggleCurrentReviewed(); // mark 'b' reviewed
    reader.skipToNextImportant();
    expect(reader.currentChunkId).toBe('c'); // next best unreviewed
  });

  it('skips past noise (noise is never a skip target)', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({ id: 'a', score: 1 }),
      // A "noise" chunk with a deceptively high score must never be jumped to.
      chunk({ id: 'noisy', score: 999, noise: noise({ reason: 'generated' }) }),
      chunk({ id: 'c', score: 4 }),
    ]);
    const reader = mountReader(root as unknown as ShadowRoot, m);
    reader.skipToNextImportant();
    // 'c' (4) wins among MAIN-flow chunks; 'noisy' is excluded from the walk.
    expect(reader.currentChunkId).toBe('c');
  });
});

describe('why-panel (R11 + KTD3 labels)', () => {
  it('renders the chunk place-in-sequence and each signal reason with its kind', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({
        id: 'a',
        score: 12,
        signals: [
          signal({ id: 'auth-path', kind: 'precise', reason: 'Touches an authentication path.' }),
          signal({
            id: 'within-pr-refs',
            kind: 'heuristic',
            reason: 'Referenced by 2 other changed files in this PR.',
          }),
        ],
      }),
      chunk({ id: 'b' }),
    ]);
    mountReader(root as unknown as ShadowRoot, m);

    const text = (root as unknown as FakeElement).collectText();
    // Place in the wider sequence (R11).
    expect(text).toContain('Chunk 1 of 2');
    // Reason strings render verbatim (textContent).
    expect(text).toContain('Touches an authentication path.');
    expect(text).toContain('Referenced by 2 other changed files in this PR.');

    // Each reason carries a precise/heuristic chip (KTD3 — never mislabeled).
    const kinds = findByAttr(root as unknown as FakeElement, 'data-signal-kind').map((el) =>
      el.getAttribute('data-signal-kind'),
    );
    expect(kinds).toContain('precise');
    expect(kinds).toContain('heuristic');
  });

  it('frames the why as structural for a v1 (all-structural) chunk', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', signals: [signal({ provenance: 'structural' })] })]);
    mountReader(root as unknown as ShadowRoot, m);
    expect((root as unknown as FakeElement).collectText()).toContain('Why this ranks here (structural)');
  });
});

describe('provenance badges (R3 — per element, all rungs)', () => {
  it('renders a Structural badge for a v1 chunk', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', provenance: 'structural' })]);
    mountReader(root as unknown as ShadowRoot, m);
    const badges = findByAttr(root as unknown as FakeElement, 'data-provenance');
    expect(badges.length).toBeGreaterThan(0);
    expect(badges.every((b) => b.getAttribute('data-provenance') === 'structural')).toBe(true);
    expect((root as unknown as FakeElement).collectText()).toContain('Structural');
  });

  it('visibly distinguishes Authored / Inferred when present (not hardcoded structural)', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({
        id: 'a',
        provenance: 'authored',
        signals: [signal({ provenance: 'inferred-retroactive', reason: 'AI-inferred importance.' })],
      }),
    ]);
    mountReader(root as unknown as ShadowRoot, m);
    const values = findByAttr(root as unknown as FakeElement, 'data-provenance').map((b) =>
      b.getAttribute('data-provenance'),
    );
    expect(values).toContain('authored');
    expect(values).toContain('inferred-retroactive');
    const text = (root as unknown as FakeElement).collectText();
    expect(text).toContain('Authored');
    expect(text).toContain('Inferred');
  });
});

describe('noise nodes (R9)', () => {
  it('renders collapsed noise and expands one to reveal its reason', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({ id: 'a' }),
      chunk({
        id: 'lock',
        path: 'package-lock.json',
        noise: noise({ kind: 'generated', reason: 'Lockfile: generated/mechanical churn.' }),
      }),
    ]);
    const reader = mountReader(root as unknown as ShadowRoot, m);

    // The noise node exists and is collapsed initially.
    const before = findOneByAttr(root as unknown as FakeElement, CHUNK_ID_ATTR, 'lock');
    expect(before).toBeTruthy();
    expect(before?.getAttribute('open')).toBeNull();
    expect(reader.isNoiseExpanded('lock')).toBe(false);

    // Expanding reveals the "why demoted" reason and sets the open attribute.
    reader.toggleNoiseNode('lock');
    expect(reader.isNoiseExpanded('lock')).toBe(true);
    const after = findOneByAttr(root as unknown as FakeElement, CHUNK_ID_ATTR, 'lock');
    expect(after?.getAttribute('open')).toBe('');
    expect((root as unknown as FakeElement).collectText()).toContain(
      'Lockfile: generated/mechanical churn.',
    );
  });

  it('toggle-all expands then collapses every noise node (the e key)', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({ id: 'a' }),
      chunk({ id: 'n1', noise: noise() }),
      chunk({ id: 'n2', noise: noise() }),
    ]);
    const reader = mountReader(root as unknown as ShadowRoot, m);

    expect(reader.handleKey('e')).toBe(true);
    expect(reader.isNoiseExpanded('n1')).toBe(true);
    expect(reader.isNoiseExpanded('n2')).toBe(true);
    reader.handleKey('e');
    expect(reader.isNoiseExpanded('n1')).toBe(false);
    expect(reader.isNoiseExpanded('n2')).toBe(false);
  });
});

describe('order toggle (R5 — re-sequences the walk)', () => {
  it('switches causal ↔ commit and re-orders the main flow', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a' }), chunk({ id: 'b' }), chunk({ id: 'c' })], {
      causalOrder: ['c', 'a', 'b'],
      commitOrder: ['a', 'b', 'c'],
    });
    const reader = mountReader(root as unknown as ShadowRoot, m);

    // Causal order leads with 'c'.
    expect(reader.order).toBe('causal');
    expect(reader.currentChunkId).toBe('c');

    // Toggling keeps the SAME chunk selected but re-sequences: 'c' is now at
    // index 2 in commit order.
    reader.toggleOrder();
    expect(reader.order).toBe('commit');
    expect(reader.currentChunkId).toBe('c');
    expect(reader.index).toBe(2);

    // Walking next from here follows commit order (wraps? no — clamped at end).
    reader.prev();
    expect(reader.currentChunkId).toBe('b');
  });
});

describe('reviewed marker (U7 hook groundwork)', () => {
  it('seeds reviewed state from existing verdicts', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a' }), chunk({ id: 'b' })], {
      verdicts: [{ chunkId: 'a', chunkContentHash: 'hash-a', kind: 'approve' }],
    });
    const reader = mountReader(root as unknown as ShadowRoot, m);
    expect(reader.isReviewed('a')).toBe(true);
    expect(reader.isReviewed('b')).toBe(false);
  });

  it('exposes the current chunk id + per-chunk hook attribute for U7 to attach to', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a' })]);
    const reader = mountReader(root as unknown as ShadowRoot, m);
    expect(reader.currentChunkId).toBe('a');
    // The per-chunk container carries a stable id attribute U7 targets.
    const card = findOneByAttr(root as unknown as FakeElement, CHUNK_ID_ATTR, 'a');
    expect(card).toBeTruthy();
  });
});

describe('edge cases — empty and one-chunk PRs', () => {
  it('renders an empty-state message and no current chunk for a PR with no changes', () => {
    const { root } = makeContainer();
    const reader = mountReader(root as unknown as ShadowRoot, manifest([]));
    expect(reader.currentChunkId).toBeUndefined();
    expect(reader.mainCount).toBe(0);
    expect((root as unknown as FakeElement).collectText()).toContain(
      'This pull request has no changes to review.',
    );
  });

  it('handles a one-chunk PR: next/prev/skip are all no-ops that stay on it', () => {
    const { root } = makeContainer();
    const reader = mountReader(root as unknown as ShadowRoot, manifest([chunk({ id: 'only', score: 3 })]));
    expect(reader.currentChunkId).toBe('only');
    reader.next();
    reader.prev();
    reader.skipToNextImportant();
    expect(reader.currentChunkId).toBe('only');
    expect((root as unknown as FakeElement).collectText()).toContain('Chunk 1 of 1');
  });

  it('handles an all-noise PR: empty main flow with a note, noise pile present', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({ id: 'n1', noise: noise({ reason: 'whitespace only' }) }),
      chunk({ id: 'n2', noise: noise({ reason: 'rename' }) }),
    ]);
    const reader = mountReader(root as unknown as ShadowRoot, m);
    expect(reader.currentChunkId).toBeUndefined();
    expect(reader.mainCount).toBe(0);
    const text = (root as unknown as FakeElement).collectText();
    expect(text).toContain('No substantive chunks');
    expect(text).toContain('whitespace only'); // a noise reason still renders
  });
});
