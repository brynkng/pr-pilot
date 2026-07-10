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
/** How many times to re-check for a virtualized line row after scrolling. */
const LINE_RETRIES = 5;
/** Delay between line-row re-checks (ms). */
const LINE_RETRY_MS = 160;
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
 * Find the NEW-side line-number cell for `line` within a rendered file container.
 * Prefers the explicit new-side class; falls back to any matching line-number
 * cell. Returns undefined when the row isn't rendered (virtualized off-screen).
 */
function findLineRow(fileEl: Element, line: number): Element | undefined {
  const q = (sel: string): Element | null =>
    (fileEl as { querySelector?: (s: string) => Element | null }).querySelector?.(sel) ?? null;
  const cell =
    q(`.new-diff-line-number[data-line-number="${line}"]`) ??
    q(`[data-line-number="${line}"]`);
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
 * a top- or bottom-docked panel never hides the target. Falls back to the native
 * `scrollIntoView` when the window can't scroll-by or the element can't be
 * measured (the test stub, older engines).
 */
function scrollIntoBand(win: Window, el: Element, insets: OverlayInsets, block: 'start' | 'center'): void {
  const rect = (el as { getBoundingClientRect?: () => DOMRect }).getBoundingClientRect?.();
  const scrollBy = (win as { scrollBy?: (o: ScrollToOptions) => void }).scrollBy;
  const viewportH = win.innerHeight ?? 0;
  if (!rect || typeof scrollBy !== 'function' || !viewportH) {
    scrollIntoView(el, block);
    return;
  }
  // The top of the usable band: below the overlay if it's docked there (+ a gap),
  // otherwise below GitHub's own sticky header/toolbar.
  const bandTop = insets.top > 0 ? insets.top + DOCK_GAP : GH_STICKY_CLEARANCE;
  const bandBottom = viewportH - insets.bottom;
  const delta =
    block === 'center'
      ? rect.top + rect.height / 2 - (bandTop + bandBottom) / 2
      : rect.top - bandTop;
  scrollBy.call(win, { top: delta, left: 0, behavior: 'smooth' });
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
  let dimRowsFile: Element | undefined;
  let focusRows: Element[] = [];
  // While a spotlight is active, a capture-phase click on any grayed region
  // dismisses it (clicking the bright focus lines does not).
  let dismissHandler: ((e: Event) => void) | undefined;

  /** Remove the spotlight (dim + focus-row marks) applied by a prior reveal. */
  function clearSpotlight(): void {
    for (const f of dimmedFiles) f.classList?.remove(DIM_CLASS);
    dimmedFiles = [];
    dimRowsFile?.classList?.remove(DIM_ROWS_CLASS);
    dimRowsFile = undefined;
    for (const r of focusRows) r.classList?.remove(FOCUS_LINE_CLASS);
    focusRows = [];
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

  /**
   * Gray out everything except the chunk's line range: dim sibling file
   * containers, dim the current file's non-focus rows, and mark the range's
   * (currently-rendered) rows as focus. CSS-only opacity, so rows that render
   * later while scrolling inherit the dim automatically.
   */
  function applySpotlight(fileEl: Element, startLine: number, endLine: number): void {
    clearSpotlight();
    const qsa = (doc as { querySelectorAll?: (s: string) => ArrayLike<Element> }).querySelectorAll;
    if (typeof qsa !== 'function') return;

    // Dim OTHER file containers (skipped on very large diffs to stay cheap).
    const files = Array.from(qsa.call(doc, '[id^="diff-"]')).filter((e) => FILE_ID_RE.test(e.id));
    if (files.length <= MAX_DIM_FILES) {
      for (const f of files) {
        if (f.id !== fileEl.id) {
          f.classList?.add(DIM_CLASS);
          dimmedFiles.push(f);
        }
      }
    }

    // Dim the current file's non-focus rows, then mark the focus range.
    fileEl.classList?.add(DIM_ROWS_CLASS);
    dimRowsFile = fileEl;
    const fileQsa = (fileEl as { querySelector?: (s: string) => Element | null }).querySelector;
    if (typeof fileQsa !== 'function') return;
    let marked = 0;
    for (let ln = startLine; ln <= endLine && marked < MAX_FOCUS_ROWS; ln += 1, marked += 1) {
      const cell =
        fileQsa.call(fileEl, `.new-diff-line-number[data-line-number="${ln}"]`) ??
        fileQsa.call(fileEl, `[data-line-number="${ln}"]`);
      const row = (cell as { closest?: (s: string) => Element | null } | null)?.closest?.('tr');
      if (row) {
        row.classList?.add(FOCUS_LINE_CLASS);
        focusRows.push(row);
      }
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

      // Resolve the target: the chunk's true new-file line row when we can find
      // it (retrying while virtualized rows render), else the file container.
      let target: Element = fileEl;
      const line = chunk?.line;
      if (typeof line === 'number') {
        for (let attempt = 0; attempt < LINE_RETRIES; attempt += 1) {
          const row = findLineRow(fileEl, line);
          if (row) {
            target = row;
            break;
          }
          await delay(win, LINE_RETRY_MS);
        }
      }

      if (current && current !== target) current.classList?.remove(FOCUS_CLASS);
      highlight(target);
      scrollIntoBand(win, target, insets, 'center');
      current = target;

      // Spotlight the chunk's line range (dim everything else), when enabled and
      // we know the line; otherwise clear any prior dim (file-level fallback).
      if (spotlightEnabled && typeof line === 'number') {
        applySpotlight(fileEl, line, chunk?.endLine ?? line);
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
