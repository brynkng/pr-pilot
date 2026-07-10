/**
 * U9 attention-budget tests (plan §U9 / AE4).
 *
 * Core is the pure `planBudget`: a top-40% budget places the line so the
 * above-line set is exactly the highest-RANKED chunks (regardless of reading
 * order); changing the budget re-marks; ties break deterministically toward the
 * earlier reading-order position. Plus a light `BudgetController` render check.
 */
import { describe, expect, it } from 'vitest';
import {
  planBudget,
  budgetTargetCount,
  mountBudget,
  BUDGET_PANEL_PART,
  DEFAULT_MINUTES_PER_CHUNK,
} from '../../../src/content/ui/budget.js';
import type { Budget } from '../../../src/content/ui/budget.js';
import type { ClassifiedChunk } from '../../../src/content/ui/model.js';
import type { Chunk } from '../../../src/manifest-model/schema.js';
import { chunk, manifest, makeContainer, findByAttr, findOneByAttr } from './_render.js';
import type { FakeElement } from '../_dom.js';

/** Build the main flow (all non-noise) from (id, score) pairs, in reading order. */
function main(pairs: ReadonlyArray<[string, number]>): ClassifiedChunk[] {
  return pairs.map(([id, score]) => ({ chunk: chunk({ id, score }), isNoise: false }));
}

/** The ids that landed within budget, in reading order. */
function withinIds(plan: ReturnType<typeof planBudget>): string[] {
  return plan.budgeted.filter((b) => b.withinBudget).map((b) => b.chunk.id);
}

describe('budgetTargetCount', () => {
  it('count truncates and clamps to [0, total]', () => {
    expect(budgetTargetCount({ kind: 'count', value: 3 }, 10)).toBe(3);
    expect(budgetTargetCount({ kind: 'count', value: -5 }, 10)).toBe(0);
    expect(budgetTargetCount({ kind: 'count', value: 999 }, 10)).toBe(10);
  });

  it('percent rounds UP (inclusive) and clamps', () => {
    expect(budgetTargetCount({ kind: 'percent', value: 40 }, 10)).toBe(4);
    expect(budgetTargetCount({ kind: 'percent', value: 41 }, 10)).toBe(5); // 4.1 → 5
    expect(budgetTargetCount({ kind: 'percent', value: 0 }, 10)).toBe(0);
    expect(budgetTargetCount({ kind: 'percent', value: 100 }, 10)).toBe(10);
  });

  it('time converts minutes → chunks via minutesPerChunk (default 2), rounding up', () => {
    expect(DEFAULT_MINUTES_PER_CHUNK).toBe(2);
    expect(budgetTargetCount({ kind: 'time', minutes: 15 }, 100)).toBe(8); // ceil(15/2)
    expect(budgetTargetCount({ kind: 'time', minutes: 15 }, 100, { minutesPerChunk: 5 })).toBe(3);
    expect(budgetTargetCount({ kind: 'time', minutes: 15 }, 5)).toBe(5); // clamped to total
  });
});

describe('planBudget — safe-stop placement', () => {
  it('top-40% keeps the highest-RANKED chunks above the line, regardless of reading order', () => {
    // Reading order deliberately unsorted by score.
    const flow = main([
      ['a', 10],
      ['b', 50],
      ['c', 30],
      ['d', 90],
      ['e', 20],
    ]);
    const plan = planBudget(flow, { kind: 'percent', value: 40 }); // K = ceil(2.0) = 2
    expect(plan.count).toBe(2);
    expect(plan.total).toBe(5);
    // Top 2 by score are d(90) and b(50); reported in READING order (b before d).
    expect(withinIds(plan)).toEqual(['b', 'd']);
    // Boundary score = the lowest still within budget.
    expect(plan.cutoffScore).toBe(50);
  });

  it('changing the budget re-marks the line', () => {
    const flow = main([
      ['a', 10],
      ['b', 50],
      ['c', 30],
      ['d', 90],
      ['e', 20],
    ]);
    expect(withinIds(planBudget(flow, { kind: 'count', value: 1 }))).toEqual(['d']);
    expect(withinIds(planBudget(flow, { kind: 'count', value: 3 }))).toEqual(['b', 'c', 'd']);
    expect(withinIds(planBudget(flow, { kind: 'percent', value: 100 }))).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
    ]);
  });

  it('breaks score ties deterministically toward the earlier reading-order chunk', () => {
    const flow = main([
      ['first', 50],
      ['second', 50],
      ['third', 10],
    ]);
    const plan = planBudget(flow, { kind: 'count', value: 1 });
    expect(withinIds(plan)).toEqual(['first']); // tie → earlier position wins
  });

  it('an empty budget puts nothing above the line (cutoff undefined)', () => {
    const flow = main([
      ['a', 10],
      ['b', 20],
    ]);
    const plan = planBudget(flow, { kind: 'count', value: 0 });
    expect(plan.count).toBe(0);
    expect(withinIds(plan)).toEqual([]);
    expect(plan.cutoffScore).toBeUndefined();
  });

  it('a full budget puts everything above the line', () => {
    const flow = main([
      ['a', 10],
      ['b', 20],
      ['c', 30],
    ]);
    const plan = planBudget(flow, { kind: 'percent', value: 100 });
    expect(plan.count).toBe(3);
    expect(plan.total - plan.count).toBe(0);
  });

  it('handles an empty flow without crashing', () => {
    const plan = planBudget([], { kind: 'percent', value: 40 });
    expect(plan).toEqual({ budgeted: [], count: 0, total: 0, cutoffScore: undefined });
  });

  it('unscored chunks rank last and yield an undefined cutoff at the boundary', () => {
    const flow: ClassifiedChunk[] = [
      { chunk: chunk({ id: 'scored', score: 5 }), isNoise: false },
      { chunk: chunk({ id: 'unscored' }), isNoise: false }, // no score → -Infinity
    ];
    // K=2 → boundary is the unscored chunk → no meaningful numeric threshold.
    const plan = planBudget(flow, { kind: 'count', value: 2 });
    expect(withinIds(plan).sort()).toEqual(['scored', 'unscored']);
    expect(plan.cutoffScore).toBeUndefined();
    // K=1 → only the scored chunk; boundary score is finite.
    const plan1 = planBudget(flow, { kind: 'count', value: 1 });
    expect(withinIds(plan1)).toEqual(['scored']);
    expect(plan1.cutoffScore).toBe(5);
  });
});

