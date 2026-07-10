/**
 * U10/U11 (feat/author-mode-annotations) author-mode editor + export tests.
 *
 * U10 (plan test scenarios):
 *  - Covers AE6. toggling importance on a chunk, then navigating away/back
 *    before export, still shows the local edit;
 *  - typing in the note field does not trigger reader navigation shortcuts
 *    (the existing keydown guard already excludes INPUT/TEXTAREA — proven
 *    here by using real textarea/input elements the guard recognizes);
 *  - author mode renders a visibly distinct affordance from reviewer mode;
 *  - a PR-note edit persists to the local store keyed by branch/PR.
 *
 * U11 (plan test scenarios):
 *  - Covers AE3. a local edit marking an existing skill-authored anchor
 *    important + a note → export keeps the decision AND gains importance/note;
 *  - Covers AE4. an export entry for one path + an existing entry for a
 *    different path → merged file contains both;
 *  - the exported JSON passes validateIntentFile;
 *  - clipboard and download paths emit identical JSON (the SAME text is
 *    handed once to `onExport`, so both consumers necessarily see the same
 *    string — verified via the callback payload);
 *  - reconcile with no pre-existing file → export is just the local edits.
 */
import { describe, expect, it } from 'vitest';
import {
  AuthorModeController,
  applyAuthorModeEdits,
  buildIntentFileFromEdits,
  mountAuthorMode,
  reconcileIntentFiles,
  AUTHOR_MODE_PART,
} from '../../../src/content/ui/author-mode.js';
import { validateIntentFile } from '../../../src/manifest-model/intent-validate.js';
import type { IntentFile } from '../../../src/manifest-model/intent.js';
import { mountReader } from '../../../src/content/ui/reader.js';
import { chunk, findByAttr, findOneByAttr, makeContainer, manifest } from './_render.js';
import type { FakeElement, FakeShadowRoot } from '../_dom.js';

/**
 * Mount the reader and author-mode into SEPARATE sibling sub-containers under
 * the same shadow root (mirroring `inject.ts`'s host-div layout) — each
 * controller's `render()` calls `replaceChildren()` on its OWN container, so
 * mounting both into the bare root directly (which the reader would then
 * wipe) is wrong.
 */
function mountBoth(root: FakeShadowRoot, m: ReturnType<typeof manifest>, storage: MemStorage) {
  const readerHost = root.ownerDocument.createElement('div');
  const authorHost = root.ownerDocument.createElement('div');
  root.appendChild(readerHost);
  root.appendChild(authorHost);
  const reader = mountReader(readerHost as unknown as ShadowRoot, m);
  const ctrl = mountAuthorMode(authorHost as unknown as ShadowRoot, m, reader, storage);
  return { reader, ctrl };
}

/** A tiny in-memory storage area satisfying the author-mode storage surface. */
class MemStorage {
  #data = new Map<string, unknown>();
  async get(key: string): Promise<Record<string, unknown>> {
    return this.#data.has(key) ? { [key]: this.#data.get(key) } : {};
  }
  async set(items: Record<string, unknown>): Promise<void> {
    for (const [k, v] of Object.entries(items)) this.#data.set(k, v);
  }
}

const CAPTURED_AGAINST = { owner: 'octocat', repo: 'hello-world', baseSha: 'base', headSha: 'a'.repeat(40) };

