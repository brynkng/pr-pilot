/**
 * Overlay-chrome tests: the visible, draggable/dockable panel the Reader mounts
 * into. Structure (panel + title bar + dock controls + body), a float default,
 * and idempotent reuse (so drag/dock placement survives re-renders). Drag/dock
 * behavior itself is browser-only (guarded); the stub exercises the structure.
 */
import { describe, expect, it } from 'vitest';
import { ensureOverlayChrome, measureOverlayInsets, DOCKS } from '../../../src/content/ui/overlay.js';
import { makeContainer, findByAttr, findOneByAttr } from './_render.js';
import type { FakeElement } from '../_dom.js';

/** A viewport of `w`×`h` for the inset math (only innerWidth/innerHeight matter). */
function fakeWindow(w: number, h: number): Window & typeof globalThis {
  return { innerWidth: w, innerHeight: h } as unknown as Window & typeof globalThis;
}

/**
 * A container whose `.prnr-panel` reports `rect` from getBoundingClientRect, so
 * measureOverlayInsets can derive the reserved edge without a real DOM.
 */
function containerWithPanel(rect: Partial<DOMRect> | null): ShadowRoot | HTMLElement {
  const panel =
    rect === null
      ? null
      : { getBoundingClientRect: (): DOMRect => rect as DOMRect };
  return {
    querySelector: (sel: string) => (sel === '.prnr-panel' ? panel : null),
  } as unknown as ShadowRoot | HTMLElement;
}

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

  it('builds a resize handle for every resizable edge/corner', () => {
    const { doc, root } = makeContainer();
    ensureOverlayChrome(root as unknown as ShadowRoot, doc as unknown as Document);
    const rootEl = root as unknown as FakeElement;
    for (const dir of ['e', 'w', 'n', 's', 'se']) {
      expect(findByAttr(rootEl, 'data-resize', dir)).toHaveLength(1);
    }
  });
});

describe('measureOverlayInsets', () => {
  const W = 1000;
  const H = 800;

  it('reports a top inset for a top-docked (full-width, top-anchored) panel', () => {
    const container = containerWithPanel({ left: 0, right: W, top: 0, bottom: 300 });
    expect(measureOverlayInsets(container, fakeWindow(W, H))).toEqual({
      top: 300,
      right: 0,
      bottom: 0,
      left: 0,
    });
  });

  it('reports a bottom inset for a bottom-docked panel', () => {
    const container = containerWithPanel({ left: 0, right: W, top: 500, bottom: H });
    expect(measureOverlayInsets(container, fakeWindow(W, H))).toEqual({
      top: 0,
      right: 0,
      bottom: 300, // H - top
      left: 0,
    });
  });

  it('reports left/right insets for the side docks', () => {
    const left = containerWithPanel({ left: 0, right: 440, top: 0, bottom: H });
    expect(measureOverlayInsets(left, fakeWindow(W, H))).toEqual({ top: 0, right: 0, bottom: 0, left: 440 });

    const right = containerWithPanel({ left: 560, right: W, top: 0, bottom: H });
    expect(measureOverlayInsets(right, fakeWindow(W, H))).toEqual({ top: 0, right: 440, bottom: 0, left: 0 });
  });

  it('reserves nothing for a floating panel that touches no full edge', () => {
    const container = containerWithPanel({ left: 500, right: 940, top: 72, bottom: 500 });
    expect(measureOverlayInsets(container, fakeWindow(W, H))).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
  });

  it('returns zero insets when there is no panel or no viewport', () => {
    expect(measureOverlayInsets(containerWithPanel(null), fakeWindow(W, H))).toEqual({
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
    });
    const full = containerWithPanel({ left: 0, right: W, top: 0, bottom: H });
    expect(measureOverlayInsets(full, fakeWindow(0, 0))).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
  });
});
