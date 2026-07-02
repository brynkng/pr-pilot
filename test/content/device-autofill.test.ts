/**
 * Zero-typing connect tests (plan §Build.2 + §Tests):
 *  - given a fresh pending code + a device-page DOM (code input + Continue
 *    button), the script fills the input, dispatches input/change, and clicks
 *    Continue — and NEVER clicks an Authorize button;
 *  - with no pending code → no-op (no fill, no click);
 *  - with a missing input / missing button → no-op, no throw;
 *  - with a stale (>15 min) code → no-op;
 *  - the SPA/turbo/pjax de-dupe: only one fill across repeated attempts;
 *  - the SW `pending-code` set/clear/read helpers (incl. TTL + malformed guards).
 *
 * Uses a small, dependency-free device-page DOM stub (only the surface
 * device-autofill.ts touches) + the FakeStorageArea from the background helpers.
 * The real webextension-polyfill throws at import unless chrome.runtime.id is set,
 * so it is mocked with the shared lazy delegate.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('webextension-polyfill', () => import('../_polyfill-mock.js'));
import {
  findCodeInputs,
  findContinueButton,
  installDeviceAutofill,
  tryAutofillDeviceCode,
} from '../../src/content/device-autofill.js';
import {
  PENDING_USER_CODE_KEY,
  PENDING_USER_CODE_TTL_MS,
  clearPendingUserCode,
  readPendingUserCode,
  setPendingUserCode,
  type PendingCodeStorage,
  type PendingUserCode,
} from '../../src/background/github/pending-code.js';
import { FakeStorageArea, installChromeStorage, uninstallChrome } from '../background/github/helpers.js';

afterEach(() => uninstallChrome());

// ---------------------------------------------------------------------------
// A tiny device-page DOM stub — ONLY what device-autofill.ts touches:
// querySelector/querySelectorAll with the specific selectors it uses, getAttribute,
// input.value, dispatchEvent (input/change), button.click(), textContent, tagName.
// ---------------------------------------------------------------------------

interface FakeEventTarget {
  dispatchEvent(event: FakeEvent): boolean;
}

class FakeEvent {
  readonly type: string;
  readonly bubbles: boolean;
  constructor(type: string, init: { bubbles?: boolean } = {}) {
    this.type = type;
    this.bubbles = init.bubbles ?? false;
  }
}

class FakeNode implements FakeEventTarget {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: FakeNode[] = [];
  value = '';
  textContent = '';
  /** Events dispatched to this node, in order (for assertions). */
  readonly dispatched: string[] = [];
  clicks = 0;

  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) as string) : null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
  }
  dispatchEvent(event: FakeEvent): boolean {
    this.dispatched.push(event.type);
    return true;
  }
  click(): void {
    this.clicks += 1;
  }

  /** Depth-first descendants (excluding self). */
  *descendants(): Generator<FakeNode> {
    for (const c of this.children) {
      yield c;
      yield* c.descendants();
    }
  }

  /** Minimal CSS matcher for the selectors device-autofill.ts actually uses. */
  matches(selector: string): boolean {
    const tag = this.tagName.toLowerCase();
    if (selector === 'input') return tag === 'input';
    if (selector === 'button') return tag === 'button';
    if (selector === 'input[type="submit"]') {
      return tag === 'input' && this.getAttribute('type') === 'submit';
    }
    const nameMatch = /^input\[name="([^"]+)"\]$/.exec(selector);
    if (nameMatch) return tag === 'input' && this.getAttribute('name') === nameMatch[1];
    return false;
  }

  querySelector<T = FakeNode>(selector: string): T | null {
    for (const node of this.descendants()) {
      if (node.matches(selector)) return node as unknown as T;
    }
    return null;
  }

  querySelectorAll<T = FakeNode>(selector: string): T[] {
    // Support the comma group `button, input[type="submit"]`.
    const parts = selector.split(',').map((s) => s.trim());
    const out: FakeNode[] = [];
    for (const node of this.descendants()) {
      if (parts.some((p) => node.matches(p))) out.push(node);
    }
    return out as unknown as T[];
  }
}

