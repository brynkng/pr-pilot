/**
 * U6 — Reader controller (navigation state + keyboard + render orchestration).
 *
 * Owns the mutable reading state over an immutable manifest and re-renders the
 * shadow-DOM overlay on every change:
 *  - the active {@link OrderMode} (causal ↔ commit toggle, R5);
 *  - the current index into the main-flow walk (next/prev, R10);
 *  - skip-to-next-important (jumps to the top-ranked *unreviewed* chunk, past
 *    noise, R10);
 *  - which noise nodes are expanded (R9);
 *  - which chunks are "reviewed" — a v1 marker the reader can toggle so
 *    skip-to-important advances; the authoritative verdict capture is U7, which
 *    attaches to the per-chunk hook this controller renders.
 *
 * Keyboard-first (plan §U6). The controller installs ONE keydown listener on the
 * container (feature-detected) and maps keys to the same methods the on-screen
 * controls call, so mouse and keyboard are equivalent.
 *
 * The controller defers every decision to the pure functions in `model.ts` and
 * all DOM creation to `view.ts` — it holds no PR strings itself and never calls
 * innerHTML, preserving the U6 XSS guarantee.
 */

import type { NarrativeManifest } from '../../manifest-model/schema.js';
import {
  buildWhy,
  clampIndex,
  nextIndex,
  prevIndex,
  projectManifest,
  skipToImportantIndex,
  type ClassifiedChunk,
  type OrderMode,
  type ReaderProjection,
} from './model.js';
import { planBudget, type Budget } from './budget.js';
import {
  append,
  makeButton,
  makeEl,
  orderToggleLabel,
  ownerDocumentOf,
  renderChunkCard,
  renderNoiseNode,
  READER_PART,
  CHUNK_ID_ATTR,
} from './view.js';

/** The container the Reader renders into (a ShadowRoot in production). */
export type ReaderContainer = ShadowRoot | HTMLElement;

/** The keyboard map (documented so tests and the help line stay in sync). */
export const KEY_BINDINGS = {
  /** Advance one chunk in the linear walk. */
  next: ['j', 'ArrowDown'],
  /** Go back one chunk in the linear walk. */
  prev: ['k', 'ArrowUp'],
  /** Skip to the next important (top-ranked, unreviewed) chunk. */
  skip: ['n', ' '],
  /** Toggle the causal ↔ commit order. */
  toggleOrder: ['o'],
  /** Expand/collapse ALL noise nodes. */
  toggleNoise: ['e'],
  /** Mark/unmark the current chunk reviewed (advances skip; U7 owns verdicts). */
  toggleReviewed: ['r'],
} as const;

/** Human-readable keyboard help, derived from {@link KEY_BINDINGS}. */
export const KEYBOARD_HELP =
  'j/↓ next · k/↑ prev · n/space skip to important · o order · e expand noise · r mark reviewed';

/** Reverse-lookup: a key → the action name it triggers (first match wins). */
function actionForKey(key: string): keyof typeof KEY_BINDINGS | undefined {
  for (const action of Object.keys(KEY_BINDINGS) as Array<keyof typeof KEY_BINDINGS>) {
    if ((KEY_BINDINGS[action] as readonly string[]).includes(key)) return action;
  }
  return undefined;
}

/**
 * The Reader controller. Construct with a container + manifest, then it renders
 * immediately. Public methods mutate state and re-render; they are also the
 * targets of the keyboard map and the on-screen controls, so every capability
 * is reachable by mouse AND keyboard (plan §U6 keyboard-first).
 */
