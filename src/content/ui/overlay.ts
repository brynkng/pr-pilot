/**
 * Overlay chrome — the visible, movable panel the Reader/budget/verdict UI lives
 * in. Until now the overlay mounted into a bare shadow-root host with NO styles,
 * so it rendered as unstyled content at the bottom of the PR page (invisible as a
 * panel). This module injects the stylesheet and builds a real panel: floating +
 * draggable by default, with dock icons to snap it to any screen edge, and a
 * collapse toggle. Placement persists across page loads via `localStorage`.
 *
 * All DOM APIs beyond create/append/setAttribute/textContent are feature-detected
 * so the dependency-free test stub (which has no `style`, `addEventListener`, or
 * `localStorage`) still renders the structure and mounts content — it just skips
 * the drag/dock/persist behavior. PR-derived strings never reach here (the chrome
 * text is all static), so there is no escaping concern.
 */

import { append, makeEl, makeButton, type El } from './view.js';

/** localStorage key for the persisted placement (non-sensitive UI pref). */
const OVERLAY_STATE_KEY = 'prnr.overlay.v1';

/** The dock positions the panel supports. `float` = free-dragged. */
export const DOCKS = ['float', 'left', 'right', 'top', 'bottom'] as const;
export type Dock = (typeof DOCKS)[number];

/**
 * Persisted placement. `left`/`top` apply only while floating. Sizes are kept
 * per dock-family so each placement remembers its own dimensions: `floatW`/
 * `floatH` for the floating panel, `sideW` for the left/right edge docks
 * (width), `edgeH` for the top/bottom edge docks (height).
 */
interface OverlayState {
  dock: Dock;
  left?: number;
  top?: number;
  collapsed?: boolean;
  floatW?: number;
  floatH?: number;
  sideW?: number;
  edgeH?: number;
}

/** The viewport space the panel reserves along each edge, in CSS px. */
export interface OverlayInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Minimum panel dimensions while resizing (px), so it can't be dragged shut. */
const MIN_WIDTH = 260;
const MIN_HEIGHT = 140;

/** Remembers the body container per host so re-renders reuse the chrome. */
const bodies = new WeakMap<object, El>();

/** The dock controls, each a small icon button in the title bar. */
const DOCK_CONTROLS: ReadonlyArray<{ dock: Dock; icon: string; label: string }> = [
  { dock: 'left', icon: '⇤', label: 'Dock left' },
  { dock: 'top', icon: '⤒', label: 'Dock top' },
  { dock: 'bottom', icon: '⤓', label: 'Dock bottom' },
  { dock: 'right', icon: '⇥', label: 'Dock right' },
  { dock: 'float', icon: '⧉', label: 'Float (drag to move)' },
];

