/**
 * Page-driver spotlight tests, modelling GitHub's `/changes` (React) diff DOM as
 * verified live on 2026-07-10:
 *  - A file's row container is `div#diff-<sha256(path)>[role=region]`, and an
 *    unrendered file can carry TWO duplicate-id regions.
 *  - Rows render LAZILY per file, well after reveal runs.
 *  - A rendered row is `tr.diff-line-row` with a NEW-side cell
 *    `td.new-diff-line-number[data-line-number][data-grid-cell-id="diff-<hex>…"]`.
 *
 * Regression guards for the bug where the spotlight highlighted nothing on the
 * `/changes` view: the driver targeted a single (often empty / duplicate)
 * `#diff-<hex>` element and marked focus once, up front, before any rows existed.
 *
 * The shared _dom.ts stub returns null from querySelector and has no
 * querySelectorAll/closest/classList, so this file carries a purpose-built mini
 * DOM implementing just the surface the driver reads.
 */
import { describe, expect, it } from 'vitest';
import { createPageDriver } from '../../src/content/page-driver.js';
import type { Chunk } from '../../src/manifest-model/schema.js';

const FOCUS = 'prnr-focus-line';
const DIM_ROWS = 'prnr-dim-rows';
const DIM = 'prnr-dim';

class ClassList {
  readonly set = new Set<string>();
  add(c: string): void {
    this.set.add(c);
  }
  remove(c: string): void {
    this.set.delete(c);
  }
  contains(c: string): boolean {
    return this.set.has(c);
  }
}

