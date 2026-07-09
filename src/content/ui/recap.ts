/**
 * U8 — Re-entry recap ("delta since you last looked", R13).
 *
 * On reopening a PR the reviewer has partly reviewed, the overlay carries prior
 * verdicts forward onto unchanged chunks (contentHash-primary — see
 * `storage/state.ts#reconcileReviewState`) and renders this short recap so the
 * reviewer immediately sees what carried and what needs another look. It is a
 * read-only summary panel; the reader + verdict panels do the actual navigation.
 *
 * SECURITY (as everywhere in the overlay, U6): every dynamic string — chunk
 * paths, counts — is written via `textContent` / `setAttribute`, never
 * `innerHTML`. Paths originate from attacker-controllable PR content, so they
 * are rendered inert.
 */

import type { ReconcileResult } from '../../storage/state.js';
import { append, makeEl, type El } from './view.js';

/** `part` the host page (and tests) can target to find the recap panel. */
export const RECAP_PART = 'recap';

/**
 * Render the re-entry recap for a reconciliation result, or `undefined` when
 * there is nothing to recap (a first visit — no prior state). Returning
 * `undefined` lets the caller skip mounting an empty panel entirely.
 */
export function renderRecap(
  doc: Parameters<typeof makeEl>[0],
  result: ReconcileResult,
): El | undefined {
  if (!result.hadPriorState) return undefined;

  const carriedCount = result.carried.length;
  const staleCount = result.stale.length;

  const panel = makeEl(doc, 'section', {
    className: 'prnr-recap',
    attrs: { part: RECAP_PART, role: 'status', 'aria-label': 'Review recap since your last look' },
  });
  append(
    panel,
    makeEl(doc, 'h3', { text: 'Since your last look', className: 'prnr-recap-heading' }),
  );

  append(
    panel,
    makeEl(doc, 'p', {
      text:
        carriedCount === 0
          ? 'No prior verdicts carried forward.'
          : `${carriedCount} prior verdict${carriedCount === 1 ? '' : 's'} carried forward on unchanged chunks.`,
      className: 'prnr-recap-carried',
      attrs: { part: 'recap-carried', 'data-carried-count': String(carriedCount) },
    }),
  );

  if (staleCount > 0) {
    append(
      panel,
      makeEl(doc, 'p', {
        text:
          `${staleCount} previously-reviewed chunk${staleCount === 1 ? '' : 's'} ` +
          `${staleCount === 1 ? 'has' : 'have'} changed or been removed since — re-review:`,
        className: 'prnr-recap-stale-lead',
        attrs: { part: 'recap-stale-lead', 'data-stale-count': String(staleCount) },
      }),
    );
    const list = makeEl(doc, 'ul', {
      className: 'prnr-recap-stale-list',
      attrs: { part: 'recap-stale-list' },
    });
    for (const item of result.stale) {
      append(
        list,
        makeEl(doc, 'li', {
          // path + prior verdict kind — both plain text, rendered via textContent.
          text: `${item.path} — was ${item.kind}`,
          className: 'prnr-recap-stale-item',
          attrs: { part: 'recap-stale-item', 'data-chunk-id': item.chunkId },
        }),
      );
    }
    append(panel, list);
  }

  return panel;
}