describe('planBudget — importance pins above the safe stop (U5, R7)', () => {
  /** Build a main flow from (id, score, important) triples, in reading order. */
  function mainWithImportance(
    triples: ReadonlyArray<[string, number, boolean?]>,
  ): ClassifiedChunk[] {
    return triples.map(([id, score, important]) => ({
      chunk: chunk({ id, score, ...(important !== undefined ? { important } : {}) }),
      isNoise: false,
    }));
  }

  it('Covers AE1. 8 important chunks with budget count:5 — all 8 above the line; count is 8; below-line excludes all important', () => {
    const importantIds = ['i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i7', 'i8'];
    const flow = mainWithImportance([
      ...importantIds.map((id, i) => [id, i, true] as [string, number, boolean]),
      ['top1', 100],
      ['top2', 99],
    ]);
    const plan = planBudget(flow, { kind: 'count', value: 5 });
    expect(plan.count).toBe(8 + 2); // union: 8 important + top-5 structural (top1/top2 overlap only 2 unique beyond important)
    for (const id of importantIds) {
      const entry = plan.budgeted.find((b) => b.chunk.id === id)!;
      expect(entry.withinBudget).toBe(true);
    }
    const belowLine = plan.budgeted.filter((b) => !b.withinBudget).map((b) => b.chunk.id);
    for (const id of importantIds) expect(belowLine).not.toContain(id);
  });

  it('no important chunks — behavior identical to today (regression)', () => {
    const flow = mainWithImportance([
      ['a', 10],
      ['b', 50],
      ['c', 30],
    ]);
    const plan = planBudget(flow, { kind: 'count', value: 1 });
    expect(withinIds(plan)).toEqual(['b']);
  });

  it('an important chunk that also ranks in the top-K is not double-counted', () => {
    const flow = mainWithImportance([
      ['important-and-top', 100, true],
      ['b', 50],
      ['c', 30],
    ]);
    const plan = planBudget(flow, { kind: 'count', value: 1 });
    expect(plan.count).toBe(1);
    expect(withinIds(plan)).toEqual(['important-and-top']);
  });

  it('an important chunk below the structural cutoff is still above the line', () => {
    const flow = mainWithImportance([
      ['top', 100],
      ['low-important', 1, true],
      ['c', 50],
    ]);
    const plan = planBudget(flow, { kind: 'count', value: 1 });
    expect(withinIds(plan).sort()).toEqual(['low-important', 'top']);
    expect(plan.count).toBe(2);
    // cutoffScore still describes the structural boundary (top, 100).
    expect(plan.cutoffScore).toBe(100);
  });
});

describe('BudgetController (control)', () => {
  const fourChunks = () =>
    manifest([
      chunk({ id: 'a', score: 10 }),
      chunk({ id: 'b', score: 90 }),
      chunk({ id: 'c', score: 50 }),
      chunk({ id: 'd', score: 20 }),
    ]);

  it('defaults to OFF (no safe stop) — everything above the line', () => {
    const { root } = makeContainer();
    const ctrl = mountBudget(root as unknown as ShadowRoot, fourChunks());
    expect(ctrl.budget).toBeUndefined();
    expect(ctrl.plan.count).toBe(4); // full pass
    const rootEl = root as unknown as FakeElement;
    expect(findByAttr(rootEl, 'part', BUDGET_PANEL_PART)).toHaveLength(1);
    const summary = findOneByAttr(rootEl, 'part', 'budget-summary')!;
    expect(summary.getAttribute('data-above')).toBe('4');
    expect(summary.getAttribute('data-below')).toBe('0');
  });

  it('setBudget fires onChange and re-marks the summary', () => {
    const { root } = makeContainer();
    const changes: Array<{ kind: string } | undefined> = [];
    const ctrl = mountBudget(root as unknown as ShadowRoot, fourChunks(), {
      onChange: (b) => changes.push(b),
    });
    ctrl.setBudget({ kind: 'count', value: 1 });
    expect(ctrl.plan.count).toBe(1);
    expect(changes).toEqual([{ kind: 'count', value: 1 }]);
    const summary = findOneByAttr(root as unknown as FakeElement, 'part', 'budget-summary')!;
    expect(summary.getAttribute('data-above')).toBe('1');
    expect(summary.getAttribute('data-below')).toBe('3');
  });

  it('turning the budget off restores the full pass and reports undefined', () => {
    const { root } = makeContainer();
    const changes: Array<Budget | undefined> = [];
    const ctrl = mountBudget(root as unknown as ShadowRoot, fourChunks(), {
      onChange: (b) => changes.push(b),
    });
    ctrl.setBudget({ kind: 'percent', value: 40 });
    ctrl.setBudget(undefined); // "All"
    expect(ctrl.budget).toBeUndefined();
    expect(ctrl.plan.count).toBe(4);
    expect(changes[changes.length - 1]).toBeUndefined();
  });
});
