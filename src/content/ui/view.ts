/**
 * U6 — Reader view (safe DOM construction + rendering).
 *
 * This module owns ALL DOM creation for the Reader. Its single hard rule
 * (plan §U6, KTD): every PR-derived string — chunk paths, titles, summaries,
 * ranking-signal reasons, noise reasons, decision fields — is written with
 * `textContent` or via attribute setters that the browser does not parse as
 * markup. It NEVER assigns `innerHTML`/`outerHTML`/`insertAdjacentHTML` with PR
 * content. PR content is attacker-controlled and this code runs in the
 * content-script context, so an injection here would be an XSS in the host page.
 *
 * The functions here are deliberately data-in / element-out and side-effect-free
 * apart from constructing nodes, so `reader.ts` can compose them and the tests
 * can assert on the produced text. They are written against a minimal DOM
 * surface (createElement / setAttribute / textContent / appendChild) and
 * FEATURE-DETECT anything richer (classList, addEventListener, focus, dataset),
 * so the same code runs under the browser and under the dependency-free DOM stub
 * the content tests use.
 */

import type {
  Chunk,
  DecisionNode,
  Provenance,
} from '../../manifest-model/schema.js';
import type { OrderMode, WhyModel } from './model.js';
import { provenanceLabel } from './model.js';
import { renderHighlightedCode } from './highlight.js';

/** Stable data attribute marking a per-chunk container (U7 verdict hook). */
export const CHUNK_ID_ATTR = 'data-prnr-chunk-id';
/** Data attribute marking the element as the currently-active chunk (U7 hook). */
export const CURRENT_CHUNK_ATTR = 'data-prnr-current';
/** `part` name the host page can target; also a stable test/query handle. */
export const READER_PART = 'reader';

/** The minimal element surface this module relies on (browser + stub share it). */
interface MinimalElement {
  setAttribute(name: string, value: string): void;
  appendChild(child: this): this;
  textContent: string;
  ownerDocument: MinimalDocument | null;
}
/** The minimal document surface: an element factory. */
interface MinimalDocument {
  createElement(tag: string): MinimalElement;
}

/** A DOM node as this module treats it (structurally minimal, browser-compatible). */
export type El = HTMLElement;

/** Resolve the owning document of a container (falling back to the global). */
export function ownerDocumentOf(container: { ownerDocument: Document | null } | ShadowRoot): Document {
  const owner = (container as { ownerDocument: Document | null }).ownerDocument;
  return owner ?? (globalThis as unknown as { document: Document }).document;
}

/**
 * Create an element and set its textContent + attributes SAFELY. `text` is
 * assigned via `textContent` (never parsed as HTML). Attribute values are set
 * via `setAttribute`, which likewise does not parse markup.
 */
export function makeEl(
  doc: MinimalDocument,
  tag: string,
  options: { text?: string; attrs?: Record<string, string>; className?: string } = {},
): El {
  const el = doc.createElement(tag) as unknown as El & MinimalElement;
  if (options.className !== undefined) {
    // Set via setAttribute('class', …): an inert attribute assignment that the
    // browser does not parse as markup, and which the DOM test stub records too
    // (it has no `className` property).
    el.setAttribute('class', options.className);
  }
  if (options.attrs) {
    for (const [k, v] of Object.entries(options.attrs)) el.setAttribute(k, v);
  }
  if (options.text !== undefined) {
    // textContent — the browser does NOT parse this as HTML, so attacker markup
    // in PR strings renders as inert text (the U6 escaping guarantee).
    el.textContent = options.text;
  }
  return el as El;
}

/** Append `children` to `parent` and return `parent` (fluent helper). */
export function append(parent: El, ...children: El[]): El {
  const p = parent as unknown as MinimalElement;
  for (const c of children) p.appendChild(c as unknown as MinimalElement);
  return parent;
}

/**
 * A provenance badge (R3). Renders the human label via textContent and stamps a
 * `data-provenance` attribute so styling can distinguish rungs (Authored /
 * Inferred / Structural) WITHOUT hardcoding structural-only. Attacker content
 * never reaches here — the label comes from a fixed enum map.
 */