describe('AuthorModeController (U10)', () => {
  it('Covers AE6. a toggled-important chunk survives navigating away and back, before export', async () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a' }), chunk({ id: 'b' })]);
    const storage = new MemStorage();
    const { reader, ctrl } = mountBoth(root, m, storage);
    await ctrl.whenReady;

    ctrl.toggle(true);
    ctrl.setChunkImportant('a', true);
    expect(ctrl.edits.chunks['a']?.important).toBe(true);

    // Navigate away and back.
    reader.next();
    reader.prev();
    expect(ctrl.edits.chunks['a']?.important).toBe(true);
    expect(m.chunks.find((c) => c.id === 'a')!.important).toBe(true);
  });

  it('renders a visibly distinct affordance from reviewer mode (its own part + data attr)', async () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a' })]);
    const storage = new MemStorage();
    const { ctrl } = mountBoth(root, m, storage);
    await ctrl.whenReady;

    const panel = findOneByAttr(root as unknown as FakeElement, 'part', AUTHOR_MODE_PART)!;
    expect(panel.getAttribute('data-author-mode')).toBe('false');
    ctrl.toggle(true);
    const panelOn = findOneByAttr(root as unknown as FakeElement, 'part', AUTHOR_MODE_PART)!;
    expect(panelOn.getAttribute('data-author-mode')).toBe('true');
  });

  it('a PR-note edit persists to the local store keyed by PR identity', async () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a' })]);
    const storage = new MemStorage();
    const { ctrl } = mountBoth(root, m, storage);
    await ctrl.whenReady;

    ctrl.toggle(true);
    ctrl.setPrNote('Ignore the test churn.');
    expect(m.note).toBe('Ignore the test churn.');

    const key = `authorMode.edits.${m.pr.owner}/${m.pr.repo}/${m.pr.number}`;
    const stored = (await storage.get(key))[key] as { prNote?: string } | undefined;
    expect(stored?.prNote).toBe('Ignore the test churn.');
  });

  it('typing into the note/PR-note fields uses real INPUT/TEXTAREA elements (excluded by the reader keydown guard)', async () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a' })]);
    const storage = new MemStorage();
    const { ctrl } = mountBoth(root, m, storage);
    await ctrl.whenReady;
    ctrl.toggle(true);

    const rootEl = root as unknown as FakeElement;
    expect(findByAttr(rootEl, 'part', 'author-pr-note-input')[0]?.tagName).toBe('TEXTAREA');
    expect(findByAttr(rootEl, 'part', 'author-note-input')[0]?.tagName).toBe('TEXTAREA');
    expect(findByAttr(rootEl, 'part', 'author-important-toggle')[0]?.tagName).toBe('INPUT');
  });
});

describe('applyAuthorModeEdits — live preview onto the manifest', () => {
  it('applies important/note onto the matching chunk and bumps provenance to authored', () => {
    const m = manifest([chunk({ id: 'a' })]);
    applyAuthorModeEdits(m, { chunks: { a: { important: true, note: 'aside' } } });
    const c = m.chunks[0]!;
    expect(c.important).toBe(true);
    expect(c.note).toBe('aside');
    expect(c.provenance).toBe('authored');
  });

  it('sets manifest.note from a non-empty prNote', () => {
    const m = manifest([chunk({ id: 'a' })]);
    applyAuthorModeEdits(m, { chunks: {}, prNote: 'whole-pr note' });
    expect(m.note).toBe('whole-pr note');
  });
});

