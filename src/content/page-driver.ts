/**
 * U11 — Page driver: point the reviewer at the real code on GitHub.
 *
 * As the Reader walks the narrative, this scrolls GitHub's diff view to the
 * current chunk and flashes a highlight, so the panel and the page stay in
 * lockstep. Two anchors, both verified live on the new `/changes` React diff
 * view (and compatible with classic `/files`):
 *
 *  - FILE: the file's diff container has `id="diff-<sha256(path)>"`. Always
 *    present, so we scroll here first (which also forces GitHub to render the
 *    file's virtualized rows).
 *  - LINE: within a rendered file, the new-side line cell carries
 *    `data-line-number="<n>"` (class `new-diff-line-number`). We target the
 *    chunk's true new-file line and scroll+highlight its row. Because rows are
 *    virtualized, we retry briefly after scrolling the file in; if the row never
 *    materializes we fall back to the file-level highlight.
 *
 * The legacy `#diff-<hash>R<line>` URL anchor does NOT work on the new view
 * (verified: it renders/scrolls nothing), so we drive the DOM instead of the URL.
 *
 * SECURITY: the only PR-derived input is the file path, hashed to a hex id
 * (`diff-<64 hex>`) before touching the DOM, and a numeric line. Attacker
 * content never reaches `innerHTML` or a selector. The injected stylesheet is
 * static.
 */

import type { Chunk } from '../manifest-model/schema.js';
import type { OverlayInsets } from './ui/overlay.js';

/** Inclusive new-file line ranges to focus (a chunk's changed windows). */
type Ranges = ReadonlyArray<readonly [number, number]>;

/** Outcome of a reveal attempt (drives the caller's "open the diff tab" nudge). */
export type RevealStatus =
  | 'revealed' // scrolled to + highlighted the file container
  | 'not-found' // on a diff view, but this file's container isn't present
  | 'no-diff-view' // no diff containers at all (e.g. the Conversation tab)
  | 'unavailable'; // no chunk/path or no crypto/DOM to work with

const STYLE_ID = 'prnr-page-driver-style';
const FOCUS_CLASS = 'prnr-page-focus';
/** Spotlight classes: dim other files, dim the current file's non-focus rows. */
const DIM_CLASS = 'prnr-dim';
const DIM_ROWS_CLASS = 'prnr-dim-rows';
const FOCUS_LINE_CLASS = 'prnr-focus-line';
/** Only a real file container has this id shape (`diff-` + sha256 hex). */
const FILE_ID_RE = /^diff-[0-9a-f]{64}$/;
/** Skip the cross-file dim above this many files (huge PRs) — within-file only. */
const MAX_DIM_FILES = 200;
/** Cap focus-row marking so a giant chunk can't spin (rows are rendered-only). */
const MAX_FOCUS_ROWS = 400;
/**
 * How many times to re-check for the chunk's row after scrolling the file in.
 * GitHub renders each file's rows lazily once it enters the viewport, so the
 * target row often isn't in the DOM on the first pass; we retry (breaking as
 * soon as it appears) up to ~2s before falling back to the file container.
 */
const LINE_RETRIES = 12;
/** Delay between line-row re-checks (ms). */
const LINE_RETRY_MS = 160;
/**
 * After scrolling the target into place, GitHub keeps rendering nearby rows and
 * expanding placeholder heights, which shifts the target out from under us. We
 * re-scroll a few times until it settles inside the band (or give up).
 */
const SETTLE_TRIES = 5;
/** Delay between settle re-scrolls (ms). */
const SETTLE_MS = 140;
/**
 * Top space to keep clear of GitHub's OWN sticky chrome (PR header + file
 * toolbar) when the overlay isn't docked over the top. When it IS docked over
 * the top, the overlay's reported inset supersedes this and we add only a small
 * gap below it.
 */