export function provenanceBadge(doc: MinimalDocument, provenance: Provenance): El {
  return makeEl(doc, 'span', {
    text: provenanceLabel(provenance),
    className: 'prnr-badge',
    attrs: { 'data-provenance': provenance, part: 'provenance-badge' },
  });
}

/** A precise/heuristic label chip for a why-row (KTD3 — never mislabels). */
export function signalKindChip(doc: MinimalDocument, kind: 'precise' | 'heuristic'): El {
  return makeEl(doc, 'span', {
    text: kind === 'precise' ? 'Precise' : 'Heuristic',
    className: `prnr-kind prnr-kind-${kind}`,
    attrs: { 'data-signal-kind': kind, part: 'signal-kind' },
  });
}

/**
 * Render the why-panel for a chunk (R11): its place in the sequence ("chunk N of
 * M") and one row per ranking signal — each row carrying the signal's
 * precise/heuristic chip and its plain-text reason via textContent (KTD3). When
 * `why.structuralOnly` the heading frames the "why" as structural, honestly (v1),
 * without hardcoding it for the enriched case.
 *
 * It renders as a collapsed `<details>` disclosure (default closed): the chunk's
 * score and provenance are already surfaced in the card's meta line, so the "why"
 * is secondary detail an engineer expands on demand rather than permanent chrome
 * competing with the code. The heading is the `<summary>`, so its text — which
 * tests assert on — is always present in the DOM regardless of open state.
 */
export function renderWhyPanel(doc: MinimalDocument, why: WhyModel): El {
  const panel = makeEl(doc, 'details', {
    className: 'prnr-why',
    attrs: { part: 'why-panel' },
  });

  const heading = makeEl(doc, 'summary', {
    text: why.structuralOnly ? 'Why this ranks here (structural)' : 'Why this ranks here',
    className: 'prnr-why-heading',
  });
  append(panel, heading);

  // Place-in-sequence line: "Chunk N of M". (Score + provenance live in the
  // card's meta line now, so they are not repeated here — one source each.)
  const place = `Chunk ${why.position} of ${why.total}`;
  append(
    panel,
    append(
      makeEl(doc, 'p', { className: 'prnr-why-place' }),
      makeEl(doc, 'span', { text: place, className: 'prnr-why-place-text' }),
    ),
  );

  if (why.reasons.length === 0) {
    append(
      panel,
      makeEl(doc, 'p', {
        text: 'No ranking signals were recorded for this chunk.',
        className: 'prnr-why-empty',
      }),
    );
    return panel;
  }

  const list = makeEl(doc, 'ul', { className: 'prnr-why-list', attrs: { part: 'why-list' } });
  for (const r of why.reasons) {
    const item = makeEl(doc, 'li', {
      className: 'prnr-why-item',
      attrs: { 'data-signal-id': r.id },
    });
    append(item, signalKindChip(doc, r.kind), provenanceBadge(doc, r.provenance));
    // Reason text via textContent — attacker-safe.
    append(item, makeEl(doc, 'span', { text: r.reason, className: 'prnr-why-reason' }));
    append(list, item);
  }
  append(panel, list);
  return panel;
}

/**
 * True when a decision node carries any semantic content worth rendering
 * (U5). A node with only `provenance` (v1's structural placeholder shape, or
 * simply absent) renders nothing — no empty scaffolding.
 */
function hasDecisionContent(decision: DecisionNode | undefined): decision is DecisionNode {
  if (!decision) return false;
  return (
    decision.chosen !== undefined ||
    decision.rationale !== undefined ||
    decision.reversibility !== undefined ||
    decision.blastRadius !== undefined ||
    (decision.alternativesRejected !== undefined && decision.alternativesRejected.length > 0)
  );
}

/**
 * Author-mode importance marker (feat/author-mode-annotations U7, R9): shown
 * in the chunk card's meta line when `chunk.important`. A fixed label (never
 * attacker content) plus an authored provenance badge, so the reviewer sees
 * both the star affordance and the standard Authored badge styling.
 */
function importanceMarker(doc: MinimalDocument): El {
  return makeEl(doc, 'span', {
    text: '★ Author: important',
    className: 'prnr-important-marker',
    attrs: { part: 'importance-marker', 'data-authored': 'true' },
  });
}