export class ReaderController {
  readonly #container: ReaderContainer;
  readonly #manifest: NarrativeManifest;
  #order: OrderMode = 'causal';
  #index = 0;
  readonly #expandedNoise = new Set<string>();
  readonly #reviewed = new Set<string>();
  #projection: ReaderProjection;
  #disposeKeydown: (() => void) | undefined;
  /**
   * The active attention budget (U9). `undefined` = no safe stop (walk the whole
   * main flow — the default, so behavior is unchanged until a budget is set).
   */
  #budget: Budget | undefined = undefined;
  /** The walkable chunks: the whole main flow, or just the above-line set (U9). */
  #walk: ClassifiedChunk[] = [];
  /** Below-the-safe-stop chunks, collapsed (only populated when a budget is set). */
  #below: ClassifiedChunk[] = [];

  constructor(container: ReaderContainer, manifest: NarrativeManifest) {
    this.#container = container;
    this.#manifest = manifest;
    this.#projection = projectManifest(manifest, this.#order);
    this.#recomputeWalk();
    // Seed reviewed-set from any verdicts already recorded (U7/U8 populate these).
    for (const v of manifest.verdicts) this.#reviewed.add(v.chunkId);
    this.#index = this.#walk.length > 0 ? 0 : -1;
    this.#installKeyboard();
    this.render();
  }

  /**
   * Split the main flow into the walkable (above-the-line) set and the collapsed
   * below-the-line pile per the active budget (U9). With no budget the whole main
   * flow is walkable and nothing is below the line.
   */
  #recomputeWalk(): void {
    const main = this.#projection.main;
    if (this.#budget === undefined) {
      this.#walk = main;
      this.#below = [];
      return;
    }
    const plan = planBudget(main, this.#budget);
    const within = new Set<string>();
    for (const b of plan.budgeted) if (b.withinBudget) within.add(b.chunk.id);
    this.#walk = main.filter((e) => within.has(e.chunk.id));
    this.#below = main.filter((e) => !within.has(e.chunk.id));
  }

  // --- queryable state (also the U7 hook surface) ------------------------

  /** The id of the currently-active walkable chunk, or `undefined` if none. */
  get currentChunkId(): string | undefined {
    const entry = this.#walk[this.#index];
    return entry?.chunk.id;
  }

  /** The active order mode (R5). */
  get order(): OrderMode {
    return this.#order;
  }

  /** The active attention budget, or `undefined` when no safe stop is set (U9). */
  get budget(): Budget | undefined {
    return this.#budget;
  }

  /** The current index into the walkable list (`-1` when empty). */
  get index(): number {
    return this.#index;
  }

  /** Number of walkable chunks (above the safe stop, in the active order). */
  get mainCount(): number {
    return this.#walk.length;
  }

  /** Whether a chunk id has been marked reviewed (U7 verdicts also count). */
  isReviewed(chunkId: string): boolean {
    return this.#reviewed.has(chunkId);
  }

  // --- navigation (R10) --------------------------------------------------

  /** Advance one chunk in the linear walk. */
  next(): void {
    this.#index = nextIndex(this.#index, this.#walk.length);
    this.render();
  }

  /** Go back one chunk in the linear walk. */
  prev(): void {
    this.#index = prevIndex(this.#index, this.#walk.length);
    this.render();
  }

  /**
   * Skip to the next important chunk: the highest-scored UNREVIEWED chunk in the
   * main flow after the current position (wrapping), skipping noise (which is
   * not in `main`). No-op when nothing unreviewed remains.
   */
  skipToNextImportant(): void {
    this.#index = skipToImportantIndex(this.#walk, this.#index, (id) => this.#reviewed.has(id));
    this.render();
  }

  /** Select a specific chunk by id (used by clicks / the U7 hook). */
  selectChunk(chunkId: string): void {
    const idx = this.#walk.findIndex((e) => e.chunk.id === chunkId);
    if (idx >= 0) {
      this.#index = idx;
      this.render();
    }
  }

  // --- attention budget & safe stop (U9) ---------------------------------