/** The injected stylesheet. Static — never interpolates PR content. */
const OVERLAY_CSS = `
:host { all: initial; }
.prnr-panel {
  position: fixed; z-index: 2147483000; box-sizing: border-box;
  display: flex; flex-direction: column;
  background: #ffffff; color: #1f2328;
  border: 1px solid rgba(31,35,40,0.15); border-radius: 8px;
  box-shadow: 0 8px 32px rgba(0,0,0,0.28);
  font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  min-width: 260px; min-height: 140px; max-width: 100vw; max-height: 100vh;
}
@media (prefers-color-scheme: dark) {
  .prnr-panel { background: #0d1117; color: #e6edf3; border-color: rgba(240,246,252,0.15); }
}
.prnr-panel[data-dock="float"]  { top: 72px; right: 16px; width: min(440px, 92vw); height: min(72vh, 720px); }
.prnr-panel[data-dock="right"]  { top: 0; right: 0; height: 100vh; width: min(440px, 92vw); border-radius: 0; }
.prnr-panel[data-dock="left"]   { top: 0; left: 0; height: 100vh; width: min(440px, 92vw); border-radius: 0; }
.prnr-panel[data-dock="top"]    { top: 0; left: 0; width: 100vw; height: 46vh; border-radius: 0; }
.prnr-panel[data-dock="bottom"] { bottom: 0; left: 0; width: 100vw; height: 46vh; border-radius: 0; }
.prnr-panel[data-collapsed="true"] { height: auto; min-height: 0; }
.prnr-panel[data-collapsed="true"] .prnr-panel-body { display: none; }

/* ---- Resize handles ----------------------------------------------------- */
/* One handle per resizable edge/corner; only the one matching the current dock
   is shown. Each sits just inside the panel border and is invisible until
   hovered, so it never competes visually with the content. */
.prnr-resize { position: absolute; z-index: 2; display: none; touch-action: none; }
.prnr-resize-e { top: 0; right: -3px; width: 8px; height: 100%; cursor: ew-resize; }
.prnr-resize-w { top: 0; left: -3px; width: 8px; height: 100%; cursor: ew-resize; }
.prnr-resize-s { left: 0; bottom: -3px; height: 8px; width: 100%; cursor: ns-resize; }
.prnr-resize-n { left: 0; top: -3px; height: 8px; width: 100%; cursor: ns-resize; }
.prnr-resize-se { right: 0; bottom: 0; width: 16px; height: 16px; cursor: nwse-resize; }
.prnr-resize-se::after {
  content: ""; position: absolute; right: 3px; bottom: 3px; width: 7px; height: 7px;
  border-right: 2px solid var(--prnr-muted); border-bottom: 2px solid var(--prnr-muted);
  opacity: 0.6;
}
.prnr-panel[data-dock="float"]  .prnr-resize-se { display: block; }
.prnr-panel[data-dock="left"]   .prnr-resize-e  { display: block; }
.prnr-panel[data-dock="right"]  .prnr-resize-w  { display: block; }
.prnr-panel[data-dock="top"]    .prnr-resize-s  { display: block; }
.prnr-panel[data-dock="bottom"] .prnr-resize-n  { display: block; }
.prnr-panel[data-collapsed="true"] .prnr-resize { display: none; }
.prnr-panel-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 6px 6px 6px 10px; background: rgba(31,35,40,0.06);
  border-bottom: 1px solid rgba(31,35,40,0.12); border-radius: 8px 8px 0 0;
  user-select: none; flex: 0 0 auto;
}
.prnr-panel[data-dock="float"] .prnr-panel-bar { cursor: move; }
@media (prefers-color-scheme: dark) { .prnr-panel-bar { background: rgba(240,246,252,0.06); } }
.prnr-panel-title { font-weight: 600; font-size: 12px; white-space: nowrap; }
.prnr-panel-controls { display: flex; gap: 1px; }
.prnr-panel-controls button {
  font: inherit; font-size: 13px; line-height: 1; cursor: pointer;
  background: transparent; color: inherit; border: 1px solid transparent;
  border-radius: 4px; padding: 3px 6px;
}
.prnr-panel-controls button:hover { background: rgba(31,35,40,0.12); }
.prnr-panel-controls button[aria-pressed="true"] { background: rgba(9,105,218,0.18); border-color: rgba(9,105,218,0.4); }
.prnr-panel-body { overflow: auto; flex: 1 1 auto; padding: 12px; }

/* ---- Theme tokens (light default; dark override below) ------------------ */
.prnr-panel {
  --prnr-panel-bg: #ffffff;
  --prnr-muted: #59636e;
  --prnr-border: rgba(31,35,40,0.15);
  --prnr-subtle: #f6f8fa;
  --prnr-accent: #0969da;
  --prnr-accent-soft: rgba(9,105,218,0.08);
  --prnr-green: #1a7f37;
  --prnr-green-soft: rgba(26,127,55,0.12);
  --prnr-amber: #9a6700;
  --prnr-amber-soft: rgba(154,103,0,0.12);
  --prnr-red: #cf222e;
}
@media (prefers-color-scheme: dark) {
  .prnr-panel {
    --prnr-panel-bg: #0d1117;
    --prnr-muted: #8b949e;
    --prnr-border: rgba(240,246,252,0.15);
    --prnr-subtle: #161b22;
    --prnr-accent: #4493f8;
    --prnr-accent-soft: rgba(56,139,253,0.15);
    --prnr-green: #3fb950;
    --prnr-green-soft: rgba(63,185,80,0.15);
    --prnr-amber: #d29922;
    --prnr-amber-soft: rgba(210,153,34,0.15);
    --prnr-red: #f85149;
  }
}

/* ---- Content typography reset (shadow DOM UA defaults are too large) ----- */
.prnr-panel-body h1, .prnr-panel-body h2, .prnr-panel-body h3,
.prnr-panel-body p, .prnr-panel-body ul, .prnr-panel-body ol {
  margin: 0; padding: 0; font: inherit;
}
.prnr-panel-body ul, .prnr-panel-body ol { list-style: none; }

/* "Files changed" call-to-action banner (shown on the PR overview, where there's
   no diff to drive). Message + a button that navigates to the /files view — we
   never redirect automatically. */
.prnr-page-cta {
  display: flex; flex-direction: column; align-items: flex-start; gap: 8px;
  margin: 0 0 10px; padding: 10px 12px; border-radius: 6px;
  background: var(--prnr-accent-soft); color: var(--prnr-accent);
  border: 1px solid var(--prnr-accent);
}
.prnr-page-cta[hidden] { display: none; }
.prnr-page-cta-text { font-size: 12px; line-height: 1.45; }
.prnr-btn-goto-files {
  background: var(--prnr-accent); color: #fff; border-color: transparent;
  font-weight: 600;
}
.prnr-btn-goto-files:hover { filter: brightness(1.05); border-color: transparent; }
.prnr-reader { display: flex; flex-direction: column; gap: 12px; }
.prnr-empty, .prnr-flow-empty { color: var(--prnr-muted); font-size: 13px; }

/* ---- Header ------------------------------------------------------------- */
.prnr-header { display: flex; align-items: baseline; gap: 6px; }
.prnr-title { display: none; } /* the panel bar already titles the tool */
.prnr-pr {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 11px; font-weight: 600; color: var(--prnr-muted);
}

/* ---- Command bar (sticky) ----------------------------------------------
   The primary walk controls stay pinned to the top of the scroll area so the
   engineer can advance/skip without scrolling back up while reading code. */
.prnr-toolbar {
  position: sticky; top: -12px; z-index: 3;
  display: flex; flex-direction: column; gap: 6px;
  margin: 0 -12px 2px; padding: 8px 12px;
  background: var(--prnr-panel-bg); border-bottom: 1px solid var(--prnr-border);
}
.prnr-cmd-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.prnr-cmd-primary { gap: 6px; }
.prnr-cmd-secondary { gap: 6px; }
.prnr-progress {
  font-size: 14px; font-weight: 700; color: inherit;
  font-variant-numeric: tabular-nums; text-align: center;
  flex: 1 1 auto; letter-spacing: 0.01em;
}
.prnr-btn {
  font: inherit; font-size: 12px; line-height: 1.4; cursor: pointer;
  background: var(--prnr-subtle); color: inherit;
  border: 1px solid var(--prnr-border); border-radius: 6px; padding: 3px 10px;
  white-space: nowrap;
}
.prnr-btn:hover { border-color: var(--prnr-muted); }
.prnr-cmd-primary .prnr-btn-nav { padding: 4px 12px; font-weight: 600; }
.prnr-btn-skip { color: var(--prnr-accent); }
.prnr-btn-skip:hover { border-color: var(--prnr-accent); }
.prnr-cmd-secondary .prnr-btn { font-size: 11px; padding: 2px 8px; color: var(--prnr-muted); }
.prnr-btn-submit {
  background: var(--prnr-accent); color: #fff; border-color: transparent; font-weight: 600;
}
.prnr-btn-submit:hover { filter: brightness(1.05); border-color: transparent; }

/* Keyboard reference — a compact disclosure, closed by default. */
.prnr-keys { margin-left: auto; }
.prnr-keys-summary {
  cursor: pointer; font-size: 11px; color: var(--prnr-muted);
  list-style: none; padding: 2px 6px; border-radius: 6px; white-space: nowrap;
}
.prnr-keys-summary::-webkit-details-marker { display: none; }
.prnr-keys-summary:hover { background: var(--prnr-subtle); }
.prnr-keys[open] .prnr-keys-summary { color: inherit; }
.prnr-help {
  font-size: 11px; color: var(--prnr-muted); line-height: 1.5;
  flex-basis: 100%; margin-top: 4px;
}

/* ---- Badges + kind chips ------------------------------------------------ */
.prnr-badge {
  font-size: 9px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
  padding: 1px 6px; border-radius: 999px; border: 1px solid var(--prnr-border);
  color: var(--prnr-muted); background: var(--prnr-subtle); white-space: nowrap;
}
.prnr-badge[data-provenance="inferred-retroactive"] { color: var(--prnr-amber); background: var(--prnr-amber-soft); border-color: transparent; }
.prnr-badge[data-provenance="authored"] { color: var(--prnr-green); background: var(--prnr-green-soft); border-color: transparent; }
.prnr-kind {
  font-size: 9px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
  padding: 1px 6px; border-radius: 999px; white-space: nowrap;
}
.prnr-kind-precise { color: var(--prnr-green); background: var(--prnr-green-soft); }
.prnr-kind-heuristic { color: var(--prnr-amber); background: var(--prnr-amber-soft); }

/* ---- Chunk cards -------------------------------------------------------- */
.prnr-flow { display: flex; flex-direction: column; gap: 10px; }
.prnr-chunk {
  border: 1px solid var(--prnr-border); border-radius: 8px; padding: 12px;
  background: var(--prnr-subtle);
}
.prnr-chunk-current {
  border-color: var(--prnr-accent); background: var(--prnr-accent-soft);
  box-shadow: 0 0 0 1px var(--prnr-accent);
}
/* Meta line: the single place score + provenance are stated, above the title. */
.prnr-chunk-meta { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
.prnr-chunk-score {
  font-size: 11px; color: var(--prnr-muted); font-variant-numeric: tabular-nums;
}
.prnr-chunk-header { display: flex; align-items: baseline; gap: 8px; }
.prnr-chunk-title { font-size: 15px; font-weight: 700; word-break: break-word; line-height: 1.3; }
.prnr-chunk-path {
  display: flex; align-items: baseline; justify-content: space-between; gap: 8px;
  margin-top: 3px;
}
.prnr-path-text {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 11px; color: var(--prnr-muted); word-break: break-all; min-width: 0;
}
.prnr-path-arrow { color: var(--prnr-muted); }
/* "Reveal on GitHub" — a quiet link-style affordance; the primary reveal is
   automatic on navigation, this re-points the diff after the user scrolls away. */
.prnr-reveal {
  flex: 0 0 auto; font: inherit; font-size: 11px; cursor: pointer;
  background: transparent; color: var(--prnr-accent);
  border: 1px solid transparent; border-radius: 6px; padding: 2px 6px; white-space: nowrap;
}
.prnr-reveal:hover { background: var(--prnr-accent-soft); }
.prnr-chunk-summary { font-size: 12px; margin-top: 6px; }

/* ---- Author-mode importance + notes (feat/author-mode-annotations U7) --- */
.prnr-important-marker {
  font-size: 10px; font-weight: 700; letter-spacing: 0.02em;
  color: var(--prnr-green); white-space: nowrap;
}
.prnr-important-why {
  font-size: 12px; color: var(--prnr-green); margin-top: 6px;
  display: flex; align-items: center; gap: 6px;
}
.prnr-chunk-note {
  margin-top: 10px; padding: 8px 10px; border-radius: 6px;
  background: var(--prnr-green-soft); border: 1px solid transparent;
}
.prnr-chunk-note-header { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
.prnr-chunk-note-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; }
.prnr-chunk-note-text { font-size: 12px; white-space: pre-wrap; }
.prnr-code {
  margin: 10px 0 0; padding: 8px 10px; border-radius: 6px;
  background: #0d1117; border: 1px solid var(--prnr-border);
  overflow: auto; max-height: 320px;
}
@media (prefers-color-scheme: light) { .prnr-code { background: #f6f8fa; } }
.prnr-code-text {
  display: block;
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 11.5px; line-height: 1.45; tab-size: 2;
  color: #c9d1d9;
  /* Wrap long changed lines instead of clipping them at the panel edge: the
     panel is narrow, so per-line horizontal scrolling would be worse. Preserve
     indentation (pre-wrap) and break over-long tokens so nothing spills out. */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
@media (prefers-color-scheme: light) { .prnr-code-text { color: #1f2328; } }

/* Syntax highlighting theme (highlight.js class names). Dark = GitHub-dark. */
.prnr-code-text .hljs-comment, .prnr-code-text .hljs-quote { color: #8b949e; font-style: italic; }
.prnr-code-text .hljs-keyword, .prnr-code-text .hljs-selector-tag,
.prnr-code-text .hljs-literal, .prnr-code-text .hljs-doctag { color: #ff7b72; }
.prnr-code-text .hljs-string, .prnr-code-text .hljs-meta .hljs-string,
.prnr-code-text .hljs-regexp, .prnr-code-text .hljs-addition { color: #a5d6ff; }
.prnr-code-text .hljs-number, .prnr-code-text .hljs-symbol,
.prnr-code-text .hljs-variable, .prnr-code-text .hljs-template-variable { color: #79c0ff; }
.prnr-code-text .hljs-title, .prnr-code-text .hljs-title.function_,
.prnr-code-text .hljs-section { color: #d2a8ff; }
.prnr-code-text .hljs-title.class_, .prnr-code-text .hljs-type,
.prnr-code-text .hljs-built_in, .prnr-code-text .hljs-params { color: #ffa657; }
.prnr-code-text .hljs-attr, .prnr-code-text .hljs-attribute,
.prnr-code-text .hljs-name, .prnr-code-text .hljs-property { color: #7ee787; }
.prnr-code-text .hljs-meta, .prnr-code-text .hljs-comment .hljs-doctag { color: #8b949e; }
@media (prefers-color-scheme: light) {
  .prnr-code-text .hljs-comment, .prnr-code-text .hljs-quote { color: #6e7781; }
  .prnr-code-text .hljs-keyword, .prnr-code-text .hljs-selector-tag,
  .prnr-code-text .hljs-literal, .prnr-code-text .hljs-doctag { color: #cf222e; }
  .prnr-code-text .hljs-string, .prnr-code-text .hljs-regexp,
  .prnr-code-text .hljs-addition { color: #0a3069; }
  .prnr-code-text .hljs-number, .prnr-code-text .hljs-symbol,
  .prnr-code-text .hljs-variable, .prnr-code-text .hljs-template-variable { color: #0550ae; }
  .prnr-code-text .hljs-title, .prnr-code-text .hljs-title.function_,
  .prnr-code-text .hljs-section { color: #8250df; }
  .prnr-code-text .hljs-title.class_, .prnr-code-text .hljs-type,
  .prnr-code-text .hljs-built_in, .prnr-code-text .hljs-params { color: #953800; }
  .prnr-code-text .hljs-attr, .prnr-code-text .hljs-attribute,
  .prnr-code-text .hljs-name, .prnr-code-text .hljs-property { color: #116329; }
}

/* ---- Why panel (collapsible disclosure) --------------------------------- */
.prnr-why { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--prnr-border); }
.prnr-why-heading {
  cursor: pointer; list-style: none;
  font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em;
  color: var(--prnr-muted); display: flex; align-items: center; gap: 6px;
}
.prnr-why-heading::-webkit-details-marker { display: none; }
.prnr-why-heading::before {
  content: "▸"; font-size: 9px; transition: transform 0.15s ease; display: inline-block;
}
.prnr-why[open] .prnr-why-heading::before { transform: rotate(90deg); }
.prnr-why-heading:hover { color: inherit; }
.prnr-why-place {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  font-size: 12px; color: var(--prnr-muted); margin: 8px 0;
  font-variant-numeric: tabular-nums;
}
.prnr-why-list { display: flex; flex-direction: column; gap: 6px; }
.prnr-why-item { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.prnr-why-reason { font-size: 12px; flex: 1 1 60%; }
.prnr-why-empty { font-size: 12px; color: var(--prnr-muted); }
.prnr-reviewed { font-size: 12px; color: var(--prnr-muted); margin-top: 10px; }
.prnr-reviewed-yes { color: var(--prnr-green); font-weight: 600; }

/* ---- Below-the-line + noise sections ------------------------------------ */
.prnr-belowline-section, .prnr-noise-section { margin-top: 6px; }
.prnr-noise-heading {
  font-size: 12px; font-weight: 600; margin-bottom: 6px;
}
.prnr-belowline-summary, .prnr-noise-summary {
  cursor: pointer; font-size: 12px; color: var(--prnr-muted);
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 4px 0;
}
.prnr-noise, .prnr-belowline {
  border-top: 1px solid var(--prnr-border);
}
.prnr-noise-title, .prnr-belowline-item { font-weight: 500; }
.prnr-noise-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px; color: var(--prnr-muted);
}
.prnr-noise-kind {
  font-size: 9px; text-transform: uppercase; letter-spacing: 0.04em;
  color: var(--prnr-muted); border: 1px solid var(--prnr-border);
  border-radius: 999px; padding: 1px 6px;
}
.prnr-noise-body { font-size: 12px; color: var(--prnr-muted); padding: 6px 0 8px 12px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.prnr-belowline-list { display: flex; flex-direction: column; gap: 4px; padding: 4px 0 0 12px; }
.prnr-belowline-item { font-size: 12px; }

/* ---- Budget control (compact one-line bar, expands on demand) ----------- */
.prnr-budget { font-size: 12px; margin-bottom: 8px; }
.prnr-budget-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.prnr-budget-label { color: var(--prnr-muted); font-size: 11px; }
.prnr-budget-summary { color: var(--prnr-muted); font-variant-numeric: tabular-nums; font-size: 11px; }
.prnr-budget-control {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--prnr-border);
}
.prnr-budget-active { color: var(--prnr-accent); border-color: var(--prnr-accent); font-weight: 600; }
.prnr-budget-value { font-weight: 600; font-variant-numeric: tabular-nums; }

/* ---- Author mode (feat/author-mode-annotations U10) — visually distinct
   from the reviewer experience (R15): amber accent, never the reviewer's
   green Authored badge styling. ---------------------------------------- */
.prnr-author-mode { font-size: 12px; margin-bottom: 8px; }
.prnr-author-toggle { border-color: var(--prnr-amber); color: var(--prnr-amber); }
.prnr-author-toggle-on { background: var(--prnr-amber-soft); font-weight: 700; }
.prnr-author-mode-on {
  padding: 8px 10px; border: 1px dashed var(--prnr-amber); border-radius: 6px;
  background: var(--prnr-amber-soft);
}
.prnr-author-field { margin-top: 8px; }
.prnr-author-label { display: block; font-size: 11px; font-weight: 600; color: var(--prnr-amber); margin-bottom: 3px; }
.prnr-author-textarea {
  font: inherit; font-size: 12px; width: 100%; box-sizing: border-box;
  border: 1px solid var(--prnr-amber); border-radius: 6px; padding: 6px 8px;
  background: var(--prnr-panel-bg); color: inherit; resize: vertical;
}
.prnr-author-chunk { margin-top: 10px; padding-top: 8px; border-top: 1px dashed var(--prnr-amber); }
.prnr-author-checkbox-row { display: flex; align-items: center; gap: 6px; font-size: 12px; margin-bottom: 6px; }
.prnr-author-export { margin-top: 10px; border-color: var(--prnr-amber); color: var(--prnr-amber); font-weight: 600; }

/* ---- Verdicts ----------------------------------------------------------- */
.prnr-verdicts { margin-top: 6px; }
.prnr-verdicts-heading { font-size: 12px; font-weight: 600; margin-bottom: 6px; }
.prnr-verdict-choices { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
.prnr-verdict-summary { font-size: 12px; color: var(--prnr-muted); }
.prnr-verdict-note-input {
  font: inherit; font-size: 12px; width: 100%; box-sizing: border-box; margin-top: 6px;
  border: 1px solid var(--prnr-border); border-radius: 6px; padding: 6px 8px;
  background: var(--prnr-subtle); color: inherit;
}

/* ---- Recap -------------------------------------------------------------- */
.prnr-recap {
  border: 1px solid var(--prnr-border); border-radius: 8px; padding: 10px 12px;
  background: var(--prnr-subtle);
}
.prnr-recap-heading { font-size: 12px; font-weight: 600; margin-bottom: 4px; }
.prnr-recap-carried, .prnr-recap-stale-lead { font-size: 12px; color: var(--prnr-muted); }
.prnr-recap-stale-list { margin-top: 4px; padding-left: 12px; }
.prnr-recap-stale-item { font-size: 12px; }

/* ---- Whole-PR author note banner (feat/author-mode-annotations U8) ------ */
.prnr-pr-note {
  border: 1px solid transparent; border-radius: 8px; padding: 10px 12px;
  background: var(--prnr-green-soft); margin-bottom: 10px;
}
.prnr-pr-note-header { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
.prnr-pr-note-heading { font-size: 12px; font-weight: 600; }
.prnr-pr-note-text { font-size: 12px; white-space: pre-wrap; }
`;