/**
 * Author-mode "why" row (U7, R9): a fixed explanatory sentence stating the
 * chunk is above the line by author judgment. Distinct from
 * `renderWhyPanel`'s structural signal rows — this is authored, not ranked.
 * The chunk's freeform note (when present) renders separately via
 * {@link chunkNoteBlock}, regardless of importance.
 */
function importanceWhyRow(doc: MinimalDocument): El {
  const row = makeEl(doc, 'div', {
    className: 'prnr-important-why',
    attrs: { part: 'importance-why' },
  });
  append(
    row,
    makeEl(doc, 'span', {
      text: 'Marked important by the author.',
      className: 'prnr-important-why-text',
    }),
  );
  return row;
}

/**
 * Render a chunk's freeform author note (U7, R10/R12): distinct from the
 * structured `decisionSection` — no chosen/rationale scaffolding, just the
 * author's prose plus an authored badge. `note` is attacker-controlled PR/
 * author content, rendered exclusively via `textContent`.
 */
export function chunkNoteBlock(doc: MinimalDocument, note: string): El {
  const block = makeEl(doc, 'section', { className: 'prnr-chunk-note', attrs: { part: 'chunk-note' } });
  const header = makeEl(doc, 'header', { className: 'prnr-chunk-note-header' });
  append(
    header,
    makeEl(doc, 'span', { text: 'Note', className: 'prnr-chunk-note-label' }),
    provenanceBadge(doc, 'authored'),
  );
  append(block, header);
  append(block, makeEl(doc, 'p', { text: note, className: 'prnr-chunk-note-text' }));
  return block;
}

/** One "Label: value" row. `label` is a fixed string; `text` is PR-derived (textContent). */
function labeledRow(doc: MinimalDocument, label: string, text: string, part: string): El {
  const row = makeEl(doc, 'p', { className: 'prnr-decision-row', attrs: { part } });
  append(
    row,
    makeEl(doc, 'span', { text: `${label}: `, className: 'prnr-decision-label' }),
    makeEl(doc, 'span', { text, className: 'prnr-decision-value' }),
  );
  return row;
}

/**
 * Render the decision section for a chunk (U5, R6/M7): the author's chosen
 * approach, rejected alternatives, rationale, reversibility, and blast
 * radius, fronted by a provenance badge. Every PR/author-derived string is
 * set via `textContent`/safe DOM APIs only (attacker-controlled input renders
 * inert, matching the U6 escaping discipline). Renders nothing (returns
 * `undefined`) for a structural-only chunk — no empty scaffolding, v1
 * behavior unchanged. Provenance-agnostic: renders identically for
 * `authored` and (later) `inferred-retroactive` decisions.
 */
export function decisionSection(doc: MinimalDocument, decision: DecisionNode | undefined): El | undefined {
  if (!hasDecisionContent(decision)) return undefined;

  const section = makeEl(doc, 'section', { className: 'prnr-decision', attrs: { part: 'decision' } });

  const header = makeEl(doc, 'header', { className: 'prnr-decision-header' });
  append(
    header,
    makeEl(doc, 'h3', { text: 'Decision', className: 'prnr-decision-heading' }),
    provenanceBadge(doc, decision.provenance),
  );
  append(section, header);

  if (decision.chosen !== undefined) {
    append(section, labeledRow(doc, 'Chosen', decision.chosen, 'decision-chosen'));
  }
  if (decision.rationale !== undefined) {
    append(section, labeledRow(doc, 'Rationale', decision.rationale, 'decision-rationale'));
  }
  if (decision.reversibility !== undefined) {
    append(section, labeledRow(doc, 'Reversibility', decision.reversibility, 'decision-reversibility'));
  }
  if (decision.blastRadius !== undefined) {
    append(section, labeledRow(doc, 'Blast radius', decision.blastRadius, 'decision-blast-radius'));
  }
  if (decision.alternativesRejected !== undefined && decision.alternativesRejected.length > 0) {
    const list = makeEl(doc, 'ul', {
      className: 'prnr-decision-alternatives',
      attrs: { part: 'decision-alternatives' },
    });
    for (const alt of decision.alternativesRejected) {
      const item = makeEl(doc, 'li', { className: 'prnr-decision-alternative' });
      append(item, makeEl(doc, 'span', { text: alt.description, className: 'prnr-decision-alt-desc' }));
      if (alt.reason !== undefined) {
        append(
          item,
          makeEl(doc, 'span', { text: ` — ${alt.reason}`, className: 'prnr-decision-alt-reason' }),
        );
      }
      append(list, item);
    }
    append(section, list);
  }

  return section;
}