describe('buildIntentFileFromEdits + reconcileIntentFiles (U11)', () => {
  it('Covers AE3. a local edit on an existing skill-authored anchor merges important+note without losing the decision', () => {
    const existing: IntentFile = {
      schemaVersion: 1,
      capturedAgainst: CAPTURED_AGAINST,
      entries: [
        {
          anchor: { path: 'src/render/Scene.tsx' },
          decision: { chosen: 'Use a fiber-based renderer' },
        },
      ],
    };

    const m = manifest([chunk({ id: 'scene', path: 'src/render/Scene.tsx' })]);
    const local = buildIntentFileFromEdits(
      m,
      { chunks: { scene: { important: true, note: 'This is the actual point of the PR.' } } },
      CAPTURED_AGAINST,
    );
    const merged = reconcileIntentFiles(existing, local);

    expect(merged.entries).toHaveLength(1);
    const entry = merged.entries[0]!;
    expect(entry.decision?.chosen).toBe('Use a fiber-based renderer');
    expect(entry.important).toBe(true);
    expect(entry.note).toBe('This is the actual point of the PR.');
  });

  it('Covers AE4. an export entry for one path + an existing entry for a different path both survive', () => {
    const existing: IntentFile = {
      schemaVersion: 1,
      capturedAgainst: CAPTURED_AGAINST,
      entries: [{ anchor: { path: 'src/b.ts' }, decision: { chosen: 'b-approach' } }],
    };
    const m = manifest([chunk({ id: 'a', path: 'src/a.ts' })]);
    const local = buildIntentFileFromEdits(m, { chunks: { a: { important: true } } }, CAPTURED_AGAINST);
    const merged = reconcileIntentFiles(existing, local);

    const paths = merged.entries.map((e) => e.anchor.path).sort();
    expect(paths).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('the reconciled/exported JSON passes validateIntentFile', () => {
    const m = manifest([chunk({ id: 'a', path: 'src/a.ts' })]);
    const local = buildIntentFileFromEdits(
      m,
      { chunks: { a: { important: true, note: 'aside' } }, prNote: 'whole PR note' },
      CAPTURED_AGAINST,
    );
    const merged = reconcileIntentFiles(undefined, local);
    const result = validateIntentFile(merged);
    expect(result.valid).toBe(true);
  });

  it('reconcile with no pre-existing file — export is just the local edits', () => {
    const m = manifest([chunk({ id: 'a', path: 'src/a.ts' })]);
    const local = buildIntentFileFromEdits(m, { chunks: { a: { important: true } } }, CAPTURED_AGAINST);
    const merged = reconcileIntentFiles(undefined, local);
    expect(merged.entries).toHaveLength(1);
    expect(merged.entries[0]!.anchor.path).toBe('src/a.ts');
  });

  it('an edit with neither important nor note produces no entry', () => {
    const m = manifest([chunk({ id: 'a', path: 'src/a.ts' })]);
    const local = buildIntentFileFromEdits(m, { chunks: { a: {} } }, CAPTURED_AGAINST);
    expect(local.entries).toHaveLength(0);
  });
});

/** Build a reader + a fresh sibling sub-container for the author-mode controller. */
function readerAndAuthorHost(root: FakeShadowRoot, m: ReturnType<typeof manifest>) {
  const readerHost = root.ownerDocument.createElement('div');
  const authorHost = root.ownerDocument.createElement('div');
  root.appendChild(readerHost);
  root.appendChild(authorHost);
  const reader = mountReader(readerHost as unknown as ShadowRoot, m);
  return { reader, authorHost };
}

describe('AuthorModeController.export (U11 — the download/clipboard callback)', () => {
  it('clipboard and download paths receive the SAME serialized JSON text', async () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', path: 'src/a.ts' })]);
    const storage = new MemStorage();
    const { reader, authorHost } = readerAndAuthorHost(root, m);
    const seen: Array<{ file: IntentFile; text: string }> = [];
    const ctrl = new AuthorModeController(authorHost as unknown as ShadowRoot, m, reader, storage, {
      resolveCapturedAgainst: () => CAPTURED_AGAINST,
      onExport: (file, text) => seen.push({ file, text }),
    });
    await ctrl.whenReady;
    ctrl.toggle(true);
    ctrl.setChunkImportant('a', true);
    ctrl.export();

    expect(seen).toHaveLength(1);
    const parsed = JSON.parse(seen[0]!.text) as IntentFile;
    expect(parsed).toEqual(seen[0]!.file);
    expect(validateIntentFile(parsed).valid).toBe(true);
  });

  it('does nothing when resolveCapturedAgainst is not supplied (no snapshot identity to export against)', async () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a' })]);
    const storage = new MemStorage();
    const { reader, authorHost } = readerAndAuthorHost(root, m);
    let called = false;
    const ctrl = new AuthorModeController(authorHost as unknown as ShadowRoot, m, reader, storage, {
      onExport: () => {
        called = true;
      },
    });
    await ctrl.whenReady;
    ctrl.export();
    expect(called).toBe(false);
  });
});
