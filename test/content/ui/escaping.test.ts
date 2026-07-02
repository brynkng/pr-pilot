/**
 * U6 escaping tests (plan §U6 — the XSS hard rule).
 *
 * PR content is attacker-controlled and the overlay runs in the content-script
 * context, so every PR-derived string (path, title, summary, ranking-signal
 * reason, noise reason, previousPath) MUST render via `textContent` / safe DOM
 * APIs — never `innerHTML` with unescaped content. These tests craft chunks
 * whose fields contain `<script>`/markup and prove:
 *   (1) the payload renders as INERT text (present verbatim in textContent), and
 *   (2) NO element with the injected tag name (`SCRIPT`/`IMG`) is ever created —
 *       i.e. the markup was never parsed into DOM (no injection).
 *
 * The DOM stub mirrors browser `textContent` semantics: assigning a string sets
 * text and clears children (it never parses markup), while `createElement` is the
 * ONLY way a tagged node comes into being — so a stray `<script>` element in the
 * tree could only appear if the code had parsed attacker HTML. It never does.
 */
import { describe, expect, it } from 'vitest';
import { mountReader } from '../../../src/content/ui/reader.js';
import { chunk, makeContainer, manifest, noise, signal, walk } from './_render.js';
import type { FakeElement } from '../_dom.js';

const IMG_XSS = '<img src=x onerror="alert(1)">';
const SCRIPT_XSS = '<script>alert(document.cookie)</script>';

/** Assert no element in the tree was created with any of the given tag names. */
function assertNoInjectedTags(rootEl: FakeElement, tags: string[]): void {
  const upper = tags.map((t) => t.toUpperCase());
  const injected = [...walk(rootEl)].filter((el) => upper.includes(el.tagName));
  expect(injected).toEqual([]);
}

describe('XSS — PR-derived strings render as inert text, never injected DOM', () => {
  it('a crafted chunk title renders verbatim with no <script> element created', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', title: `Fix ${SCRIPT_XSS} bug` })]);
    mountReader(root as unknown as ShadowRoot, m);

    const rootEl = root as unknown as FakeElement;
    // Payload present as literal text…
    expect(rootEl.collectText()).toContain(SCRIPT_XSS);
    // …and NO <script> node was parsed into the tree.
    assertNoInjectedTags(rootEl, ['script']);
  });

  it('a crafted file path (and previousPath rename) renders inert', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({
        id: 'a',
        path: `src/${IMG_XSS}.ts`,
        previousPath: `old/${SCRIPT_XSS}.ts`,
      }),
    ]);
    mountReader(root as unknown as ShadowRoot, m);

    const rootEl = root as unknown as FakeElement;
    const text = rootEl.collectText();
    expect(text).toContain(IMG_XSS);
    expect(text).toContain(SCRIPT_XSS);
    assertNoInjectedTags(rootEl, ['script', 'img']);
  });

  it('a crafted ranking-signal reason renders inert in the why-panel', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({
        id: 'a',
        signals: [signal({ kind: 'heuristic', reason: `Referenced here: ${IMG_XSS}` })],
      }),
    ]);
    mountReader(root as unknown as ShadowRoot, m);

    const rootEl = root as unknown as FakeElement;
    expect(rootEl.collectText()).toContain(IMG_XSS);
    assertNoInjectedTags(rootEl, ['img']);
  });

  it('a crafted noise reason renders inert when the noise node is expanded', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({ id: 'a' }),
      chunk({
        id: 'n',
        path: `dist/${IMG_XSS}.js`,
        noise: noise({ kind: 'generated', reason: `Generated: ${SCRIPT_XSS}` }),
      }),
    ]);
    const reader = mountReader(root as unknown as ShadowRoot, m);
    reader.toggleNoiseNode('n');

    const rootEl = root as unknown as FakeElement;
    const text = rootEl.collectText();
    expect(text).toContain(SCRIPT_XSS); // the demotion reason
    expect(text).toContain(IMG_XSS); // the noise node's path
    assertNoInjectedTags(rootEl, ['script', 'img']);
  });

  it('a crafted summary renders inert', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', summary: `Summary ${IMG_XSS} end` })]);
    mountReader(root as unknown as ShadowRoot, m);

    const rootEl = root as unknown as FakeElement;
    expect(rootEl.collectText()).toContain(IMG_XSS);
    assertNoInjectedTags(rootEl, ['img']);
  });
});