/** The DOM Window for `doc`, if available (content script has one; the stub does not). */
function windowFor(doc: Document): (Window & typeof globalThis) | undefined {
  const fromDoc = (doc as unknown as { defaultView?: Window & typeof globalThis }).defaultView;
  if (fromDoc) return fromDoc;
  const global = (globalThis as unknown as { window?: Window & typeof globalThis }).window;
  return global;
}

/** Load the persisted placement (defaults to floating). Never throws. */
function loadState(win: (Window & typeof globalThis) | undefined): OverlayState {
  try {
    const raw = win?.localStorage?.getItem(OVERLAY_STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as OverlayState;
      if ((DOCKS as readonly string[]).includes(parsed.dock)) return parsed;
    }
  } catch {
    // ignore — a UI pref must never break the overlay
  }
  return { dock: 'float' };
}

/**
 * Persist the current placement read off the panel. Merges with the stored
 * state so each dock family keeps its own size even when another dock is
 * currently active. Never throws.
 */
function saveState(win: (Window & typeof globalThis) | undefined, panel: El): void {
  try {
    const dock = (panel.getAttribute('data-dock') as Dock) ?? 'float';
    const state: OverlayState = {
      ...loadState(win),
      dock,
      collapsed: panel.getAttribute('data-collapsed') === 'true',
    };
    const style = (panel as unknown as { style?: CSSStyleDeclaration }).style;
    if (style) {
      const width = Number.parseFloat(style.width);
      const height = Number.parseFloat(style.height);
      if (dock === 'float') {
        const left = Number.parseFloat(style.left);
        const top = Number.parseFloat(style.top);
        if (Number.isFinite(left)) state.left = left;
        if (Number.isFinite(top)) state.top = top;
        if (Number.isFinite(width)) state.floatW = width;
        if (Number.isFinite(height)) state.floatH = height;
      } else if (dock === 'left' || dock === 'right') {
        if (Number.isFinite(width)) state.sideW = width;
      } else if (Number.isFinite(height)) {
        state.edgeH = height;
      }
    }
    win?.localStorage?.setItem(OVERLAY_STATE_KEY, JSON.stringify(state));
  } catch {
    // ignore
  }
}