  /**
   * Set (or clear) the attention budget and re-split the walk (U9, R8). Keeps the
   * current chunk selected when it survives above the line; otherwise falls back
   * to the first above-line chunk. Pass `undefined` to remove the safe stop.
   */
  setBudget(budget: Budget | undefined): void {
    const currentId = this.currentChunkId;
    this.#budget = budget;
    this.#recomputeWalk();
    const idx = currentId !== undefined ? this.#walk.findIndex((e) => e.chunk.id === currentId) : -1;
    this.#index = idx >= 0 ? idx : this.#walk.length > 0 ? 0 : -1;
    this.render();
  }

  // --- order toggle (R5) -------------------------------------------------

  /**
   * Toggle causal ↔ commit order and re-sequence the walk, keeping the SAME
   * chunk selected (so the reviewer does not lose their place when the order
   * changes). Falls back to clamping if the current chunk is absent in the new
   * order (it always is present — only the position differs).
   */
  toggleOrder(): void {
    const currentId = this.currentChunkId;
    this.#order = this.#order === 'causal' ? 'commit' : 'causal';
    this.#projection = projectManifest(this.#manifest, this.#order);
    this.#recomputeWalk();
    if (currentId !== undefined) {
      const idx = this.#walk.findIndex((e) => e.chunk.id === currentId);
      this.#index = idx >= 0 ? idx : clampIndex(this.#index, this.#walk.length);
    } else {
      this.#index = this.#walk.length > 0 ? 0 : -1;
    }
    this.render();
  }

  // --- noise (R9) --------------------------------------------------------

  /** Expand or collapse a single noise node by chunk id. */
  toggleNoiseNode(chunkId: string): void {
    if (this.#expandedNoise.has(chunkId)) this.#expandedNoise.delete(chunkId);
    else this.#expandedNoise.add(chunkId);
    this.render();
  }

  /** Expand every noise node if any is collapsed; otherwise collapse all. */
  toggleAllNoise(): void {
    const allExpanded =
      this.#projection.noise.length > 0 &&
      this.#projection.noise.every((e) => this.#expandedNoise.has(e.chunk.id));
    if (allExpanded) {
      this.#expandedNoise.clear();
    } else {
      for (const e of this.#projection.noise) this.#expandedNoise.add(e.chunk.id);
    }
    this.render();
  }

  /** Whether a given noise node is currently expanded. */
  isNoiseExpanded(chunkId: string): boolean {
    return this.#expandedNoise.has(chunkId);
  }

  // --- reviewed marker (v1; U7 owns authoritative verdicts) --------------

  /** Toggle the reviewed marker for the current chunk (advances skip target). */
  toggleCurrentReviewed(): void {
    const id = this.currentChunkId;
    if (id === undefined) return;
    if (this.#reviewed.has(id)) this.#reviewed.delete(id);
    else this.#reviewed.add(id);
    this.render();
  }

  // --- keyboard ----------------------------------------------------------

  /** Dispatch a raw key to its action (public so tests can drive it directly). */
  handleKey(key: string): boolean {
    const action = actionForKey(key);
    if (!action) return false;
    switch (action) {
      case 'next':
        this.next();
        return true;
      case 'prev':
        this.prev();
        return true;
      case 'skip':
        this.skipToNextImportant();
        return true;
      case 'toggleOrder':
        this.toggleOrder();
        return true;
      case 'toggleNoise':
        this.toggleAllNoise();
        return true;
      case 'toggleReviewed':
        this.toggleCurrentReviewed();
        return true;
      default: {
        const exhaustive: never = action;
        return Boolean(exhaustive);
      }
    }
  }

  /** Install the single keydown listener on the container (feature-detected). */
  #installKeyboard(): void {
    const target = this.#container as unknown as {
      addEventListener?: (type: string, handler: (ev: KeyboardEvent) => void) => void;
      removeEventListener?: (type: string, handler: (ev: KeyboardEvent) => void) => void;
    };
    if (typeof target.addEventListener !== 'function') return;
    const handler = (ev: KeyboardEvent): void => {
      // Never hijack keys while the user types into a field (U7 note fields).
      const t = ev.target as { tagName?: string; isContentEditable?: boolean } | null;
      const tag = t?.tagName?.toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || t?.isContentEditable) return;
      const handled = this.handleKey(ev.key);
      if (handled && typeof ev.preventDefault === 'function') ev.preventDefault();
    };
    target.addEventListener('keydown', handler);
    this.#disposeKeydown = () => target.removeEventListener?.('keydown', handler);
  }