/** A device-page document stub: querySelector(All) over a subtree + documentElement. */
class FakeDeviceDocument {
  readonly documentElement: FakeNode;
  readonly #root: FakeNode;
  constructor(root: FakeNode) {
    this.#root = root;
    this.documentElement = new FakeNode('html');
  }
  querySelector<T = FakeNode>(selector: string): T | null {
    return this.#root.querySelector<T>(selector);
  }
  querySelectorAll<T = FakeNode>(selector: string): T[] {
    return this.#root.querySelectorAll<T>(selector);
  }
}

/** A window stub with a synchronous event registry (mirrors _dom's FakeWindow). */
class FakeDeviceWindow {
  readonly #listeners = new Map<string, Set<() => void>>();
  addEventListener(type: string, handler: () => void): void {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type)?.add(handler);
  }
  removeEventListener(type: string, handler: () => void): void {
    this.#listeners.get(type)?.delete(handler);
  }
  dispatch(type: string): void {
    for (const h of this.#listeners.get(type) ?? []) h();
  }
  listenerCount(type: string): number {
    return this.#listeners.get(type)?.size ?? 0;
  }
}

// The content script constructs `new Event(...)`; provide a global for Node.
(globalThis as unknown as { Event: typeof FakeEvent }).Event = FakeEvent;

/** Build a device page: a form with `input[name="user_code"]` + a Continue submit. */
function devicePage(
  opts: { input?: boolean; button?: 'continue' | 'authorize' | 'none'; splitInputs?: number } = {},
): FakeNode {
  const form = new FakeNode('form');
  if (opts.splitInputs && opts.splitInputs > 0) {
    for (let i = 0; i < opts.splitInputs; i += 1) {
      form.append(new FakeNode('input', { type: 'text', name: `digit-${i}` }));
    }
  } else if (opts.input !== false) {
    form.append(new FakeNode('input', { name: 'user_code', type: 'text' }));
  }
  const kind = opts.button ?? 'continue';
  if (kind === 'continue') {
    const b = new FakeNode('button', { type: 'submit' });
    b.textContent = 'Continue';
    form.append(b);
  } else if (kind === 'authorize') {
    const b = new FakeNode('button', { type: 'submit' });
    b.textContent = 'Authorize application';
    form.append(b);
  }
  const rootNode = new FakeNode('div');
  rootNode.append(form);
  return rootNode;
}

/** Seed a fresh pending code into the storage area and return it wired for use. */
async function seedCode(area: FakeStorageArea, code = 'WDJB-MJHT'): Promise<PendingCodeStorage> {
  const storage = area as unknown as PendingCodeStorage;
  await setPendingUserCode(code, storage);
  return storage;
}

// ---------------------------------------------------------------------------
// pending-code helpers (SW side)
// ---------------------------------------------------------------------------