/** Apply floating coordinates (if any) to the panel's inline style. Guarded. */
function applyFloatCoords(panel: El, state: OverlayState): void {
  const style = (panel as unknown as { style?: CSSStyleDeclaration }).style;
  if (!style || state.dock !== 'float') return;
  if (state.left !== undefined) {
    style.left = `${state.left}px`;
    style.right = 'auto';
  }
  if (state.top !== undefined) style.top = `${state.top}px`;
}

/** Apply the persisted size for the panel's CURRENT dock to its inline style. */
function applySize(panel: El, state: OverlayState): void {
  const style = (panel as unknown as { style?: CSSStyleDeclaration }).style;
  if (!style) return;
  if (state.dock === 'float') {
    if (state.floatW !== undefined) style.width = `${state.floatW}px`;
    if (state.floatH !== undefined) style.height = `${state.floatH}px`;
  } else if (state.dock === 'left' || state.dock === 'right') {
    if (state.sideW !== undefined) style.width = `${state.sideW}px`;
  } else if (state.edgeH !== undefined) {
    style.height = `${state.edgeH}px`;
  }
}

/**
 * Switch the panel's dock; clears inline coords/size that don't apply to the new
 * dock, then restores that dock family's remembered size.
 */
function setDock(panel: El, dock: Dock, win: (Window & typeof globalThis) | undefined): void {
  panel.setAttribute('data-dock', dock);
  const style = (panel as unknown as { style?: CSSStyleDeclaration }).style;
  if (style) {
    // Drop the previous dock's inline overrides so the new dock's CSS defaults
    // (and its own remembered size, applied next) take effect cleanly.
    style.width = '';
    style.height = '';
    if (dock !== 'float') {
      style.left = '';
      style.top = '';
      style.right = '';
    }
  }
  applySize(panel, { ...loadState(win), dock });
  // Reflect the active dock on the control buttons (feature-detected DOM only).
  syncDockPressed(panel);
  saveState(win, panel);
}