/** A fake element supporting the subset the driver reads. */
class El {
  id = '';
  readonly classList = new ClassList();
  readonly attrs = new Map<string, string>();
  parent: El | undefined;
  readonly children: El[] = [];
  constructor(
    readonly tag: string,
    readonly doc: Doc,
  ) {}
  getAttribute(n: string): string | null {
    if (n === 'id') return this.id || null;
    return this.attrs.get(n) ?? null;
  }
  setAttribute(n: string, v: string): void {
    if (n === 'id') this.id = v;
    else this.attrs.set(n, v);
  }
  set className(v: string) {
    for (const c of v.split(/\s+/)) if (c) this.classList.add(c);
  }
  appendChild(child: El): El {
    child.parent = this;
    this.children.push(child);
    this.doc.notify();
    return child;
  }
  closest(sel: string): El | null {
    const want = sel.replace(/^\./, '');
    let cur: El | undefined = this;
    while (cur) {
      if (cur.tag === want || cur.classList.contains(want)) return cur;
      cur = cur.parent;
    }
    return null;
  }
  private descendants(): El[] {
    const out: El[] = [];
    const walk = (el: El): void => {
      for (const c of el.children) {
        out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): El | null {
    return this.descendants().find((e) => matches(e, sel)) ?? null;
  }
  querySelectorAll(sel: string): El[] {
    return this.descendants().filter((e) => matches(e, sel));
  }
}

/** Match a simple compound selector: `tag`, `.class`, `[attr]`, `[attr="v"]`, `[attr^="v"]`. */
function matches(el: El, sel: string): boolean {
  let s = sel.trim();
  const tagM = /^[a-zA-Z][\w-]*/.exec(s);
  let tag: string | null = null;
  if (tagM) {
    tag = tagM[0];
    s = s.slice(tagM[0].length);
  }
  const classes: string[] = [];
  const attrs: { name: string; op: string | undefined; val: string | undefined }[] = [];
  const re = /\.([\w-]+)|\[([\w-]+)(?:(\^?=)"([^"]*)")?\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m[1]) classes.push(m[1]);
    else attrs.push({ name: m[2]!, op: m[3], val: m[4] });
  }
  if (tag && el.tag !== tag.toLowerCase()) return false;
  for (const c of classes) if (!el.classList.contains(c)) return false;
  for (const a of attrs) {
    const v = el.getAttribute(a.name);
    if (v == null) return false;
    if (a.op === '=' && v !== a.val) return false;
    if (a.op === '^=' && !v.startsWith(a.val!)) return false;
  }
  return true;
}

class FakeMO {
  static live = new Set<FakeMO>();
  constructor(readonly cb: () => void) {}
  observe(): void {
    FakeMO.live.add(this);
  }
  disconnect(): void {
    FakeMO.live.delete(this);
  }
  static fireAll(): void {
    for (const o of [...FakeMO.live]) o.cb();
  }
}

class Doc {
  readonly root = new El('root', this);
  readonly head = new El('head', this);
  readonly body = new El('body', this);
  constructor() {
    this.root.appendChild(this.head);
    this.root.appendChild(this.body);
  }
  createElement(tag: string): El {
    return new El(tag, this);
  }
  getElementById(id: string): El | null {
    return this.root.querySelectorAll(`[id="${id}"]`)[0] ?? null;
  }
  querySelector(sel: string): El | null {
    return this.root.querySelector(sel);
  }
  querySelectorAll(sel: string): El[] {
    return this.root.querySelectorAll(sel);
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  notify(): void {
    FakeMO.fireAll();
  }
}

function makeWin(doc: Doc): Window {
  return {
    document: doc as unknown as Document,
    innerHeight: 800,
    MutationObserver: FakeMO as unknown as typeof MutationObserver,
    setTimeout: (fn: () => void) => {
      fn();
      return 0;
    },
    scrollBy: () => {},
  } as unknown as Window;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** A `[data-testid="diff-content"]` scroll region, the observer's stable root. */
function buildDiffContent(doc: Doc): El {
  const content = doc.createElement('div');
  content.setAttribute('data-testid', 'diff-content');
  doc.body.appendChild(content);
  return content;
}

/** Create the file's `#diff-<hex>` region under diff-content. */
function addRegion(doc: Doc, content: El, hex: string): El {
  const region = doc.createElement('div');
  region.id = `diff-${hex}`;
  region.setAttribute('role', 'region');
  content.appendChild(region);
  return region;
}

/** Append a rendered NEW-side row for `lineNo` (of file `hex`) into `parent`. */
function addRow(doc: Doc, parent: El, hex: string, lineNo: number): El {
  const tr = doc.createElement('tr');
  tr.className = 'diff-line-row';
  const cell = doc.createElement('td');
  cell.className = 'new-diff-line-number';
  cell.setAttribute('data-line-number', String(lineNo));
  cell.setAttribute('data-grid-cell-id', `diff-${hex}03f756ddef`);
  tr.appendChild(cell);
  parent.appendChild(tr);
  return tr;
}

describe('page-driver spotlight on the /changes view', () => {
  it('marks rows that render AFTER reveal (lazy diff) as focus', async () => {
    const path = 'src/render/Scene.tsx';
    const hex = await sha256Hex(path);
    const doc = new Doc();
    const content = buildDiffContent(doc);
    const region = addRegion(doc, content, hex);
    // Only the top of the range is rendered when reveal runs.
    addRow(doc, region, hex, 50);
    const row60 = addRow(doc, region, hex, 60);

    const driver = createPageDriver(makeWin(doc), { spotlight: true });
    const status = await driver.reveal({ path, line: 50, endLine: 278 } as unknown as Chunk);
    expect(status).toBe('revealed');
    expect(row60.classList.contains(FOCUS)).toBe(true);
    expect(region.classList.contains(DIM_ROWS)).toBe(true);

    // The reviewer scrolls; GitHub renders the onMove region (line 125).
    const row125 = addRow(doc, region, hex, 125); // fires the observer
    expect(row125.classList.contains(FOCUS)).toBe(true);
  });

  it('focuses rows even when they render OUTSIDE the #diff-<hex> container', async () => {
    // The live bug: rows are scoped by data-grid-cell-id, not always nested in
    // the region the driver found (duplicate/placeholder regions exist).
    const path = 'src/render/Scene.tsx';
    const hex = await sha256Hex(path);
    const doc = new Doc();
    const content = buildDiffContent(doc);
    // A duplicate, EMPTY region (what getElementById would return first).
    addRegion(doc, content, hex);
    // Rows render under a DIFFERENT subtree of diff-content (not the region).
    const grid = doc.createElement('table');
    content.appendChild(grid);

    const driver = createPageDriver(makeWin(doc), { spotlight: true });
    await driver.reveal({ path, line: 50, endLine: 278 } as unknown as Chunk);

    const row100 = addRow(doc, grid, hex, 100); // rendered outside #diff-<hex>
    expect(row100.classList.contains(FOCUS)).toBe(true);
  });

  it('does not focus rows outside the chunk range or from other files', async () => {
    const path = 'src/render/Scene.tsx';
    const hex = await sha256Hex(path);
    const otherHex = await sha256Hex('src/other.ts');
    const doc = new Doc();
    const content = buildDiffContent(doc);
    const region = addRegion(doc, content, hex);
    addRow(doc, region, hex, 50);

    const driver = createPageDriver(makeWin(doc), { spotlight: true });
    await driver.reveal({ path, line: 50, endLine: 120 } as unknown as Chunk);

    const below = addRow(doc, region, hex, 300); // past endLine
    const otherFileSameLine = addRow(doc, content, otherHex, 100); // different file, in range
    expect(below.classList.contains(FOCUS)).toBe(false);
    expect(otherFileSameLine.classList.contains(FOCUS)).toBe(false);
  });

  it('scrolls/highlights the chunk\'s first CHANGED row, not its (unchanged) start line', async () => {
    // A structural chunk starts at its declaration line (50), which is an
    // unchanged line in a collapsed gap — no diff row. The first rendered row in
    // range is line 54 (the first hunk inside the function). Reveal must target
    // that row, not fall back to the file container.
    const path = 'src/render/Scene.tsx';
    const hex = await sha256Hex(path);
    const doc = new Doc();
    const content = buildDiffContent(doc);
    const region = addRegion(doc, content, hex);
    const row54 = addRow(doc, region, hex, 54); // first changed line of the chunk
    addRow(doc, region, hex, 100);

    const driver = createPageDriver(makeWin(doc), { spotlight: true });
    await driver.reveal({ path, line: 50, endLine: 278 } as unknown as Chunk);

    // The focus/scroll target is the line-54 row (its declaration line 50 has no row).
    expect(row54.classList.contains('prnr-page-focus')).toBe(true);
    expect(row54.classList.contains(FOCUS)).toBe(true);
  });

  it('focuses only the chunk\'s changedRanges, not its whole span', async () => {
    // The chunk spans lines 50-278 but only 100-110 changed. A rendered row at
    // line 60 (inside the span, outside the changed window) must NOT be focused.
    const path = 'src/render/Scene.tsx';
    const hex = await sha256Hex(path);
    const doc = new Doc();
    const content = buildDiffContent(doc);
    const region = addRegion(doc, content, hex);
    const row60 = addRow(doc, region, hex, 60); // in span, NOT changed
    const row105 = addRow(doc, region, hex, 105); // in the changed window

    const driver = createPageDriver(makeWin(doc), { spotlight: true });
    await driver.reveal({
      path,
      line: 50,
      endLine: 278,
      changedRanges: [[100, 110]],
    } as unknown as Chunk);

    expect(row105.classList.contains(FOCUS)).toBe(true);
    expect(row60.classList.contains(FOCUS)).toBe(false);
    // The scroll/highlight target is the changed row, not the unchanged one.
    expect(row105.classList.contains('prnr-page-focus')).toBe(true);
  });

  it('dims sibling files and clears everything on dispose', async () => {
    const path = 'src/render/Scene.tsx';
    const hex = await sha256Hex(path);
    const otherHex = await sha256Hex('src/other.ts');
    const doc = new Doc();
    const content = buildDiffContent(doc);
    const region = addRegion(doc, content, hex);
    const other = addRegion(doc, content, otherHex);
    const row = addRow(doc, region, hex, 60);

    const driver = createPageDriver(makeWin(doc), { spotlight: true });
    await driver.reveal({ path, line: 50, endLine: 278 } as unknown as Chunk);
    expect(other.classList.contains(DIM)).toBe(true);
    expect(row.classList.contains(FOCUS)).toBe(true);

    driver.dispose();
    expect(other.classList.contains(DIM)).toBe(false);
    expect(region.classList.contains(DIM_ROWS)).toBe(false);
    expect(row.classList.contains(FOCUS)).toBe(false);
  });
});