/**
 * Render a single main-flow chunk card (R10, R11). The card is the STABLE hook
 * U7 attaches verdict controls to: it carries {@link CHUNK_ID_ATTR} and, when
 * active, {@link CURRENT_CHUNK_ATTR}. All PR-derived text (title, path,
 * previousPath, summary) is set via textContent.
 *
 * The card is focusable (tabindex) so keyboard users land on it and U7 can wire
 * verdict shortcuts to the focused chunk without restructuring.
 */
export function renderChunkCard(
  doc: MinimalDocument,
  chunk: Chunk,
  opts: {
    position: number;
    total: number;
    isCurrent: boolean;
    why: WhyModel;
    /** Re-point the GitHub diff at this chunk (wired by the controller). */
    onReveal?: () => void;
  },
): El {
  const card = makeEl(doc, 'article', {
    className: opts.isCurrent ? 'prnr-chunk prnr-chunk-current' : 'prnr-chunk',
    attrs: {
      [CHUNK_ID_ATTR]: chunk.id,
      part: 'chunk',
      tabindex: opts.isCurrent ? '0' : '-1',
      role: 'group',
      'aria-current': opts.isCurrent ? 'true' : 'false',
    },
  });
  if (opts.isCurrent) card.setAttribute(CURRENT_CHUNK_ATTR, 'true');

  // Meta line (above the title): the ONE place provenance + score are stated, so
  // the title reads clean and the "why" panel need not repeat them. Score is
  // omitted when the ranker set none.
  const meta = makeEl(doc, 'div', { className: 'prnr-chunk-meta', attrs: { part: 'chunk-meta' } });
  append(meta, provenanceBadge(doc, chunk.provenance));
  if (chunk.score !== undefined) {
    append(meta, makeEl(doc, 'span', { text: `score ${chunk.score}`, className: 'prnr-chunk-score' }));
  }
  // Author-mode importance marker (U7, R9): authored, above-the-line signal
  // distinct from the structural score/provenance already in the meta line.
  if (chunk.important === true) append(meta, importanceMarker(doc));
  append(card, meta);

  // Header: title only (provenance moved to the meta line above).
  const header = makeEl(doc, 'header', { className: 'prnr-chunk-header' });
  append(header, makeEl(doc, 'h2', { text: chunk.title, className: 'prnr-chunk-title' }));
  append(card, header);

  // Path line (+ rename arrow when previousPath present) + a "reveal on GitHub"
  // affordance. All PR text via textContent; the reveal button carries no PR
  // content and simply re-points the diff at this chunk (scroll + spotlight).
  const pathLine = makeEl(doc, 'p', { className: 'prnr-chunk-path', attrs: { part: 'chunk-path' } });
  const pathText = makeEl(doc, 'span', { className: 'prnr-path-text' });
  if (chunk.previousPath !== undefined) {
    append(
      pathText,
      makeEl(doc, 'span', { text: chunk.previousPath, className: 'prnr-path-prev' }),
      makeEl(doc, 'span', { text: ' → ', className: 'prnr-path-arrow' }),
      makeEl(doc, 'span', { text: chunk.path, className: 'prnr-path-cur' }),
    );
  } else {
    append(pathText, makeEl(doc, 'span', { text: chunk.path, className: 'prnr-path-cur' }));
  }
  append(pathLine, pathText);
  if (opts.onReveal) {
    append(
      pathLine,
      makeButton(doc, {
        text: '↗ reveal',
        action: 'reveal',
        className: 'prnr-reveal',
        onClick: opts.onReveal,
      }),
    );
  }
  append(card, pathLine);

  // Optional summary.
  if (chunk.summary !== undefined && chunk.summary.length > 0) {
    append(card, makeEl(doc, 'p', { text: chunk.summary, className: 'prnr-chunk-summary' }));
  }

  // Author-mode "why above the line" row (U7, R9) — only for important chunks.
  if (chunk.important === true) append(card, importanceWhyRow(doc));

  // Decision section (U5, R6/M7) — omitted cleanly for structural-only chunks.
  const decision = decisionSection(doc, chunk.decision);
  if (decision !== undefined) append(card, decision);

  // Author-mode freeform note (U7, R10/R12): distinct from the structured
  // decision above — renders independently of `important`/`decision`, so a
  // note-only chunk shows just the note (no empty decision scaffolding).
  if (chunk.note !== undefined && chunk.note.length > 0) {
    append(card, chunkNoteBlock(doc, chunk.note));
  }

  // Inline code (R11): the chunk's actual source, syntax-highlighted, so the
  // reviewer sees the change itself — not just metadata. `renderHighlightedCode`
  // builds the <code> from a token tree via createElement/textContent — PR
  // content is only ever an inert text node, never parsed as markup (U6 rule).
  if (chunk.code !== undefined && chunk.code.length > 0) {
    const pre = makeEl(doc, 'pre', { className: 'prnr-code', attrs: { part: 'chunk-code' } });
    append(pre, renderHighlightedCode(doc, chunk.code, chunk.path) as unknown as El);
    append(card, pre);
  }

  // Why-panel (R11).
  append(card, renderWhyPanel(doc, opts.why));

  return card;
}

