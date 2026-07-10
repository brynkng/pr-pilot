/**
 * U12 — Syntax highlighting for the Reader's inline code preview.
 *
 * The code shown in a chunk card is attacker-controlled PR content, so we must
 * NOT build it from an HTML string (the U6 no-`innerHTML` rule). Instead we run
 * a token/AST highlighter — `lowlight` (highlight.js) which returns a `hast`
 * tree of plain objects — and walk that tree building DOM with `createElement` +
 * `createTextNode`/`textContent`. Highlight class names come from a fixed
 * grammar (never from PR content); the code text only ever enters the DOM as an
 * inert text node. CSP-safe: highlight.js core uses no `eval`/`new Function`.
 *
 * Only the languages we segment are registered (ts/tsx→typescript, js/jsx→
 * javascript, json). Anything else — or any failure — renders as plain text, so
 * the preview never breaks.
 */

import { createLowlight } from 'lowlight';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import json from 'highlight.js/lib/languages/json';

const lowlight = createLowlight({ javascript, typescript, json });

/** A `hast` node as lowlight emits it (structurally minimal for our walk). */
interface HastNode {
  type: 'root' | 'element' | 'text';
  tagName?: string;
  value?: string;
  properties?: { className?: string[] | string };
  children?: HastNode[];
}

/** The minimal document surface the walker needs (browser + test stub share it). */
interface MinimalDoc {
  createElement(tag: string): MinimalNode;
  createTextNode?(data: string): MinimalNode;
}
interface MinimalNode {
  setAttribute(name: string, value: string): void;
  appendChild(child: MinimalNode): MinimalNode;
  textContent: string;
}

/** Map a repo-relative path to a highlight.js language id, or undefined. */
export function hljsLanguageForPath(path: string): string | undefined {
  const p = path.toLowerCase();
  if (p.endsWith('.json') || p.endsWith('.jsonc')) return 'json';
  if (
    p.endsWith('.d.ts') ||
    p.endsWith('.tsx') ||
    p.endsWith('.ts') ||
    p.endsWith('.mts') ||
    p.endsWith('.cts')
  ) {
    return 'typescript';
  }
  if (p.endsWith('.jsx') || p.endsWith('.js') || p.endsWith('.mjs') || p.endsWith('.cjs')) {
    return 'javascript';
  }
  return undefined;
}

/** Append a hast node (and its subtree) to `parent`, building DOM safely. */
function appendHast(doc: MinimalDoc, parent: MinimalNode, node: HastNode): void {
  if (node.type === 'text') {
    // Code text — inert text node, never parsed as markup.
    parent.appendChild(doc.createTextNode!(node.value ?? ''));
    return;
  }
  if (node.type === 'element') {
    const el = doc.createElement(node.tagName ?? 'span');
    const cls = node.properties?.className;
    const className = Array.isArray(cls) ? cls.join(' ') : cls;
    if (className) el.setAttribute('class', className);
    for (const child of node.children ?? []) appendHast(doc, el, child);
    parent.appendChild(el);
    return;
  }
  // root / unknown: flatten children into the parent.
  for (const child of node.children ?? []) appendHast(doc, parent, child);
}

/**
 * Build a `<code>` element for `code`, syntax-highlighted for the file at `path`
 * when the language is supported and the environment can build text nodes.
 * Falls back to a single plain-text `<code>` otherwise (and on any error), so the
 * aggregate `textContent` always equals the original source.
 */
export function renderHighlightedCode(doc: MinimalDoc, code: string, path: string): MinimalNode {
  const codeEl = doc.createElement('code');
  codeEl.setAttribute('class', 'prnr-code-text hljs');

  const language = hljsLanguageForPath(path);
  // No supported grammar, or a DOM without text nodes (the test stub) → plain.
  if (!language || typeof doc.createTextNode !== 'function') {
    codeEl.textContent = code;
    return codeEl;
  }
  try {
    const tree = lowlight.highlight(language, code) as unknown as HastNode;
    for (const child of tree.children ?? []) appendHast(doc, codeEl, child);
  } catch {
    // Highlighting must never break the preview.
    codeEl.textContent = code;
  }
  return codeEl;
}