const GH_STICKY_CLEARANCE = 72;
/** Gap left below the overlay when it reserves the top, so content isn't flush. */
const DOCK_GAP = 8;
/** No reserved space — the default when the overlay geometry is unavailable. */
const NO_INSETS: OverlayInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/** Static highlight + spotlight styling injected into the host page once. */
const PAGE_CSS = `
.${FOCUS_CLASS} {
  outline: 2px solid #4493f8 !important;
  outline-offset: 3px;
  border-radius: 6px;
  scroll-margin-top: 90px;
  animation: prnr-page-focus-flash 1.6s ease-out;
}
@keyframes prnr-page-focus-flash {
  0%   { box-shadow: 0 0 0 4px rgba(68,147,248,0.55); }
  100% { box-shadow: 0 0 0 4px rgba(68,147,248,0); }
}
/* Spotlight: gray out other files + the current file's non-focus rows.
   grayscale desaturates the syntax colors to gray (rather than just fading to
   the page background); opacity then softens it. */
.${DIM_CLASS} {
  filter: grayscale(1) !important;
  opacity: 0.5 !important;
  transition: opacity 0.2s ease, filter 0.2s ease;
}
.${DIM_ROWS_CLASS} tr:not(.${FOCUS_LINE_CLASS}) {
  filter: grayscale(1);
  opacity: 0.45;
  transition: opacity 0.2s ease, filter 0.2s ease;
}
.${FOCUS_LINE_CLASS} { background: rgba(68,147,248,0.12) !important; }
`;

/** Resolve after `ms`, using the host window's timer (guarded for the stub). */
function delay(win: Window, ms: number): Promise<void> {
  const set = (win as { setTimeout?: (fn: () => void, ms: number) => number }).setTimeout;
  if (typeof set !== 'function') return Promise.resolve();
  return new Promise((resolve) => set.call(win, resolve, ms));
}

/**
 * Find the NEW-side line-number cell for `line` belonging to file `hex`.
 *
 * On the current `/changes` view a file's rows are NOT reliably inside its
 * `#diff-<hex>` container (that element can be a header-only skeleton, and
 * unrendered files even carry duplicate-id regions), but every new-side cell
 * carries `data-grid-cell-id="diff-<hex>…"`, so we scope by that prefix across
 * the whole document. Falls back to the classic within-container lookup for the
 * older `/files` view (no `data-grid-cell-id`). Returns undefined when the row
 * isn't rendered (virtualized off-screen).
 */
function findLineRow(doc: Document, fileEl: Element, hex: string, line: number): Element | undefined {
  const docQ = (sel: string): Element | null =>
    (doc as { querySelector?: (s: string) => Element | null }).querySelector?.(sel) ?? null;
  const fileQ = (sel: string): Element | null =>
    (fileEl as { querySelector?: (s: string) => Element | null }).querySelector?.(sel) ?? null;
  const cell =
    docQ(
      `.new-diff-line-number[data-line-number="${line}"][data-grid-cell-id^="diff-${hex}"]`,
    ) ??
    fileQ(`.new-diff-line-number[data-line-number="${line}"]`) ??
    fileQ(`[data-line-number="${line}"]`);
  if (!cell) return undefined;
  const row = (cell as { closest?: (s: string) => Element | null }).closest?.('tr');
  return row ?? cell;
}

/** Smooth-scroll an element into view at the given block position (guarded). */
function scrollIntoView(el: Element, block: 'start' | 'center'): void {
  (el as { scrollIntoView?: (o: ScrollIntoViewOptions) => void }).scrollIntoView?.({
    behavior: 'smooth',
    block,
  });
}

/**
 * Scroll `el` into the viewport band NOT covered by the overlay. `block: 'start'`
 * lands its top just below the reserved top space (the overlay's top inset, or
 * GitHub's sticky chrome when the overlay is elsewhere); `block: 'center'`
 * centers it within the visible band (viewport minus the top/bottom insets), so
 * a top- or bottom-docked panel never hides the target.
 *
 * Uses ABSOLUTE `scrollTo`, not relative `scrollBy`: reveal scrolls twice (file
 * container, then the target row once its lazily-rendered rows exist), and two
 * in-flight relative smooth-scrolls stack and cancel — the net movement was ~0,
 * so the page never followed across files. An absolute target is idempotent:
 * the second call simply retargets the first. Falls back to native
 * `scrollIntoView` when the window can't scroll or the element can't be measured
 * (the test stub, older engines).
 */