/** Mark the active dock button pressed (best-effort; skipped under the stub). */
function syncDockPressed(panel: El): void {
  const q = (panel as unknown as { querySelectorAll?: (s: string) => Iterable<El> }).querySelectorAll;
  if (typeof q !== 'function') return;
  const active = panel.getAttribute('data-dock');
  for (const btn of q.call(panel, 'button[data-dock]')) {
    btn.setAttribute('aria-pressed', btn.getAttribute('data-dock') === active ? 'true' : 'false');
  }
}

/** Wire drag-to-move on the title bar (floating only). Feature-detected. */
function wireDrag(
  panel: El,
  bar: El,
  win: (Window & typeof globalThis) | undefined,
): void {
  const barEvents = bar as unknown as { addEventListener?: (t: string, h: (e: MouseEvent) => void) => void };
  const style = (panel as unknown as { style?: CSSStyleDeclaration }).style;
  if (!win || typeof barEvents.addEventListener !== 'function' || !style) return;

  let dragging = false;
  let startX = 0;
  let startY = 0;
  let originX = 0;
  let originY = 0;

  barEvents.addEventListener('mousedown', (e: MouseEvent) => {
    if (panel.getAttribute('data-dock') !== 'float') return; // only float drags
    const target = e.target as (Element & { closest?: (s: string) => Element | null }) | null;
    if (target?.closest?.('.prnr-panel-controls')) return; // clicking a control ≠ drag
    const rect = (panel as unknown as { getBoundingClientRect?: () => DOMRect }).getBoundingClientRect?.();
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    originX = rect ? rect.left : 0;
    originY = rect ? rect.top : 0;
    e.preventDefault?.();
  });
  win.addEventListener('mousemove', (e: MouseEvent) => {
    if (!dragging) return;
    style.left = `${Math.max(0, originX + (e.clientX - startX))}px`;
    style.top = `${Math.max(0, originY + (e.clientY - startY))}px`;
    style.right = 'auto';
  });
  win.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    saveState(win, panel);
  });
}

