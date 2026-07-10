/**
 * Overlay-chrome tests: the visible, draggable/dockable panel the Reader mounts
 * into. Structure (panel + title bar + dock controls + body), a float default,
 * and idempotent reuse (so drag/dock placement survives re-renders). Drag/dock
 * behavior itself is browser-only (guarded); the stub exercises the structure.
 */
import { describe, expect, it } from 'vitest';
import { ensureOverlayChrome, DOCKS } from '../../../src/content/ui/overlay.js';
import { makeContainer, findByAttr, findOneByAttr } from './_render.js';
import type { FakeElement } from '../_dom.js';

describe('ensureOverlayChrome', () => {
  it('builds a panel with a title bar, dock controls, and a body', () => {
    const { doc, root } = makeContainer();
    const body = ensureOverlayChrome(root as unknown as ShadowRoot, doc as unknown as Document);
    const rootEl = root as unknown as FakeElement;

    expect(findByAttr(rootEl, 'part', 'panel')).toHaveLength(1);
    expect(findByAttr(rootEl, 'part', 'panel-bar')).toHaveLength(1);
    expect(findByAttr(rootEl, 'part', 'panel-body')).toHaveLength(1);
    // A dock control exists for every dock position.
    for (const dock of DOCKS) {
      expect(findByAttr(rootEl, 'data-dock', dock).length).toBeGreaterThanOrEqual(1);
    }
    // Defaults to floating; the returned element is the body.
    expect(findOneByAttr(rootEl, 'part', 'panel')!.getAttribute('data-dock')).toBe('float');
    expect(body.getAttribute('part')).toBe('panel-body');
  });

  it('is idempotent: reuses and clears the same body, never duplicating the panel', () => {
    const { doc, root } = makeContainer();
    const body1 = ensureOverlayChrome(root as unknown as ShadowRoot, doc as unknown as Document);
    body1.appendChild(doc.createElement('span') as unknown as HTMLElement);

    const body2 = ensureOverlayChrome(root as unknown as ShadowRoot, doc as unknown as Document);
    expect(body2).toBe(body1); // same body reference → placement/drag state preserved
    expect((body2 as unknown as FakeElement).children).toHaveLength(0); // cleared for re-render
    expect(findByAttr(root as unknown as FakeElement, 'part', 'panel')).toHaveLength(1); // not duplicated
  });
});
