/**
 * U8 recap tests (plan §U8 / R13 — the re-entry recap).
 *
 * `renderRecap` turns a reconciliation result into a short "since your last look"
 * panel. It proves:
 *  - a first visit (no prior state) renders nothing (undefined);
 *  - a return visit reports how many verdicts carried forward;
 *  - changed/removed chunks are listed with their path + prior verdict so the
 *    reviewer knows where to look again (R13 "where you were");
 *  - counts pluralize correctly;
 *  - a crafted (attacker-controllable) path renders as INERT text — never DOM.
 *
 * Uses the dependency-free DOM stub established in U2/U6.
 */
import { describe, expect, it } from 'vitest';
import { renderRecap, RECAP_PART } from '../../../src/content/ui/recap.js';
import type { ReconcileResult } from '../../../src/storage/state.js';
import { FakeDocument, type FakeElement } from '../_dom.js';
import { findByAttr, findOneByAttr, walk } from './_render.js';

/** Render a recap result into the stub and return the panel element (or undefined). */
function render(result: ReconcileResult): FakeElement | undefined {
  const doc = new FakeDocument();
  return renderRecap(doc as unknown as Parameters<typeof renderRecap>[0], result) as unknown as
    | FakeElement
    | undefined;
}

describe('renderRecap', () => {
  it('renders nothing on a first visit (no prior state)', () => {
    expect(render({ carried: [], stale: [], hadPriorState: false })).toBeUndefined();
  });

  it('reports carried-forward verdicts when everything is unchanged', () => {
    const panel = render({
      carried: [
        { chunkId: 'a#0', chunkContentHash: 'H', kind: 'approve' },
        { chunkId: 'b#0', chunkContentHash: 'H2', kind: 'comment' },
      ],
      stale: [],
      hadPriorState: true,
    })!;
    expect(panel).toBeTruthy();
    expect(panel.getAttribute('part')).toBe(RECAP_PART);
    const carried = findOneByAttr(panel, 'part', 'recap-carried')!;
    expect(carried.getAttribute('data-carried-count')).toBe('2');
    expect(carried.collectText()).toContain('2 prior verdicts carried forward');
    // Nothing changed → no stale section at all.
    expect(findByAttr(panel, 'part', 'recap-stale-lead')).toHaveLength(0);
    expect(findByAttr(panel, 'part', 'recap-stale-item')).toHaveLength(0);
  });

  it('lists changed/removed chunks with path + prior verdict (where you were)', () => {
    const panel = render({
      carried: [{ chunkId: 'a#0', chunkContentHash: 'H', kind: 'approve' }],
      stale: [
        { chunkId: 'src/auth.ts#4', path: 'src/auth.ts', kind: 'request-changes' },
        { chunkId: 'src/gone.ts#0', path: 'src/gone.ts', kind: 'approve' },
      ],
      hadPriorState: true,
    })!;
    const lead = findOneByAttr(panel, 'part', 'recap-stale-lead')!;
    expect(lead.getAttribute('data-stale-count')).toBe('2');
    expect(lead.collectText()).toContain('2 previously-reviewed chunks');
    const items = findByAttr(panel, 'part', 'recap-stale-item');
    expect(items).toHaveLength(2);
    expect(items[0]!.collectText()).toBe('src/auth.ts — was request-changes');
    expect(items[0]!.getAttribute('data-chunk-id')).toBe('src/auth.ts#4');
    expect(items[1]!.collectText()).toBe('src/gone.ts — was approve');
  });

  it('pluralizes a single carried verdict and a single stale chunk', () => {
    const panel = render({
      carried: [{ chunkId: 'a#0', chunkContentHash: 'H', kind: 'approve' }],
      stale: [{ chunkId: 'b#0', path: 'src/b.ts', kind: 'comment' }],
      hadPriorState: true,
    })!;
    expect(findOneByAttr(panel, 'part', 'recap-carried')!.collectText()).toContain(
      '1 prior verdict carried forward',
    );
    expect(findOneByAttr(panel, 'part', 'recap-stale-lead')!.collectText()).toContain(
      '1 previously-reviewed chunk has changed',
    );
  });

  it('handles prior state where nothing carried forward', () => {
    const panel = render({
      carried: [],
      stale: [{ chunkId: 'b#0', path: 'src/b.ts', kind: 'approve' }],
      hadPriorState: true,
    })!;
    expect(findOneByAttr(panel, 'part', 'recap-carried')!.collectText()).toContain(
      'No prior verdicts carried forward',
    );
  });

  it('renders an attacker-controlled path as inert text (no injected DOM)', () => {
    const XSS = '<img src=x onerror="alert(1)">';
    const panel = render({
      carried: [],
      stale: [{ chunkId: `${XSS}#0`, path: XSS, kind: 'approve' }],
      hadPriorState: true,
    })!;
    // The payload is present verbatim as text…
    expect(findOneByAttr(panel, 'part', 'recap-stale-item')!.collectText()).toContain(XSS);
    // …but no <img> element was ever created (markup never parsed into DOM).
    const injected = [...walk(panel)].filter((el) => el.tagName === 'IMG');
    expect(injected).toEqual([]);
  });
});
