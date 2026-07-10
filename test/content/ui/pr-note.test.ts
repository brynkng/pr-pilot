/**
 * U8 (feat/author-mode-annotations) whole-PR note banner tests.
 *
 * `renderPrNote` turns `NarrativeManifest.note` into a banner at the top of
 * the reader, distinct from the U8 re-entry recap. It proves:
 *  - markup-looking note text renders as inert (AE5);
 *  - no manifest note → no banner mounted;
 *  - the banner carries a stable `part` distinct from `recap`.
 */
import { describe, expect, it } from 'vitest';
import { renderPrNote, PR_NOTE_PART } from '../../../src/content/ui/pr-note.js';
import { RECAP_PART } from '../../../src/content/ui/recap.js';
import { FakeDocument, type FakeElement } from '../_dom.js';
import { walk } from './_render.js';

const SCRIPT_XSS = '<script>alert(document.cookie)</script>';

describe('renderPrNote', () => {
  it('Covers AE5. renders a note containing markup as inert, literal text', () => {
    const doc = new FakeDocument();
    const panel = renderPrNote(
      doc as unknown as Parameters<typeof renderPrNote>[0],
      `Ignore the test churn. ${SCRIPT_XSS}`,
    ) as unknown as FakeElement;
    expect(panel).toBeDefined();
    expect(panel.collectText()).toContain(SCRIPT_XSS);
    expect([...walk(panel)].filter((n) => n.tagName === 'SCRIPT')).toEqual([]);
  });

  it('renders nothing when there is no manifest note', () => {
    const doc = new FakeDocument();
    expect(renderPrNote(doc as unknown as Parameters<typeof renderPrNote>[0], undefined)).toBeUndefined();
  });

  it('renders nothing for an empty/whitespace-only note', () => {
    const doc = new FakeDocument();
    expect(renderPrNote(doc as unknown as Parameters<typeof renderPrNote>[0], '   ')).toBeUndefined();
  });

  it('carries a part distinct from the recap banner', () => {
    const doc = new FakeDocument();
    const panel = renderPrNote(
      doc as unknown as Parameters<typeof renderPrNote>[0],
      'a whole-PR note',
    ) as unknown as FakeElement;
    expect(panel.getAttribute('part')).toBe(PR_NOTE_PART);
    expect(PR_NOTE_PART).not.toBe(RECAP_PART);
  });
});