/**
 * Render one collapsed noise node (R9): a disclosure whose summary names the
 * file and whose body shows the demotion reason via textContent. Uses a native
 * `<details>` so expansion works without JS in the browser; the controller also
 * tracks expansion state so the stub (no `<details>` behavior) stays correct.
 */
export function renderNoiseNode(
  doc: MinimalDocument,
  chunk: Chunk,
  opts: { expanded: boolean },
): El {
  const details = makeEl(doc, 'details', {
    className: 'prnr-noise',
    attrs: { [CHUNK_ID_ATTR]: chunk.id, part: 'noise-node' },
  });
  if (opts.expanded) details.setAttribute('open', '');

  const summary = makeEl(doc, 'summary', { className: 'prnr-noise-summary' });
  append(
    summary,
    makeEl(doc, 'span', { text: chunk.title, className: 'prnr-noise-title' }),
    makeEl(doc, 'span', { text: chunk.path, className: 'prnr-noise-path' }),
  );
  // Kind pill (rename/generated/format/whitespace/moved) — a fixed enum, safe.
  if (chunk.noise) {
    append(
      summary,
      makeEl(doc, 'span', {
        text: chunk.noise.kind,
        className: 'prnr-noise-kind',
        attrs: { 'data-noise-kind': chunk.noise.kind },
      }),
    );
  }
  append(details, summary);

  // Body: the "why demoted" reason (textContent) + provenance badge.
  const body = makeEl(doc, 'div', { className: 'prnr-noise-body', attrs: { part: 'noise-reason' } });
  if (chunk.noise) {
    append(
      body,
      makeEl(doc, 'span', { text: chunk.noise.reason, className: 'prnr-noise-reason' }),
      provenanceBadge(doc, chunk.noise.provenance),
    );
  }
  append(details, body);
  return details;
}

/** Labels for the order toggle button, per mode (R5). */
export function orderToggleLabel(mode: OrderMode): string {
  return mode === 'causal' ? 'Order: Causal ⇄' : 'Order: Commit ⇄';
}

/**
 * Build a `<button>` with safe text + a stable `data-action`. `onClick`, when
 * supported by the environment, is wired via addEventListener (feature-detected
 * so the stub — which has no addEventListener — simply renders a static button).
 */
export function makeButton(
  doc: MinimalDocument,
  opts: { text: string; action: string; onClick?: () => void; className?: string },
): El {
  const btn = makeEl(doc, 'button', {
    text: opts.text,
    className: opts.className ?? 'prnr-btn',
    attrs: { type: 'button', 'data-action': opts.action, part: 'control' },
  });
  const withListener = btn as unknown as {
    addEventListener?: (type: string, handler: () => void) => void;
  };
  if (opts.onClick && typeof withListener.addEventListener === 'function') {
    withListener.addEventListener('click', opts.onClick);
  }
  return btn;
}
