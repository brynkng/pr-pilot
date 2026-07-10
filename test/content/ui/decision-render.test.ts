/**
 * U5 (Mode 2) test scenarios (plan §Implementation Units / U5):
 *  - a chunk with an authored decision renders chosen/rationale/reversibility/
 *    blastRadius and each rejected alternative as inert text, with an
 *    Authored badge
 *  - a structural-only chunk renders no decision section (no empty scaffolding)
 *  - a decision field containing markup renders as inert text, no DOM injection
 *  - an inferred-retroactive decision renders with the correct badge
 *    (provenance-agnostic renderer)
 */
import { describe, expect, it } from 'vitest';
import { decisionSection, chunkNoteBlock } from '../../../src/content/ui/view.js';
import { mountReader } from '../../../src/content/ui/reader.js';
import type { DecisionNode } from '../../../src/manifest-model/schema.js';
import { FakeDocument, FakeElement } from '../_dom.js';
import { chunk, findByAttr, findOneByAttr, makeContainer, manifest, walk } from './_render.js';

const SCRIPT_XSS = '<script>alert(document.cookie)</script>';

function fullDecision(over: Partial<DecisionNode> = {}): DecisionNode {
  return {
    provenance: 'authored',
    chosen: 'Add an explicit expiry guard clause',
    alternativesRejected: [
      { description: 'Rely on the JWT library default', reason: 'silently accepted expired tokens' },
      { description: 'Add a cron sweep' },
    ],
    rationale: 'Original code mishandled expired tokens.',
    reversibility: 'reversible',
    blastRadius: 'src/auth/** only',
    ...over,
  };
}

describe('decisionSection (U5)', () => {
  it('renders chosen/rationale/reversibility/blastRadius + rejected alternatives with an Authored badge', () => {
    const doc = new FakeDocument();
    const section = decisionSection(doc, fullDecision()) as unknown as FakeElement;
    expect(section).toBeDefined();

    const text = section.collectText();
    expect(text).toContain('Add an explicit expiry guard clause');
    expect(text).toContain('Original code mishandled expired tokens.');
    expect(text).toContain('reversible');
    expect(text).toContain('src/auth/** only');
    expect(text).toContain('Rely on the JWT library default');
    expect(text).toContain('silently accepted expired tokens');
    expect(text).toContain('Add a cron sweep');

    const badge = [...walk(section)].find((el) => el.getAttribute('data-provenance') !== null);
    expect(badge?.getAttribute('data-provenance')).toBe('authored');
    expect(badge?.textContent).toBe('Authored');
  });

  it('renders nothing for a structural-only chunk (no decision content, no empty scaffolding)', () => {
    const doc = new FakeDocument();
    expect(decisionSection(doc, undefined)).toBeUndefined();
    expect(decisionSection(doc, { provenance: 'structural' })).toBeUndefined();
  });

  it('renders a decision field containing markup as inert text — no DOM injection', () => {
    const doc = new FakeDocument();
    const section = decisionSection(doc, fullDecision({ rationale: `Because ${SCRIPT_XSS}` })) as unknown as
      | FakeElement
      | undefined;
    expect(section).toBeDefined();
    const el = section!;

    expect(el.collectText()).toContain(SCRIPT_XSS);
    const injected = [...walk(el)].filter((n) => n.tagName === 'SCRIPT');
    expect(injected).toEqual([]);
  });

  it('renders an inferred-retroactive decision with the correct badge (provenance-agnostic)', () => {
    const doc = new FakeDocument();
    const section = decisionSection(
      doc,
      fullDecision({ provenance: 'inferred-retroactive', confidence: 0.6 }),
    ) as unknown as FakeElement;
    expect(section).toBeDefined();
    const badge = [...walk(section)].find((el) => el.getAttribute('data-provenance') !== null);
    expect(badge?.getAttribute('data-provenance')).toBe('inferred-retroactive');
  });
});

describe('U7 — importance marker + chunk note rendering', () => {
  it('renders a chunk note as inert text via chunkNoteBlock, no DOM injection', () => {
    const doc = new FakeDocument();
    const block = chunkNoteBlock(doc, `Ignore the test churn. ${SCRIPT_XSS}`) as unknown as FakeElement;
    expect(block.collectText()).toContain(SCRIPT_XSS);
    expect(block.collectText()).toContain('Ignore the test churn.');
    const injected = [...walk(block)].filter((n) => n.tagName === 'SCRIPT');
    expect(injected).toEqual([]);
    const badge = [...walk(block)].find((el) => el.getAttribute('data-provenance') !== null);
    expect(badge?.getAttribute('data-provenance')).toBe('authored');
  });

  it('a chunk.note containing markup renders as inert text in the full reader (escaping)', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', note: `Aside: ${SCRIPT_XSS}` })]);
    mountReader(root as unknown as ShadowRoot, m);
    const rootEl = root as unknown as FakeElement;
    expect(rootEl.collectText()).toContain(SCRIPT_XSS);
    expect([...walk(rootEl)].filter((n) => n.tagName === 'SCRIPT')).toEqual([]);
  });

  it('chunk.important renders an importance marker with an authored provenance attr', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', important: true })]);
    mountReader(root as unknown as ShadowRoot, m);
    const rootEl = root as unknown as FakeElement;
    const marker = findOneByAttr(rootEl, 'part', 'importance-marker');
    expect(marker).toBeDefined();
    expect(marker!.getAttribute('data-authored')).toBe('true');
    expect(findOneByAttr(rootEl, 'part', 'importance-why')).toBeDefined();
  });

  it('a chunk with a note but no decision renders the note with no empty decision scaffolding', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', note: 'just an aside' })]);
    mountReader(root as unknown as ShadowRoot, m);
    const rootEl = root as unknown as FakeElement;
    expect(findByAttr(rootEl, 'part', 'chunk-note')).toHaveLength(1);
    expect(findByAttr(rootEl, 'part', 'decision')).toHaveLength(0);
  });

  it('a chunk with both a decision and a note renders both, visually separable', () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({
        id: 'a',
        note: 'a freeform aside',
        decision: { provenance: 'authored', chosen: 'x' },
      }),
    ]);
    mountReader(root as unknown as ShadowRoot, m);
    const rootEl = root as unknown as FakeElement;
    expect(findByAttr(rootEl, 'part', 'chunk-note')).toHaveLength(1);
    expect(findByAttr(rootEl, 'part', 'decision')).toHaveLength(1);
  });
});
