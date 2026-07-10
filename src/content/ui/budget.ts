/**
 * U9 — Attention budget & safe stop (R8, AE4).
 *
 * Lets a reviewer bound their effort with a defensible stopping point: they set a
 * budget (top-N chunks, a top percentage, or a time box) and the Reader places a
 * "safe stop" line so that everything ABOVE the line is the highest-consequence
 * work, and everything below is collapsed/expandable. The point is a guarantee:
 * if you only have time for a fraction of the PR, the fraction you read is the
 * fraction that matters most.
 *
 * The heart of the unit is {@link planBudget} — a PURE function over the ranked
 * main-flow chunks (U5 scores, U6 projection). It ranks by score (ties broken
 * deterministically by reading-order position, matching the ranker) and marks the
 * top-K as within-budget. {@link BudgetController} is a thin control that lets the
 * reviewer pick a budget and reports the plan; the actual collapse of below-line
 * chunks happens IN the Reader (`reader.ts` consumes {@link planBudget} via its
 * `setBudget`), so there is a single source of truth for the partition.
 *
 * SECURITY: like the rest of the Reader UI, every PR-derived string renders via
 * `textContent` through `view.ts` helpers — never `innerHTML`.
 */

import type { Chunk, NarrativeManifest } from '../../manifest-model/schema.js';
import { projectManifest, type ClassifiedChunk, type OrderMode } from './model.js';
import { append, makeEl, makeButton, ownerDocumentOf, type El } from './view.js';
import type { ReaderContainer } from './reader.js';

/**
 * A reviewer's attention budget. `count` = the top-N most important chunks;
 * `percent` = the top N% of chunks (0–100); `time` = a minutes box converted to
 * a chunk count via {@link BudgetOptions.minutesPerChunk}. All three resolve to a
 * target count K of highest-ranked chunks to keep above the safe stop.
 */
export type Budget =
  | { readonly kind: 'count'; readonly value: number }
  | { readonly kind: 'percent'; readonly value: number }
  | { readonly kind: 'time'; readonly minutes: number };

/** Tuning for {@link planBudget}. */
export interface BudgetOptions {
  /** Rough minutes a reviewer spends per chunk, for the `time` budget. Default 2. */
  readonly minutesPerChunk?: number;
}

/** A main-flow chunk tagged with whether it falls within the budget (above the line). */
export interface BudgetedChunk {
  readonly chunk: Chunk;
  /** `true` when this chunk is among the top-K highest-ranked (above the safe stop). */
  readonly withinBudget: boolean;
}

/** The computed safe-stop placement over a main flow. */
export interface BudgetPlan {
  /** Every main-flow chunk, in READING order, tagged above/below the line. */
  readonly budgeted: readonly BudgetedChunk[];
  /** How many chunks are within budget (above the line). */
  readonly count: number;
  /** Total main-flow chunks considered. */
  readonly total: number;
  /**
   * The score at the safe-stop boundary — the lowest score still within budget.
   * `undefined` when the budget is empty (K=0) or the boundary chunk is unscored
   * (no meaningful numeric threshold to state).
   */
  readonly cutoffScore: number | undefined;
}

/** Default minutes-per-chunk estimate for a `time` budget. */
export const DEFAULT_MINUTES_PER_CHUNK = 2;

/** A chunk's aggregate score, treating an absent score as -Infinity (never wins). */
function scoreOf(chunk: Chunk): number {
  return typeof chunk.score === 'number' ? chunk.score : Number.NEGATIVE_INFINITY;
}

/** Clamp `n` into `[lo, hi]`. */
function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Resolve a {@link Budget} to a target count K of chunks to keep above the line,
 * clamped to `[0, total]`. `percent`/`time` round UP (ceil) so a nonzero budget
 * always covers at least the stated fraction — a "top 40%" pass is inclusive.
 */