/** The resize handles, keyed by the direction each one drags. */
const RESIZE_HANDLES: ReadonlyArray<{ dir: string; label: string }> = [
  { dir: 'e', label: 'Resize width' },
  { dir: 'w', label: 'Resize width' },
  { dir: 'n', label: 'Resize height' },
  { dir: 's', label: 'Resize height' },
  { dir: 'se', label: 'Resize' },
];

/** Build the (dock-filtered, CSS-shown) resize handles for the panel edges. */
function buildResizeHandles(doc: Document): El[] {
  return RESIZE_HANDLES.map((h) => {
    const handle = makeEl(doc, 'div', {
      className: `prnr-resize prnr-resize-${h.dir}`,
      attrs: { part: `resize-${h.dir}`, 'data-resize': h.dir, 'aria-hidden': 'true', title: h.label },
    });
    return handle;
  });
}

/** Clamp `value` into `[min, max]` (max guards against an absent window dim). */
function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max > min ? max : value));
}

/**
 * Wire drag-to-resize on the edge/corner handles (feature-detected). Each handle
 * declares its direction via `data-resize`; a handle containing `e`/`w` resizes
 * width, `n`/`s` resizes height (with the edge-docked panel anchored to the
 * opposite side, so `w`/`n` grow as the pointer moves toward the anchor). The
 * final size persists per dock family via {@link saveState}.
 */
