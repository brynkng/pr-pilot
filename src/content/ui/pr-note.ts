/**
 * U8 (feat/author-mode-annotations) — Whole-PR note banner (R11, R12, AE5).
 *
 * Renders `NarrativeManifest.note` (carried from the intent file's root note,
 * U4) as a banner at the top of the reader panel, distinct from the U8
 * re-entry recap (`recap.ts`) — a different `part` name so the host page/tests
 * can tell them apart. Mirrors `renderRecap`'s return-`undefined`-when-empty
 * pattern so the caller can skip mounting an empty panel entirely.
 *
 * SECURITY: `note` is attacker-controlled PR/author content — rendered
 * exclusively via `textContent`, never `innerHTML` (the U6 escaping
 * discipline).
 */

import { append, makeEl, provenanceBadge, type El } from './view.js';

/** `part` the host page (and tests) can target to find the PR-note banner. */
export const PR_NOTE_PART = 'pr-note';

/**
 * Render the whole-PR note banner, or `undefined` when there is no note (or
 * it is empty/whitespace-only) — the caller then mounts nothing.
 */
export function renderPrNote(doc: Parameters<typeof makeEl>[0], note: string | undefined): El | undefined {
  if (note === undefined || note.trim().length === 0) return undefined;

  const panel = makeEl(doc, 'section', {
    className: 'prnr-pr-note',
    attrs: { part: PR_NOTE_PART, role: 'note', 'aria-label': 'Author note for this pull request' },
  });

  const header = makeEl(doc, 'header', { className: 'prnr-pr-note-header' });
  append(
    header,
    makeEl(doc, 'h3', { text: 'Author note', className: 'prnr-pr-note-heading' }),
    provenanceBadge(doc, 'authored'),
  );
  append(panel, header);

  // `note` is attacker-controlled PR/author content — textContent only.
  append(panel, makeEl(doc, 'p', { text: note, className: 'prnr-pr-note-text' }));

  return panel;
}