describe('pending-code helpers', () => {
  it('set → read round-trips a fresh code; clear removes it', async () => {
    const area = new FakeStorageArea();
    const storage = area as unknown as PendingCodeStorage;
    await setPendingUserCode('WDJB-MJHT', storage, () => 1000);

    const read = await readPendingUserCode(storage, () => 1000);
    expect(read).toEqual<PendingUserCode>({ code: 'WDJB-MJHT', createdAt: 1000 });

    await clearPendingUserCode(storage);
    expect(await readPendingUserCode(storage, () => 1000)).toBeUndefined();
  });

  it('treats a code older than the TTL as absent (does not delete it — SW clears)', async () => {
    const area = new FakeStorageArea();
    const storage = area as unknown as PendingCodeStorage;
    await setPendingUserCode('STALECODE', storage, () => 0);
    // Just past the TTL.
    const later = PENDING_USER_CODE_TTL_MS + 1;
    expect(await readPendingUserCode(storage, () => later)).toBeUndefined();
    // The raw record is still present (freshness is a read-time concern).
    const raw = await storage.get(PENDING_USER_CODE_KEY);
    expect(raw[PENDING_USER_CODE_KEY]).toBeTruthy();
  });

  it('returns undefined for missing / malformed records', async () => {
    const area = new FakeStorageArea();
    const storage = area as unknown as PendingCodeStorage;
    expect(await readPendingUserCode(storage)).toBeUndefined(); // nothing stored

    await storage.set({ [PENDING_USER_CODE_KEY]: { code: '', createdAt: Date.now() } });
    expect(await readPendingUserCode(storage)).toBeUndefined(); // empty code

    await storage.set({ [PENDING_USER_CODE_KEY]: { code: 'X', createdAt: 'nope' } });
    expect(await readPendingUserCode(storage)).toBeUndefined(); // bad createdAt

    await storage.set({ [PENDING_USER_CODE_KEY]: 'not-an-object' });
    expect(await readPendingUserCode(storage)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// selectors
// ---------------------------------------------------------------------------

describe('findCodeInputs / findContinueButton', () => {
  it('finds the single user_code input and the Continue submit', () => {
    const root = devicePage();
    const inputs = findCodeInputs(root as unknown as ParentNode);
    expect(inputs).toHaveLength(1);
    expect((inputs[0] as unknown as FakeNode).getAttribute('name')).toBe('user_code');

    const button = findContinueButton(root as unknown as ParentNode);
    expect(button).toBeTruthy();
    expect((button as unknown as FakeNode).textContent).toBe('Continue');
  });

  it('NEVER returns an Authorize button from findContinueButton', () => {
    const root = devicePage({ button: 'authorize' });
    // The only button present is "Authorize application" (a submit) — must be refused.
    expect(findContinueButton(root as unknown as ParentNode)).toBeUndefined();
  });

  it('finds the split multi-field variant', () => {
    const root = devicePage({ splitInputs: 8 });
    const inputs = findCodeInputs(root as unknown as ParentNode);
    expect(inputs).toHaveLength(8);
  });
});

// ---------------------------------------------------------------------------
// tryAutofillDeviceCode
// ---------------------------------------------------------------------------

describe('tryAutofillDeviceCode', () => {
  it('fills the code, dispatches input+change, and clicks Continue (not Authorize)', async () => {
    const area = new FakeStorageArea();
    const storage = await seedCode(area);
    const root = devicePage();
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, storage);

    expect(result).toEqual({ action: 'filled', clickedContinue: true });
    const input = root.querySelector('input[name="user_code"]') as FakeNode;
    expect(input.value).toBe('WDJB-MJHT');
    expect(input.dispatched).toEqual(['input', 'change']);
    const button = root.querySelector('button') as FakeNode;
    expect(button.clicks).toBe(1);
  });

  it('never clicks an Authorize button — fills but reports clickedContinue:false', async () => {
    const area = new FakeStorageArea();
    const storage = await seedCode(area);
    const root = devicePage({ button: 'authorize' });
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, storage);

    expect(result).toEqual({ action: 'filled', clickedContinue: false });
    // The code was still filled (so the user only clicks Authorize)…
    expect((root.querySelector('input[name="user_code"]') as FakeNode).value).toBe('WDJB-MJHT');
    // …but the Authorize button was NOT clicked.
    const authorize = root.querySelector('button') as FakeNode;
    expect(authorize.clicks).toBe(0);
  });

  it('is a no-op when there is no pending code (no fill, no click)', async () => {
    const area = new FakeStorageArea(); // nothing seeded
    const storage = area as unknown as PendingCodeStorage;
    const root = devicePage();
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, storage);

    expect(result).toEqual({ action: 'skipped', reason: 'no-code' });
    expect((root.querySelector('input[name="user_code"]') as FakeNode).value).toBe('');
    expect((root.querySelector('button') as FakeNode).clicks).toBe(0);
  });

  it('is a no-op (no throw) when the code input is missing', async () => {
    const area = new FakeStorageArea();
    const storage = await seedCode(area);
    const root = devicePage({ input: false, button: 'continue' });
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, storage);
    expect(result).toEqual({ action: 'skipped', reason: 'no-input' });
    // The Continue button must NOT be clicked when we could not fill a code.
    expect((root.querySelector('button') as FakeNode).clicks).toBe(0);
  });

  it('fills but does not throw when the Continue button is missing', async () => {
    const area = new FakeStorageArea();
    const storage = await seedCode(area);
    const root = devicePage({ button: 'none' });
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, storage);
    expect(result).toEqual({ action: 'filled', clickedContinue: false });
    expect((root.querySelector('input[name="user_code"]') as FakeNode).value).toBe('WDJB-MJHT');
  });

  it('is a no-op for a stale (>15 min) pending code', async () => {
    const area = new FakeStorageArea();
    const storage = area as unknown as PendingCodeStorage;
    await setPendingUserCode('OLDCODE0', storage, () => 0);
    const root = devicePage();
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(
      doc as unknown as Document,
      storage,
      () => PENDING_USER_CODE_TTL_MS + 1,
    );
    expect(result).toEqual({ action: 'skipped', reason: 'no-code' });
    expect((root.querySelector('input[name="user_code"]') as FakeNode).value).toBe('');
  });

  it('fills the split multi-field variant one character per box (dashes stripped)', async () => {
    const area = new FakeStorageArea();
    const storage = await seedCode(area, 'WDJB-MJHT'); // 8 chars sans dash
    const root = devicePage({ splitInputs: 8 });
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, storage);
    expect(result.action).toBe('filled');
    const inputs = root.querySelectorAll('input') as FakeNode[];
    expect(inputs.map((i) => i.value).join('')).toBe('WDJBMJHT');
  });

  it('de-dupes: a second attempt on the same document does nothing', async () => {
    const area = new FakeStorageArea();
    const storage = await seedCode(area);
    const root = devicePage();
    const doc = new FakeDeviceDocument(root);

    await tryAutofillDeviceCode(doc as unknown as Document, storage);
    const button = root.querySelector('button') as FakeNode;
    expect(button.clicks).toBe(1);

    // Second attempt (e.g. a turbo:load re-fire) is short-circuited by the flag.
    const second = await tryAutofillDeviceCode(doc as unknown as Document, storage);
    expect(second).toEqual({ action: 'skipped', reason: 'already-done' });
    expect(button.clicks).toBe(1); // not clicked again
  });
});