function wireResize(panel: El, handles: El[], win: (Window & typeof globalThis) | undefined): void {
  const style = (panel as unknown as { style?: CSSStyleDeclaration }).style;
  if (!win || !style) return;

  let dir: string | undefined;
  let startX = 0;
  let startY = 0;
  let startW = 0;
  let startH = 0;

  for (const handle of handles) {
    const events = handle as unknown as { addEventListener?: (t: string, h: (e: MouseEvent) => void) => void };
    if (typeof events.addEventListener !== 'function') continue;
    events.addEventListener('mousedown', (e: MouseEvent) => {
      const rect = (panel as unknown as { getBoundingClientRect?: () => DOMRect }).getBoundingClientRect?.();
      dir = handle.getAttribute('data-resize') ?? undefined;
      startX = e.clientX;
      startY = e.clientY;
      startW = rect ? rect.width : Number.parseFloat(style.width) || 0;
      startH = rect ? rect.height : Number.parseFloat(style.height) || 0;
      e.preventDefault?.();
      // Don't let the title-bar drag handler also fire for a corner/edge grab.
      (e as unknown as { stopPropagation?: () => void }).stopPropagation?.();
    });
  }
  win.addEventListener('mousemove', (e: MouseEvent) => {
    if (!dir) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    const maxW = win.innerWidth || Number.MAX_SAFE_INTEGER;
    const maxH = win.innerHeight || Number.MAX_SAFE_INTEGER;
    if (dir.includes('e')) style.width = `${clamp(startW + dx, MIN_WIDTH, maxW)}px`;
    if (dir.includes('w')) style.width = `${clamp(startW - dx, MIN_WIDTH, maxW)}px`;
    if (dir.includes('s')) style.height = `${clamp(startH + dy, MIN_HEIGHT, maxH)}px`;
    if (dir.includes('n')) style.height = `${clamp(startH - dy, MIN_HEIGHT, maxH)}px`;
  });
  win.addEventListener('mouseup', () => {
    if (!dir) return;
    dir = undefined;
    saveState(win, panel);
  });
}