  /** Remove listeners (used by tests / re-mount). */
  dispose(): void {
    this.#disposeKeydown?.();
    this.#disposeKeydown = undefined;
  }

  // --- rendering ---------------------------------------------------------

  /** Re-render the whole overlay from current state. Idempotent. */
  render(): void {
    const doc = ownerDocumentOf(this.#container);
    const container = this.#container as unknown as {
      replaceChildren: (...nodes: unknown[]) => void;
      appendChild: (n: unknown) => unknown;
    };
    container.replaceChildren();

    const root = makeEl(doc, 'section', {
      className: 'prnr-reader',
      attrs: { part: READER_PART, 'data-order': this.#order },
    });

    append(root, this.#renderHeader(doc), this.#renderToolbar(doc));

    // Empty PR.
    if (this.#projection.main.length === 0 && this.#projection.noise.length === 0) {
      append(
        root,
        makeEl(doc, 'p', {
          text: 'This pull request has no changes to review.',
          className: 'prnr-empty',
          attrs: { part: 'empty' },
        }),
      );
      container.appendChild(root);
      return;
    }

    append(
      root,
      this.#renderCurrentChunk(doc),
      this.#renderBelowLineSection(doc),
      this.#renderNoiseSection(doc),
    );
    container.appendChild(root);
    this.#focusCurrent();
  }

  /** Compact PR identity line (the panel bar already titles the tool). */
  #renderHeader(doc: Parameters<typeof makeEl>[0]): HTMLElement {
    const header = makeEl(doc, 'header', { className: 'prnr-header', attrs: { part: 'header' } });
    // h1 kept as the landmark heading (visually hidden — the panel bar shows it).
    append(header, makeEl(doc, 'h1', { text: 'PR Pilot', className: 'prnr-title' }));
    // PR identity — owner/repo/#number are GitHub-derived; textContent-safe.
    const pr = this.#manifest.pr;
    append(
      header,
      makeEl(doc, 'p', {
        text: `${pr.owner}/${pr.repo} #${pr.number}`,
        className: 'prnr-pr',
        attrs: { part: 'pr-ref' },
      }),
    );
    return header;
  }

  /**
   * The command bar: a compact, sticky two-row control cluster (each control
   * mirrors a key binding). Row 1 is the primary walk — Prev · position · Next
   * (primary) · Skip; row 2 is secondary — order, noise, and a collapsible key
   * reference. Keeping the walk controls tight and at the top means the current
   * chunk + its code sit as high in the panel as possible, which is what matters
   * when the panel is docked beside the GitHub diff.
   */
  #renderToolbar(doc: Parameters<typeof makeEl>[0]): HTMLElement {
    const bar = makeEl(doc, 'nav', { className: 'prnr-toolbar', attrs: { part: 'toolbar' } });

    // Row 1 — the primary linear walk. Position is the hero orientation.
    const primary = makeEl(doc, 'div', { className: 'prnr-cmd-row prnr-cmd-primary' });
    const progress =
      this.#walk.length > 0 ? `${this.#index + 1} / ${this.#walk.length}` : '0 / 0';
    append(
      primary,
      makeButton(doc, { text: '◀ Prev', action: 'prev', className: 'prnr-btn prnr-btn-nav', onClick: () => this.prev() }),
      makeEl(doc, 'span', {
        text: progress,
        className: 'prnr-progress',
        attrs: { part: 'progress', 'aria-label': 'Position in walk' },
      }),
      makeButton(doc, { text: 'Next ▶', action: 'next', className: 'prnr-btn prnr-btn-nav prnr-btn-submit', onClick: () => this.next() }),
      makeButton(doc, {
        text: '⏭ Important',
        action: 'skip',
        className: 'prnr-btn prnr-btn-skip',
        onClick: () => this.skipToNextImportant(),
      }),
    );
    append(bar, primary);

    // Row 2 — secondary controls: order, noise, and the key reference.
    const secondary = makeEl(doc, 'div', { className: 'prnr-cmd-row prnr-cmd-secondary' });
    append(
      secondary,
      makeButton(doc, {
        text: orderToggleLabel(this.#order),
        action: 'toggle-order',
        onClick: () => this.toggleOrder(),
      }),
    );
    if (this.#projection.noise.length > 0) {
      append(
        secondary,
        makeButton(doc, {
          text: `Noise (e) · ${this.#projection.noise.length}`,
          action: 'toggle-noise',
          onClick: () => this.toggleAllNoise(),
        }),
      );
    }
    // Keyboard reference, collapsed by default — reference material, not chrome.
    const keys = makeEl(doc, 'details', { className: 'prnr-keys', attrs: { part: 'keys' } });
    append(
      keys,
      makeEl(doc, 'summary', { text: '⌨ Keys', className: 'prnr-keys-summary' }),
      makeEl(doc, 'p', { text: KEYBOARD_HELP, className: 'prnr-help', attrs: { part: 'help' } }),
    );
    append(secondary, keys);
    append(bar, secondary);

    return bar;
  }

  /** The current chunk card (or a "reviewed everything" note). */
  #renderCurrentChunk(doc: Parameters<typeof makeEl>[0]): HTMLElement {
    const wrap = makeEl(doc, 'div', { className: 'prnr-flow', attrs: { part: 'flow' } });
    const entry = this.#walk[this.#index];
    if (!entry) {
      // Nothing walkable: an all-noise PR, or a budget that put everything below
      // the line. Either way, point the reviewer at where the content went.
      const text =
        this.#below.length > 0
          ? 'Nothing above the safe stop — widen the attention budget to bring chunks above the line.'
          : 'No substantive chunks — everything here is mechanical (see noise below).';
      append(wrap, makeEl(doc, 'p', { text, className: 'prnr-flow-empty' }));
      return wrap;
    }
    const chunk = entry.chunk;
    const why = buildWhy(chunk, this.#index + 1, this.#walk.length);
    const card = renderChunkCard(doc, chunk, {
      position: this.#index + 1,
      total: this.#walk.length,
      isCurrent: true,
      why,
      // Re-selecting the current chunk re-runs the page-driver sync (wrapped by
      // attachVerdictSync in the content script), scrolling GitHub back to this
      // chunk's code — the manual counterpart to auto-reveal on navigation.
      onReveal: () => this.selectChunk(chunk.id),
    });
    // Reviewed marker line — reflects state; the U7 verdict controls mount here.
    const reviewed = this.#reviewed.has(chunk.id);
    append(
      card,
      makeEl(doc, 'p', {
        text: reviewed ? 'Marked reviewed ✓' : 'Not yet reviewed',
        className: reviewed ? 'prnr-reviewed prnr-reviewed-yes' : 'prnr-reviewed',
        attrs: { part: 'reviewed-state', 'data-reviewed': reviewed ? 'true' : 'false' },
      }),
      makeButton(doc, {
        text: reviewed ? 'Unmark reviewed (r)' : 'Mark reviewed (r)',
        action: 'toggle-reviewed',
        onClick: () => this.toggleCurrentReviewed(),
      }),
    );
    append(wrap, card);
    return wrap;
  }

  /**
   * The collapsed "below the safe stop" pile (U9, R8): the lower-consequence
   * chunks the active budget pushed below the line. Distinct from noise — these
   * are substantive, just deprioritized — so they render as their own expandable
   * list, and the reviewer widens the budget to bring them back into the walk.
   * Empty (and rendered as nothing) when no budget is set.
   */
  #renderBelowLineSection(doc: Parameters<typeof makeEl>[0]): HTMLElement {
    const section = makeEl(doc, 'section', {
      className: 'prnr-belowline-section',
      attrs: { part: 'belowline-section' },
    });
    if (this.#below.length === 0) return section;

    const details = makeEl(doc, 'details', {
      className: 'prnr-belowline',
      attrs: { part: 'belowline' },
    });
    append(
      details,
      makeEl(doc, 'summary', {
        text: `Below the safe stop — ${this.#below.length} lower-consequence chunk${this.#below.length === 1 ? '' : 's'} (raise the budget to include them)`,
        className: 'prnr-belowline-summary',
        attrs: { part: 'belowline-summary', 'data-below': String(this.#below.length) },
      }),
    );
    const list = makeEl(doc, 'ol', { className: 'prnr-belowline-list', attrs: { part: 'belowline-list' } });
    for (const entry of this.#below) {
      append(
        list,
        makeEl(doc, 'li', {
          // Chunk title is PR-derived → textContent only (U6 XSS guarantee).
          text: entry.chunk.title,
          className: 'prnr-belowline-item',
          attrs: { part: 'belowline-item', 'data-chunk-id': entry.chunk.id },
        }),
      );
    }
    append(details, list);
    append(section, details);
    return section;
  }

  /** The collapsed noise pile (R9), each node expandable to its reason. */
  #renderNoiseSection(doc: Parameters<typeof makeEl>[0]): HTMLElement {
    const section = makeEl(doc, 'section', {
      className: 'prnr-noise-section',
      attrs: { part: 'noise-section' },
    });
    if (this.#projection.noise.length === 0) return section;

    append(
      section,
      makeEl(doc, 'h2', {
        text: `Collapsed as mechanical noise (${this.#projection.noise.length})`,
        className: 'prnr-noise-heading',
      }),
    );
    for (const entry of this.#projection.noise) {
      const node = renderNoiseNode(doc, entry.chunk, {
        expanded: this.#expandedNoise.has(entry.chunk.id),
      });
      // Wire the disclosure's toggle when the environment supports it; the stub
      // simply renders a static <details> and tests call toggleNoiseNode directly.
      const withListener = node as unknown as {
        addEventListener?: (type: string, handler: () => void) => void;
      };
      if (typeof withListener.addEventListener === 'function') {
        withListener.addEventListener('toggle', () => {
          // Reflect the native disclosure state back into the controller without
          // a full re-render loop (guard against feedback by only syncing state).
          this.#syncNoiseExpansion(entry.chunk.id, node);
        });
      }
      append(section, node);
    }
    return section;
  }

  /** Read a native <details> open state back into the expanded set. */
  #syncNoiseExpansion(chunkId: string, node: unknown): void {
    const open = (node as { open?: boolean }).open === true;
    if (open) this.#expandedNoise.add(chunkId);
    else this.#expandedNoise.delete(chunkId);
  }

  /** Move focus to the current chunk card (feature-detected; a11y + keyboard). */
  #focusCurrent(): void {
    const id = this.currentChunkId;
    if (id === undefined) return;
    const container = this.#container as unknown as {
      querySelector?: (sel: string) => { focus?: () => void } | null;
    };
    if (typeof container.querySelector !== 'function') return;
    // Attribute selector uses only our own id value; escape quotes defensively.
    const safeId = id.replace(/["\\]/g, '\\$&');
    const el = container.querySelector(`[${CHUNK_ID_ATTR}="${safeId}"]`);
    el?.focus?.();
  }
}

/**
 * Mount the Reader into a container and return the controller (so callers — and
 * later U7 — can drive it programmatically). This is the single entry point
 * `renderManifest` calls.
 */
export function mountReader(container: ReaderContainer, manifest: NarrativeManifest): ReaderController {
  return new ReaderController(container, manifest);
}