export function budgetTargetCount(budget: Budget, total: number, options: BudgetOptions = {}): number {
  const perChunk = options.minutesPerChunk ?? DEFAULT_MINUTES_PER_CHUNK;
  let k: number;
  switch (budget.kind) {
    case 'count':
      k = Math.trunc(budget.value);
      break;
    case 'percent':
      k = Math.ceil((total * budget.value) / 100);
      break;
    case 'time':
      k = perChunk > 0 ? Math.ceil(budget.minutes / perChunk) : total;
      break;
    default: {
      const exhaustive: never = budget;
      k = Number(exhaustive);
    }
  }
  return clamp(Number.isFinite(k) ? k : 0, 0, total);
}

/**
 * Place the safe stop over `main` (the ordered, noise-free main flow from
 * {@link projectManifest}). Ranks chunks by score descending; ties break toward
 * the EARLIER reading-order position (deterministic, matching the ranker's own
 * stable order — see U5/`skipToImportantIndex`). The top-K become within-budget.
 * The returned list preserves the original READING order (the budget marks which
 * chunks are above/below the line; it does not reorder the walk).
 *
 * Author-mode annotations (feat/author-mode-annotations U5, R7, AE1): every
 * chunk with `important === true` is ALWAYS within-budget, regardless of the
 * top-K structural cutoff — the budget becomes a floor, not a ceiling, when
 * importance exceeds it. The above-line set is the UNION of important chunks
 * and the top-K structural chunks (an important chunk that also ranks in the
 * top-K is not double-counted). `count` reflects that union's size;
 * `cutoffScore` still describes the structural boundary alone.
 */
export function planBudget(
  main: readonly ClassifiedChunk[],
  budget: Budget,
  options: BudgetOptions = {},
): BudgetPlan {
  const total = main.length;
  const k = budgetTargetCount(budget, total, options);

  // Rank by (score desc, original index asc) so ties are deterministic.
  const ranked = main
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => scoreOf(b.entry.chunk) - scoreOf(a.entry.chunk) || a.index - b.index);

  const withinIndices = new Set<number>();
  for (let i = 0; i < k; i += 1) {
    const r = ranked[i];
    if (r) withinIndices.add(r.index);
  }
  // Author-important chunks are pinned above the line unconditionally (union,
  // not a re-rank): the structural cutoff below is untouched by this.
  main.forEach((entry, index) => {
    if (entry.chunk.important === true) withinIndices.add(index);
  });

  const budgeted: BudgetedChunk[] = main.map((entry, index) => ({
    chunk: entry.chunk,
    withinBudget: withinIndices.has(index),
  }));

  // Boundary score: the lowest score still within budget (the K-th ranked).
  // Describes the STRUCTURAL cutoff only — unaffected by importance pinning.
  let cutoffScore: number | undefined;
  if (k > 0) {
    const boundary = ranked[k - 1];
    const s = boundary ? scoreOf(boundary.entry.chunk) : Number.NEGATIVE_INFINITY;
    cutoffScore = Number.isFinite(s) ? s : undefined;
  }

  return { budgeted, count: withinIndices.size, total, cutoffScore };
}

// ---------------------------------------------------------------------------
// UI control
// ---------------------------------------------------------------------------

/** `part` names for host-page/test targeting. */
export const BUDGET_PANEL_PART = 'budget-panel';
export const SAFE_STOP_PART = 'budget-summary';

/** Budget modes the control offers. `off` = no safe stop (walk everything). */
type BudgetMode = 'off' | 'percent' | 'count' | 'time';

const BUDGET_MODES: ReadonlyArray<{ mode: BudgetMode; label: string }> = [
  { mode: 'off', label: 'All' },
  { mode: 'percent', label: 'Top %' },
  { mode: 'count', label: 'Top N' },
  { mode: 'time', label: 'Minutes' },
];

/** Options for {@link mountBudget}. */
export interface MountBudgetOptions {
  /** Fired whenever the reviewer changes the budget (`undefined` = safe stop off). */
  onChange?: (budget: Budget | undefined) => void;
  /** Planning tuning (e.g. `minutesPerChunk` for a time budget). */
  planOptions?: BudgetOptions;
  /** Order the underlying main flow is projected in (default `causal`). */
  order?: OrderMode;
}