// ---------------------------------------------------------------------------
// installDeviceAutofill lifecycle
// ---------------------------------------------------------------------------

describe('installDeviceAutofill', () => {
  it('attempts once initially and de-dupes across turbo:load re-fires; disposer unbinds', async () => {
    const area = new FakeStorageArea();
    const storage = await seedCode(area);
    const root = devicePage();
    const doc = new FakeDeviceDocument(root);
    const win = new FakeDeviceWindow();

    const dispose = installDeviceAutofill(
      { window: win as unknown as Window, document: doc as unknown as Document },
      storage,
    );

    // Initial attempt fills + clicks once (the attempt is async; let it settle).
    await vi.waitFor(() => expect((root.querySelector('button') as FakeNode).clicks).toBe(1));

    // A turbo:load re-fire must NOT fill/click again (de-dupe flag).
    win.dispatch('turbo:load');
    await Promise.resolve();
    await Promise.resolve();
    expect((root.querySelector('button') as FakeNode).clicks).toBe(1);

    // Disposer removes every listener.
    dispose();
    expect(win.listenerCount('turbo:load')).toBe(0);
    expect(win.listenerCount('turbo:render')).toBe(0);
    expect(win.listenerCount('pjax:end')).toBe(0);
    expect(win.listenerCount('popstate')).toBe(0);
  });

  it('reads the pending code from the mocked chrome.storage.local when no storage is injected', async () => {
    // Exercises the default-storage path (browser.storage.local → mocked chrome).
    const area = new FakeStorageArea();
    installChromeStorage(area);
    await setPendingUserCode('WDJB-MJHT', area as unknown as PendingCodeStorage);

    const root = devicePage();
    const doc = new FakeDeviceDocument(root);
    const win = new FakeDeviceWindow();

    const dispose = installDeviceAutofill({
      window: win as unknown as Window,
      document: doc as unknown as Document,
    });
    await vi.waitFor(() =>
      expect((root.querySelector('input[name="user_code"]') as FakeNode).value).toBe('WDJB-MJHT'),
    );
    dispose();
  });
});