function scrollIntoBand(win: Window, el: Element, insets: OverlayInsets, block: 'start' | 'center'): void {
  const rect = (el as { getBoundingClientRect?: () => DOMRect }).getBoundingClientRect?.();
  const scrollTo = (win as { scrollTo?: (o: ScrollToOptions) => void }).scrollTo;
  const viewportH = win.innerHeight ?? 0;
  if (!rect || typeof scrollTo !== 'function' || !viewportH) {
    scrollIntoView(el, block);
    return;
  }
  // The top of the usable band: below the overlay if it's docked there (+ a gap),
  // otherwise below GitHub's own sticky header/toolbar.
  const bandTop = insets.top > 0 ? insets.top + DOCK_GAP : GH_STICKY_CLEARANCE;
  const bandBottom = viewportH - insets.bottom;
  // `rect.top` is viewport-relative; add the current scroll offset to get the
  // element's absolute position, then place it at the band top (or centre).
  const currentTop = (win as { scrollY?: number }).scrollY ?? 0;
  const offsetInViewport =
    block === 'center'
      ? rect.top + rect.height / 2 - (bandTop + bandBottom) / 2
      : rect.top - bandTop;
  // Instant, not smooth: a smooth animation is still in flight when the settle
  // loop re-measures, and it competes with GitHub's own lazy-render scroll
  // adjustments — the jump plus the focus flash is the feedback.
  scrollTo.call(win, { top: currentTop + offsetInViewport, left: 0, behavior: 'instant' });
}

/**
 * Whether `el` currently sits within the usable viewport band (accounting for
 * the overlay's reserved edges). Used to stop the reveal settle loop once the
 * target has stopped moving. Assumes settled when it can't be measured (stub).
 */
function isInBand(win: Window, el: Element, insets: OverlayInsets): boolean {
  const rect = (el as { getBoundingClientRect?: () => DOMRect }).getBoundingClientRect?.();
  const viewportH = win.innerHeight ?? 0;
  if (!rect || !viewportH) return true;
  const bandTop = insets.top > 0 ? insets.top + DOCK_GAP : GH_STICKY_CLEARANCE;
  const bandBottom = viewportH - insets.bottom;
  return rect.top >= bandTop - 8 && rect.top <= bandBottom;
}

/** Flash the focus highlight on `el`, restarting the animation each time. */
function highlight(el: Element): void {
  el.classList?.remove(FOCUS_CLASS);
  // Force a reflow so re-adding the class replays the flash (guarded for stub).
  void (el as { offsetWidth?: number }).offsetWidth;
  el.classList?.add(FOCUS_CLASS);
}

