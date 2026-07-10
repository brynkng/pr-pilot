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
import { decisionSection } from '../../../src/content/ui/view.js';
import type { DecisionNode } from '../../../src/manifest-model/schema.js';
import { FakeDocument, FakeElement } from '../_dom.js';
import { walk } from './_render.js';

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