/** Build the title bar: title + dock icons + collapse toggle. */
function buildBar(
  doc: Document,
  panel: El,
  win: (Window & typeof globalThis) | undefined,
): El {
  const bar = makeEl(doc, 'div', { className: 'prnr-panel-bar', attrs: { part: 'panel-bar' } });
  append(bar, makeEl(doc, 'span', { text: 'PR Pilot', className: 'prnr-panel-title' }));

  const controls = makeEl(doc, 'div', {
    className: 'prnr-panel-controls',
    attrs: { part: 'panel-controls', role: 'group', 'aria-label': 'Panel placement' },
  });
  for (const ctl of DOCK_CONTROLS) {
    const btn = makeButton(doc, {
      text: ctl.icon,
      action: `dock-${ctl.dock}`,
      className: 'prnr-dock-btn',
      onClick: () => setDock(panel, ctl.dock, win),
    });
    btn.setAttribute('data-dock', ctl.dock);
    btn.setAttribute('aria-label', ctl.label);
    btn.setAttribute('title', ctl.label);
    append(controls, btn);
  }
  const collapse = makeButton(doc, {
    text: '–',
    action: 'collapse',
    className: 'prnr-collapse-btn',
    onClick: () => {
      const next = panel.getAttribute('data-collapsed') === 'true' ? 'false' : 'true';
      panel.setAttribute('data-collapsed', next);
      saveState(win, panel);
    },
  });
  collapse.setAttribute('aria-label', 'Collapse / expand');
  collapse.setAttribute('title', 'Collapse / expand');
  append(controls, collapse);

  append(bar, controls);
  return bar;
}

/**
 * Ensure the overlay chrome exists inside `container` and return its BODY element
 * — the container every render path (status, install gate, manifest) should mount
 * into. Idempotent: the panel is built once per host and reused (its body is
 * cleared) so drag/dock placement survives re-renders.
 */
export function ensureOverlayChrome(container: ShadowRoot | HTMLElement, doc: Document): El {
  const existing = bodies.get(container);
  if (existing) {
    existing.replaceChildren();
    return existing;
  }
  const win = windowFor(doc);
  const state = loadState(win);

  container.replaceChildren();
  const style = doc.createElement('style');
  style.textContent = OVERLAY_CSS;
  container.appendChild(style);

  const panel = makeEl(doc, 'div', {
    className: 'prnr-panel',
    attrs: {
      part: 'panel',
      'data-dock': state.dock,
      'data-collapsed': state.collapsed ? 'true' : 'false',
    },
  });
  const bar = buildBar(doc, panel, win);
  const body = makeEl(doc, 'div', { className: 'prnr-panel-body', attrs: { part: 'panel-body' } });
  const handles = buildResizeHandles(doc);
  append(panel, bar, body, ...handles);
  container.appendChild(panel);

  applyFloatCoords(panel, state);
  applySize(panel, state);
  syncDockPressed(panel);
  wireDrag(panel, bar, win);
  wireResize(panel, handles, win);

  bodies.set(container, body);
  return body;
}

/**
 * Measure the viewport space the overlay panel currently reserves along each
 * edge, so the page driver can scroll the diff to a spot the panel doesn't
 * cover. Derived from the panel's live bounding rect (it's `position: fixed`, so
 * the rect is already viewport-relative) rather than its dock attribute, which
 * also handles the collapsed-bar case naturally. A floating panel — which
 * touches no full edge — reserves nothing (the user can drag it aside). Guarded
 * for the test stub and never throws.
 */
export function measureOverlayInsets(
  container: ShadowRoot | HTMLElement,
  win: (Window & typeof globalThis) | undefined,
): OverlayInsets {
  const zero: OverlayInsets = { top: 0, right: 0, bottom: 0, left: 0 };
  try {
    const query = (container as unknown as { querySelector?: (s: string) => El | null }).querySelector;
    const panel = typeof query === 'function' ? query.call(container, '.prnr-panel') : null;
    const rect = (panel as unknown as { getBoundingClientRect?: () => DOMRect } | null)?.getBoundingClientRect?.();
    const w = win?.innerWidth ?? 0;
    const h = win?.innerHeight ?? 0;
    if (!rect || !w || !h) return zero;

    const touchesLeft = rect.left <= 2;
    const touchesRight = rect.right >= w - 2;
    const touchesTop = rect.top <= 2;
    const touchesBottom = rect.bottom >= h - 2;
    const spansWidth = touchesLeft && touchesRight;
    const spansHeight = touchesTop && touchesBottom;

    if (spansWidth && touchesTop && !spansHeight) return { ...zero, top: rect.bottom };
    if (spansWidth && touchesBottom && !spansHeight) return { ...zero, bottom: h - rect.top };
    if (spansHeight && touchesLeft && !spansWidth) return { ...zero, left: rect.right };
    if (spansHeight && touchesRight && !spansWidth) return { ...zero, right: w - rect.left };
    return zero;
  } catch {
    return zero;
  }
}