/** Hex SHA-256 of `input` (matches GitHub's `diff-<hash>` file anchor scheme). */
async function sha256Hex(input: string): Promise<string | undefined> {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (!subtle) return undefined;
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Inject the static highlight stylesheet into the page head once (idempotent). */
function ensureStyle(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const head = doc.head ?? doc.getElementsByTagName('head')[0];
  if (!head) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = PAGE_CSS;
  head.appendChild(style);
}

/** Whether the page currently shows a GitHub diff (any `diff-<...>` container). */
function hasDiffView(doc: Document): boolean {
  return doc.querySelector('[id^="diff-"]') !== null;
}

/**
 * Create a page driver bound to the host `window`. `reveal(chunk)` scrolls to and
 * highlights the chunk's file on the page; `dispose()` clears any highlight. The
 * driver is a no-op-with-status where the DOM/crypto surface is unavailable, so
 * it never throws into the Reader's navigation path.
 */
export function createPageDriver(
  win: Window,
  opts: { spotlight?: boolean; getInsets?: () => OverlayInsets } = {},
): {
  reveal(chunk: Chunk | undefined): Promise<RevealStatus>;
  setSpotlightEnabled(enabled: boolean): void;
  dispose(): void;
} {
  const doc = win.document;
  const getInsets = opts.getInsets ?? ((): OverlayInsets => NO_INSETS);
  let current: Element | undefined;
  // Whether the "gray out everything else" spotlight is on (user pref; default on).
  let spotlightEnabled = opts.spotlight !== false;
  // Spotlight bookkeeping so we can undo exactly what we set on the next reveal.
  let dimmedFiles: Element[] = [];
  // The focused file's row container(s) — plural because an unrendered file can
  // carry duplicate `#diff-<hex>` regions and we can't yet tell which fills.
  let dimRowsFiles: Element[] = [];
  let focusRows: Element[] = [];
  // Rows already marked focus, so the re-scan on each render pass is idempotent.
  let focusSeen = new Set<Element>();
  // Watches the diff for rows GitHub renders lazily (each file's diff renders
  // on demand, well after reveal runs), so the focus range fills in as they
  // appear rather than freezing at whatever was rendered up front.
  let rowObserver: { disconnect(): void } | undefined;
  // While a spotlight is active, a capture-phase click on any grayed region
  // dismisses it (clicking the bright focus lines does not).
  let dismissHandler: ((e: Event) => void) | undefined;

  /** Remove the spotlight (dim + focus-row marks) applied by a prior reveal. */
  function clearSpotlight(): void {
    rowObserver?.disconnect();
    rowObserver = undefined;
    for (const f of dimmedFiles) f.classList?.remove(DIM_CLASS);
    dimmedFiles = [];
    for (const f of dimRowsFiles) f.classList?.remove(DIM_ROWS_CLASS);
    dimRowsFiles = [];
    for (const r of focusRows) r.classList?.remove(FOCUS_LINE_CLASS);
    focusRows = [];
    focusSeen = new Set<Element>();
    if (dismissHandler) {
      (doc as { removeEventListener?: (t: string, h: (e: Event) => void, c: boolean) => void })
        .removeEventListener?.('click', dismissHandler, true);
      dismissHandler = undefined;
    }
  }

  function clear(): void {
    current?.classList?.remove(FOCUS_CLASS);
    current = undefined;
    clearSpotlight();
  }

  /** All row containers for file `hex` (plural: duplicate-id regions can exist). */
  function fileRegions(hex: string): Element[] {
    const qsa = (doc as { querySelectorAll?: (s: string) => ArrayLike<Element> }).querySelectorAll;
    if (typeof qsa === 'function') return Array.from(qsa.call(doc, `[id="diff-${hex}"]`));
    const el = doc.getElementById?.(`diff-${hex}`);
    return el ? [el] : [];
  }

  /**
   * The NEW-side line-number cells belonging to file `hex`, across the whole
   * document. Prefers the `/changes` view's global `data-grid-cell-id` scoping
   * (rows aren't reliably inside `#diff-<hex>` there), and falls back to cells
   * within the file's own container(s) for the classic `/files` view. Never
   * mixes in bare `[data-line-number]` cells globally — old-side numbers are
   * old-file lines and would match wrong rows across files.
   */
  function newSideCellsForFile(hex: string): Element[] {
    const docQsa = (doc as { querySelectorAll?: (s: string) => ArrayLike<Element> }).querySelectorAll;
    if (typeof docQsa === 'function') {
      const scoped = Array.from(
        docQsa.call(doc, `.new-diff-line-number[data-line-number][data-grid-cell-id^="diff-${hex}"]`),
      );
      if (scoped.length > 0) return scoped;
    }
    const cells: Element[] = [];
    for (const region of fileRegions(hex)) {
      const rQsa = (region as { querySelectorAll?: (s: string) => ArrayLike<Element> })
        .querySelectorAll;
      if (typeof rQsa !== 'function') continue;
      let found = Array.from(rQsa.call(region, '.new-diff-line-number[data-line-number]'));
      if (found.length === 0) found = Array.from(rQsa.call(region, '[data-line-number]'));
      cells.push(...found);
    }
    return cells;
  }

  /** Whether new-file line `ln` falls inside any inclusive range. */
  function inRanges(ln: number, ranges: Ranges): boolean {
    for (const [a, b] of ranges) if (ln >= a && ln <= b) return true;
    return false;
  }

  /**
   * The row of the LOWEST-numbered rendered NEW-side line within `ranges` for
   * file `hex` — the top of the chunk's changed code as actually shown in the
   * diff. A structural chunk starts at its declaration line (e.g. `export
   * function Scene` at line 50), but that line is usually unchanged and lives in
   * a collapsed gap, so it is NOT a diff row; the chunk's first CHANGED line is.
   * Scrolling there shows the reviewer the chunk's actual diff instead of parking
   * at the file top. Returns undefined until at least one such row has rendered.
   */
  function firstRenderedRowInRange(hex: string, ranges: Ranges): Element | undefined {
    let best: Element | undefined;
    let bestLine = Infinity;
    for (const cell of newSideCellsForFile(hex)) {
      const raw = (cell as { getAttribute?: (n: string) => string | null }).getAttribute?.(
        'data-line-number',
      );
      const ln = raw != null ? Number(raw) : NaN;
      if (!Number.isFinite(ln) || ln >= bestLine || !inRanges(ln, ranges)) continue;
      const row = (cell as { closest?: (s: string) => Element | null }).closest?.('tr');
      if (row) {
        best = row;
        bestLine = ln;
      }
    }
    return best;
  }

  /**
   * Mark every currently-rendered NEW-side row of file `hex` whose line falls in
   * any of `ranges` as focus (bright), skipping rows already marked. Idempotent
   * and re-runnable: called once up front and again from the row observer as
   * GitHub renders the file's rows (they load lazily, after reveal), so scrolling
   * into the range keeps lighting up rows instead of leaving them dimmed.
   */
  function markFocusRows(hex: string, ranges: Ranges): void {
    if (focusRows.length >= MAX_FOCUS_ROWS) return;
    for (const cell of newSideCellsForFile(hex)) {
      if (focusRows.length >= MAX_FOCUS_ROWS) break;
      const raw = (cell as { getAttribute?: (n: string) => string | null }).getAttribute?.(
        'data-line-number',
      );
      const ln = raw != null ? Number(raw) : NaN;
      if (!Number.isFinite(ln) || !inRanges(ln, ranges)) continue;
      const row = (cell as { closest?: (s: string) => Element | null }).closest?.('tr');
      if (row && !focusSeen.has(row)) {
        row.classList?.add(FOCUS_LINE_CLASS);
        focusRows.push(row);
        focusSeen.add(row);
      }
    }
  }

  /** Dim file `hex`'s row container(s) so their non-focus rows gray out. */
  function dimCurrentFileRows(hex: string): void {
    for (const region of fileRegions(hex)) {
      if (dimRowsFiles.includes(region)) continue;
      region.classList?.add(DIM_ROWS_CLASS);
      dimRowsFiles.push(region);
    }
  }

  /**
   * Gray out everything except the chunk's line range: dim sibling file
   * containers, dim the current file's non-focus rows, and mark the range's
   * rows as focus. The dim is a CSS class on the file's row container(s), so
   * rows that render later inherit it automatically; a MutationObserver on a
   * stable diff ancestor re-marks the focus range (and re-dims freshly-appearing
   * regions) as GitHub renders the file's rows on demand.
   */
  function applySpotlight(hex: string, ranges: Ranges): void {
    clearSpotlight();
    const qsa = (doc as { querySelectorAll?: (s: string) => ArrayLike<Element> }).querySelectorAll;
    if (typeof qsa !== 'function') return;
    const selfId = `diff-${hex}`;

    // Dim OTHER file containers (skipped on very large diffs to stay cheap).
    const files = Array.from(qsa.call(doc, '[id^="diff-"]')).filter((e) => FILE_ID_RE.test(e.id));
    if (files.length <= MAX_DIM_FILES) {
      for (const f of files) {
        if (f.id !== selfId) {
          f.classList?.add(DIM_CLASS);
          dimmedFiles.push(f);
        }
      }
    }

    // Dim the current file's non-focus rows, then mark the focus range across
    // the rows rendered so far.
    dimCurrentFileRows(hex);
    markFocusRows(hex, ranges);

    // Keep marking (and dimming new regions) as GitHub renders more rows. We
    // observe a STABLE ancestor of every file, not `#diff-<hex>` itself — that
    // element can be a placeholder that's replaced when the real rows mount, and
    // a duplicate-id region means the rows may land in a sibling. Guarded: the
    // observer is absent in the test stub / very old engines, where the one-shot
    // pass above is the best we can do.
    const MO = (win as { MutationObserver?: new (cb: () => void) => {
      observe(target: Element, opts: { childList: boolean; subtree: boolean }): void;
      disconnect(): void;
    } }).MutationObserver;
    const rootQ = (doc as { querySelector?: (s: string) => Element | null }).querySelector;
    const observeRoot =
      (typeof rootQ === 'function' &&
        (rootQ.call(doc, '[data-testid="diff-content"]') ??
          rootQ.call(doc, '[data-testid="progressive-diffs-list"]'))) ||
      (doc as { body?: Element }).body ||
      (doc as { documentElement?: Element }).documentElement;
    if (typeof MO === 'function' && observeRoot) {
      const observer = new MO(() => {
        dimCurrentFileRows(hex);
        markFocusRows(hex, ranges);
      });
      observer.observe(observeRoot, { childList: true, subtree: true });
      rowObserver = observer;
    }

    // Click a grayed region to dismiss the spotlight (clicking a bright focus
    // line does not). Capture phase, passive-ish: we never preventDefault, so
    // GitHub's own line handlers still run.
    const add = (doc as { addEventListener?: (t: string, h: (e: Event) => void, c: boolean) => void })
      .addEventListener;
    if (typeof add === 'function') {
      dismissHandler = (e: Event): void => {
        const t = e.target as { closest?: (s: string) => Element | null } | null;
        if (!t?.closest) return;
        if (t.closest(`.${FOCUS_LINE_CLASS}`)) return; // clicked a bright line — keep
        if (t.closest(`.${DIM_CLASS}`) || t.closest(`.${DIM_ROWS_CLASS}`)) clearSpotlight();
      };
      add.call(doc, 'click', dismissHandler, true);
    }
  }

  return {
    async reveal(chunk): Promise<RevealStatus> {
      const path = chunk?.path;
      if (!path || !doc?.getElementById) return 'unavailable';
      const hex = await sha256Hex(path);
      if (hex === undefined) return 'unavailable';

      const fileEl = doc.getElementById(`diff-${hex}`);
      if (!fileEl) {
        clear(); // page changed / left the diff — drop any stale highlight+dim
        return hasDiffView(doc) ? 'not-found' : 'no-diff-view';
      }

      ensureStyle(doc);

      // The overlay's reserved edges right now — so we scroll to a spot it isn't
      // covering (e.g. below a top dock, above a bottom dock).
      const insets = getInsets();

      // Bring the file into view first — this forces GitHub's virtualized diff to
      // render the file's rows, so the target line becomes reachable.
      scrollIntoBand(win, fileEl, insets, 'start');

      // Resolve the target: a row within the chunk's changed windows when we can
      // find one (retrying while virtualized rows render), else the file
      // container. Prefer the precise changed ranges (only what changed); fall
      // back to the whole [line, endLine] span for chunks without them.
      let target: Element = fileEl;
      const line = chunk?.line;
      const ranges: Ranges =
        chunk?.changedRanges && chunk.changedRanges.length > 0
          ? chunk.changedRanges
          : typeof line === 'number'
            ? [[line, chunk?.endLine ?? line]]
            : [];
      if (ranges.length > 0) {
        // Prefer the chunk's first CHANGED row (its declaration line is usually
        // an unchanged, collapsed line with no diff row); fall back to the exact
        // line if the diff happens to render it. Retry while rows load lazily.
        for (let attempt = 0; attempt < LINE_RETRIES; attempt += 1) {
          const row =
            firstRenderedRowInRange(hex, ranges) ??
            (typeof line === 'number' ? findLineRow(doc, fileEl, hex, line) : undefined);
          if (row) {
            target = row;
            break;
          }
          await delay(win, LINE_RETRY_MS);
        }
      }

      if (current && current !== target) current.classList?.remove(FOCUS_CLASS);
      highlight(target);
      // Scroll the target into the band, then re-scroll until it settles: lazy
      // row rendering and placeholder-height corrections keep moving it after
      // the first scroll, which is what left the page parked on the wrong file.
      // Scroll, wait for layout to shift, and re-scroll if it drifted out.
      for (let i = 0; i < SETTLE_TRIES; i += 1) {
        scrollIntoBand(win, target, insets, 'center');
        if (i === SETTLE_TRIES - 1) break;
        await delay(win, SETTLE_MS);
        if (isInBand(win, target, insets)) break;
      }
      current = target;

      // Spotlight the chunk's changed windows (dim everything else) when enabled
      // and we know them; otherwise clear any prior dim (file-level fallback).
      if (spotlightEnabled && ranges.length > 0) {
        applySpotlight(hex, ranges);
      } else {
        clearSpotlight();
      }

      return 'revealed';
    },
    setSpotlightEnabled(enabled: boolean): void {
      spotlightEnabled = enabled;
      if (!enabled) clearSpotlight();
    },
    dispose(): void {
      clear();
    },
  };
}
