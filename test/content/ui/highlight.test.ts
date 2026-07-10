/**
 * U12 syntax-highlighting tests:
 *  - highlights a supported language into hljs-classed spans
 *  - the aggregate textContent ALWAYS equals the original source (no chars
 *    added/dropped — copy-safety + the U6 escaping invariant)
 *  - attacker markup in code stays inert text (never an element)
 *  - unsupported language / no-text-node environment → plain <code> fallback
 */
import { describe, expect, it } from 'vitest';
import { renderHighlightedCode, hljsLanguageForPath } from '../../../src/content/ui/highlight.js';

/** A tiny DOM node good enough for the walker + assertions. */
class FakeNode {
  tag: string;
  attrs: Record<string, string> = {};
  children: FakeNode[] = [];
  #text = '';
  isText: boolean;
  constructor(tag: string, opts: { text?: string; isText?: boolean } = {}) {
    this.tag = tag;
    this.isText = opts.isText ?? false;
    if (opts.text !== undefined) this.#text = opts.text;
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  appendChild(child: FakeNode): FakeNode {
    this.children.push(child);
    return child;
  }
  set textContent(v: string) {
    this.#text = v;
    this.children = [];
  }
  get textContent(): string {
    if (this.isText || this.children.length === 0) return this.#text;
    return this.children.map((c) => c.textContent).join('');
  }
}

function makeDoc(withTextNodes: boolean) {
  return {
    createElement: (tag: string) => new FakeNode(tag),
    ...(withTextNodes ? { createTextNode: (data: string) => new FakeNode('#text', { text: data, isText: true }) } : {}),
  } as unknown as Parameters<typeof renderHighlightedCode>[0];
}

/** Collect every `class` attribute value in the subtree. */
function classes(node: FakeNode): string[] {
  const out: string[] = [];
  const walk = (n: FakeNode): void => {
    if (n.attrs['class']) out.push(n.attrs['class']);
    n.children.forEach(walk);
  };
  walk(node);
  return out;
}

describe('hljsLanguageForPath', () => {
  it('maps our segmented languages (tsx/jsx fold into ts/js)', () => {
    expect(hljsLanguageForPath('src/a.ts')).toBe('typescript');
    expect(hljsLanguageForPath('src/a.tsx')).toBe('typescript');
    expect(hljsLanguageForPath('src/a.d.ts')).toBe('typescript');
    expect(hljsLanguageForPath('src/a.js')).toBe('javascript');
    expect(hljsLanguageForPath('src/a.jsx')).toBe('javascript');
    expect(hljsLanguageForPath('data/a.json')).toBe('json');
    expect(hljsLanguageForPath('main.py')).toBeUndefined();
    expect(hljsLanguageForPath('README.md')).toBeUndefined();
  });
});

describe('renderHighlightedCode', () => {
  it('produces hljs-classed spans for TypeScript while preserving exact text', () => {
    const code = 'export function add(a: number): number {\n  return a + 1;\n}';
    const el = renderHighlightedCode(makeDoc(true), code, 'src/math.ts') as unknown as FakeNode;
    expect(el.tag).toBe('code');
    // Something got tokenized.
    const cls = classes(el);
    expect(cls.some((c) => c.startsWith('hljs-'))).toBe(true);
    // Invariant: no character added or lost.
    expect(el.textContent).toBe(code);
  });

  it('keeps attacker markup in code as inert text (never an element)', () => {
    const code = 'const x = "</script><img src=x onerror=alert(1)>";';
    const el = renderHighlightedCode(makeDoc(true), code, 'src/x.ts') as unknown as FakeNode;
    // Reassembled text is byte-identical; no <img>/<script> element was created.
    expect(el.textContent).toBe(code);
    const walkTags: string[] = [];
    const walk = (n: FakeNode): void => {
      walkTags.push(n.tag);
      n.children.forEach(walk);
    };
    walk(el);
    expect(walkTags).not.toContain('img');
    expect(walkTags).not.toContain('script');
  });

  it('falls back to plain <code> for an unsupported language', () => {
    const code = 'def foo():\n    return 1';
    const el = renderHighlightedCode(makeDoc(true), code, 'scripts/x.py') as unknown as FakeNode;
    expect(el.textContent).toBe(code);
    expect(classes(el).some((c) => c.startsWith('hljs-'))).toBe(false);
  });

  it('falls back to plain <code> when the environment has no text nodes (stub)', () => {
    const code = 'const y = 2;';
    const el = renderHighlightedCode(makeDoc(false), code, 'src/y.ts') as unknown as FakeNode;
    expect(el.textContent).toBe(code);
    expect(classes(el).some((c) => c.startsWith('hljs-'))).toBe(false);
  });
});