/**
 * The attention-budget control. Renders the mode buttons (All / Top % / Top N /
 * Minutes) + a value stepper, and a one-line summary of where the safe stop
 * currently falls. Changing the budget fires {@link MountBudgetOptions.onChange}
 * so the host can push it into the Reader (which does the actual collapse).
 * Owns its own container; independent of the Reader's re-renders.
 */
export class BudgetController {
  readonly #container: ReaderContainer;
  readonly #manifest: NarrativeManifest;
  readonly #order: OrderMode;
  readonly #planOptions: BudgetOptions;
  readonly #onChange: ((budget: Budget | undefined) => void) | undefined;
  #budget: Budget | undefined = undefined; // default: safe stop OFF (walk all)
  /** Whether the mode controls are expanded (collapsed by default — one line). */
  #expanded = false;

  constructor(container: ReaderContainer, manifest: NarrativeManifest, options: MountBudgetOptions = {}) {
    this.#container = container;
    this.#manifest = manifest;
    this.#order = options.order ?? 'causal';
    this.#planOptions = options.planOptions ?? {};
    this.#onChange = options.onChange;
    this.render();
  }

  /** The active budget (`undefined` = no safe stop). */
  get budget(): Budget | undefined {
    return this.#budget;
  }

  /** The safe-stop plan for the current budget (a full pass when off). */
  get plan(): BudgetPlan {
    const { main } = projectManifest(this.#manifest, this.#order);
    return planBudget(main, this.#budget ?? { kind: 'percent', value: 100 }, this.#planOptions);
  }

  /** Set the budget, notify the host, and re-render. */
  setBudget(budget: Budget | undefined): void {
    this.#budget = budget;
    this.#onChange?.(budget);
    this.render();
  }

  /** Re-render the control + summary. Idempotent. */
  render(): void {
    const doc = ownerDocumentOf(this.#container);
    const container = this.#container as unknown as {
      replaceChildren: (...nodes: unknown[]) => void;
      appendChild: (n: unknown) => unknown;
    };
    container.replaceChildren();
    const panel = makeEl(doc, 'section', {
      className: this.#expanded ? 'prnr-budget prnr-budget-expanded' : 'prnr-budget',
      attrs: { part: BUDGET_PANEL_PART, 'aria-label': 'Attention budget' },
    });
    // Compact bar (always present): label + a disclosure toggle showing the
    // active mode + the one-line summary. The full mode controls unfold below
    // only when expanded, so the budget costs a single line at rest.
    const compact = makeEl(doc, 'div', { className: 'prnr-budget-bar' });
    append(
      compact,
      makeEl(doc, 'span', { text: 'Attention budget', className: 'prnr-budget-label' }),
      makeButton(doc, {
        text: `${this.#activeModeLabel()} ${this.#expanded ? '▴' : '▾'}`,
        action: 'budget-toggle',
        className: this.#budget ? 'prnr-btn prnr-budget-active' : 'prnr-btn',
        onClick: () => {
          this.#expanded = !this.#expanded;
          this.render();
        },
      }),
      this.#renderSummary(doc),
    );
    append(panel, compact);
    if (this.#expanded) append(panel, this.#renderControl(doc));
    container.appendChild(panel);
  }

  /** The active mode (`off` when no budget is set). */
  #mode(): BudgetMode {
    return this.#budget?.kind ?? 'off';
  }

  /** Human label for the active mode, shown on the compact disclosure toggle. */
  #activeModeLabel(): string {
    const active = this.#mode();
    const base = BUDGET_MODES.find((m) => m.mode === active)?.label ?? 'All';
    return this.#budget ? `${base}: ${this.#valueLabel()}` : base;
  }

  /** Mode buttons + (when a bounded mode is active) a −/value/+ stepper. */
  #renderControl(doc: Parameters<typeof makeEl>[0]): El {
    const row = makeEl(doc, 'div', {
      className: 'prnr-budget-control',
      attrs: { part: 'budget-control', role: 'group', 'aria-label': 'Budget' },
    });

    const activeMode = this.#mode();
    for (const { mode, label } of BUDGET_MODES) {
      const active = activeMode === mode;
      const btn = makeButton(doc, {
        text: active ? `${label} ✓` : label,
        action: `budget-${mode}`,
        className: active ? 'prnr-btn prnr-budget-active' : 'prnr-btn',
        onClick: () => this.setBudget(this.#defaultFor(mode)),
      });
      btn.setAttribute('data-budget-mode', mode);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      append(row, btn);
    }

    if (this.#budget !== undefined) {
      append(
        row,
        makeButton(doc, { text: '−', action: 'budget-decrement', className: 'prnr-btn', onClick: () => this.#step(-1) }),
        makeEl(doc, 'span', {
          text: this.#valueLabel(),
          className: 'prnr-budget-value',
          attrs: { part: 'budget-value', 'data-budget-value': String(this.#currentValue()) },
        }),
        makeButton(doc, { text: '+', action: 'budget-increment', className: 'prnr-btn', onClick: () => this.#step(1) }),
      );
    }
    return row;
  }

  /** One-line summary of where the safe stop falls. */
  #renderSummary(doc: Parameters<typeof makeEl>[0]): El {
    const plan = this.plan;
    const below = plan.total - plan.count;
    let text: string;
    if (this.#budget === undefined) {
      text = `all ${plan.total} chunk${plan.total === 1 ? '' : 's'}`;
    } else {
      const cutoff = plan.cutoffScore !== undefined ? ` · score ≥ ${plan.cutoffScore}` : '';
      text = `${plan.count} of ${plan.total} above the line · ${below} below${cutoff}`;
    }
    return makeEl(doc, 'p', {
      text,
      className: 'prnr-budget-summary',
      attrs: {
        part: SAFE_STOP_PART,
        'data-above': String(plan.count),
        'data-below': String(below),
      },
    });
  }

  /** The budget for a chosen mode (`off` → undefined; else a sensible default). */
  #defaultFor(mode: BudgetMode): Budget | undefined {
    switch (mode) {
      case 'off':
        return undefined;
      case 'percent':
        return { kind: 'percent', value: 40 };
      case 'count':
        return { kind: 'count', value: 5 };
      case 'time':
        return { kind: 'time', minutes: 15 };
      default: {
        const exhaustive: never = mode;
        return exhaustive;
      }
    }
  }

  /** The active budget's numeric value (percent, count, or minutes); 0 when off. */
  #currentValue(): number {
    if (this.#budget === undefined) return 0;
    return this.#budget.kind === 'time' ? this.#budget.minutes : this.#budget.value;
  }

  /** A human label for the current value, e.g. `40%`, `5 chunks`, `15 min`. */
  #valueLabel(): string {
    if (this.#budget === undefined) return '';
    switch (this.#budget.kind) {
      case 'percent':
        return `${this.#budget.value}%`;
      case 'count':
        return `${this.#budget.value} chunk${this.#budget.value === 1 ? '' : 's'}`;
      case 'time':
        return `${this.#budget.minutes} min`;
    }
  }

  /** Step the active budget's value by `delta` (× a per-mode step), clamped ≥ 0. */
  #step(delta: number): void {
    if (this.#budget === undefined) return;
    const step = this.#budget.kind === 'percent' ? 10 : this.#budget.kind === 'time' ? 5 : 1;
    const next = Math.max(0, this.#currentValue() + delta * step);
    if (this.#budget.kind === 'time') this.setBudget({ kind: 'time', minutes: next });
    else this.setBudget({ kind: this.#budget.kind, value: next });
  }
}

/** Mount the attention-budget control into a container. Returns the controller. */
export function mountBudget(
  container: ReaderContainer,
  manifest: NarrativeManifest,
  options: MountBudgetOptions = {},
): BudgetController {
  return new BudgetController(container, manifest, options);
}
