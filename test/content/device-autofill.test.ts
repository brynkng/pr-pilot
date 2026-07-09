/**
 * Zero-typing connect tests:
 *  - the pending code is fetched from the SERVICE WORKER (mocked message), NOT
 *    from storage (Bug 1: storage.local is trusted-only once a token is stored);
 *  - given a fresh pending code + today's code page (8 split `user-code-0..7`
 *    boxes), the script fills one de-hyphenated char per box, dispatches
 *    input/change on each, and clicks Continue — and NEVER clicks Authorize;
 *  - the older single `user_code` field still fills as a fallback;
 *  - the "Verify Session" interstitial (a lone "Continue as <user>" submit, no
 *    code inputs) is auto-advanced when a pending code exists — and NOT advanced
 *    with no pending code, nor when a multi-account picker is shown;
 *  - no pending code / missing input / missing button → no-op, no throw;
 *  - the MutationObserver path: code boxes added AFTER the initial attempt still
 *    get filled;
 *  - de-dupe: only one fill across repeated attempts;
 *  - the SW `pending-code` set/clear/read helpers (incl. TTL + malformed guards).
 *
 * Uses a small, dependency-free device-page DOM stub (only the surface
 * device-autofill.ts touches) + a fake MutationObserver. The pending code is
 * supplied via a fake {@link DeviceCodeMessenger}. The real webextension-polyfill
 * throws at import unless chrome.runtime.id is set, so it is mocked with the
 * shared lazy delegate (still needed by the SW-side helpers imported here).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('webextension-polyfill', () => import('../_polyfill-mock.js'));
import {
  findCodeInputs,
  findContinueButton,
  findInterstitialContinue,
  findSplitCodeInputs,
  installDeviceAutofill,
  isAuthorizePage,
  isFailurePage,
  tryAutofillDeviceCode,
  type DeviceCodeMessenger,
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
import { GET_PENDING_DEVICE_CODE } from '../../src/background/messages.js';
import { FakeStorageArea, uninstallChrome } from '../background/github/helpers.js';

afterEach(() => uninstallChrome());

// ---------------------------------------------------------------------------
// A tiny device-page DOM stub — ONLY what device-autofill.ts touches:
// querySelector/querySelectorAll with the specific selectors it uses (incl.
// `input[id^="user-code-"]` / `input[name^="user-code-"]` and the button group),
// getAttribute, input.value, dispatchEvent (input/change), button.click(),
// textContent, tagName. A parent link lets a fake MutationObserver walk added
// subtrees back up to the observed document.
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
  parent: FakeNode | undefined;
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
    for (const n of nodes) n.parent = this;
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
    const idPrefix = /^input\[id\^="([^"]+)"\]$/.exec(selector);
    if (idPrefix) return tag === 'input' && (this.getAttribute('id') ?? '').startsWith(idPrefix[1] as string);
    const namePrefix = /^input\[name\^="([^"]+)"\]$/.exec(selector);
    if (namePrefix)
      return tag === 'input' && (this.getAttribute('name') ?? '').startsWith(namePrefix[1] as string);
    const nameEq = /^input\[name="([^"]+)"\]$/.exec(selector);
    if (nameEq) return tag === 'input' && this.getAttribute('name') === nameEq[1];
    return false;
  }

  querySelector<T = FakeNode>(selector: string): T | null {
    for (const node of this.descendants()) {
      if (node.matches(selector)) return node as unknown as T;
    }
    return null;
  }

  querySelectorAll<T = FakeNode>(selector: string): T[] {
    // Support comma groups like `input[id^="user-code-"], input[name^="user-code-"]`.
    const parts = selector.split(',').map((s) => s.trim());
    const out: FakeNode[] = [];
    for (const node of this.descendants()) {
      if (parts.some((p) => node.matches(p)) && !out.includes(node)) out.push(node);
    }
    return out as unknown as T[];
  }
}

/** A device-page document stub: querySelector(All) over a subtree + documentElement. */
class FakeDeviceDocument {
  readonly documentElement: FakeNode;
  readonly root: FakeNode;
  constructor(root: FakeNode) {
    this.root = root;
    this.documentElement = new FakeNode('html');
    this.documentElement.append(root);
  }
  querySelector<T = FakeNode>(selector: string): T | null {
    return this.root.querySelector<T>(selector);
  }
  querySelectorAll<T = FakeNode>(selector: string): T[] {
    return this.root.querySelectorAll<T>(selector);
  }
}

/**
 * A fake MutationObserver: `observe` registers the callback; adding nodes via the
 * document's `mutate(...)` helper fires all live observers with a trivial record.
 * A shared registry (per-window) lets a test trigger mutations without holding the
 * observer instances.
 */
class FakeMutationObserver {
  static readonly live = new Set<FakeMutationObserver>();
  disconnected = false;
  constructor(readonly callback: () => void) {}
  observe(): void {
    FakeMutationObserver.live.add(this);
  }
  disconnect(): void {
    this.disconnected = true;
    FakeMutationObserver.live.delete(this);
  }
  static fire(): void {
    for (const o of [...FakeMutationObserver.live]) o.callback();
  }
}

/** A window stub: synchronous event registry + timer + MutationObserver hooks. */
class FakeDeviceWindow {
  readonly #listeners = new Map<string, Set<() => void>>();
  readonly MutationObserver = FakeMutationObserver as unknown as typeof MutationObserver;
  #timers = new Map<number, () => void>();
  #nextTimer = 1;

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
  setTimeout(fn: () => void): number {
    const id = this.#nextTimer++;
    this.#timers.set(id, fn);
    return id;
  }
  clearTimeout(id: number): void {
    this.#timers.delete(id);
  }
  /** Fire a pending timer by id (drives the observer-timeout path deterministically). */
  runTimer(id: number): void {
    const fn = this.#timers.get(id);
    this.#timers.delete(id);
    fn?.();
  }
  pendingTimerCount(): number {
    return this.#timers.size;
  }
}

// The content script constructs `new Event(...)` and consults MutationObserver;
// provide globals for Node.
(globalThis as unknown as { Event: typeof FakeEvent }).Event = FakeEvent;
(globalThis as unknown as { MutationObserver: unknown }).MutationObserver = FakeMutationObserver;

/** A fake SW messenger that replies with the given pending code (or null). */
function messengerFor(code: string | null): DeviceCodeMessenger & { calls: number } {
  const state = { calls: 0 };
  const messenger = {
    get calls() {
      return state.calls;
    },
    async sendMessage(message: { type: typeof GET_PENDING_DEVICE_CODE; target: 'sw' }) {
      state.calls += 1;
      expect(message.type).toBe(GET_PENDING_DEVICE_CODE);
      expect(message.target).toBe('sw');
      return { code };
    },
  };
  return messenger as unknown as DeviceCodeMessenger & { calls: number };
}

/** Build the code page: N split `user-code-i` inputs + a Continue/Authorize submit. */
function codePage(
  opts: { splitInputs?: number; single?: boolean; button?: 'continue' | 'authorize' | 'none' } = {},
): FakeNode {
  const form = new FakeNode('form');
  const n = opts.splitInputs ?? (opts.single ? 0 : 8);
  if (opts.single) {
    form.append(new FakeNode('input', { name: 'user_code', type: 'text' }));
  } else {
    for (let i = 0; i < n; i += 1) {
      form.append(
        new FakeNode('input', {
          id: `user-code-${i}`,
          name: `user-code-${i}`,
          type: 'text',
          maxlength: '1',
          'aria-label': `User code ${i + 1}`,
        }),
      );
    }
  }
  const kind = opts.button ?? 'continue';
  if (kind === 'continue') {
    const b = new FakeNode('input', { type: 'submit', value: 'Continue' });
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

/**
 * Build GitHub's REAL Device Activation layout (observed live): NINE inputs
 * `user-code-0…8` where `user-code-4` is a hidden `readonly`+`d-none` dash
 * SEPARATOR that is OFF the focus chain (box 3's `data-next` jumps to box 5).
 * The eight real code boxes carry `data-next`/`data-previous`. This is the
 * layout the old code mis-filled (mapping 8 chars onto 9 boxes).
 */
function githubDeviceCodePage(opts: { button?: 'continue' | 'authorize' | 'none' } = {}): FakeNode {
  const form = new FakeNode('form');
  const next: Record<number, string | null> = {
    0: 'user-code-1', 1: 'user-code-2', 2: 'user-code-3', 3: 'user-code-5',
    5: 'user-code-6', 6: 'user-code-7', 7: 'user-code-8', 8: null,
  };
  const prev: Record<number, string | null> = {
    0: null, 1: 'user-code-0', 2: 'user-code-1', 3: 'user-code-2',
    5: 'user-code-3', 6: 'user-code-5', 7: 'user-code-6', 8: 'user-code-7',
  };
  for (let i = 0; i <= 8; i += 1) {
    if (i === 4) {
      // The hidden dash separator: readonly, d-none, no maxlength, no chain.
      form.append(new FakeNode('input', { id: 'user-code-4', name: 'user-code-4', type: 'text', class: 'd-none', readonly: 'readonly' }));
      continue;
    }
    const attrs: Record<string, string> = {
      id: `user-code-${i}`, name: `user-code-${i}`, type: 'text', maxlength: '1',
      class: 'form-control js-user-code-field h1',
    };
    if (next[i]) attrs['data-next'] = next[i] as string;
    if (prev[i]) attrs['data-previous'] = prev[i] as string;
    form.append(new FakeNode('input', attrs));
  }
  const kind = opts.button ?? 'continue';
  if (kind === 'continue') form.append(new FakeNode('input', { type: 'submit', value: 'Continue' }));
  else if (kind === 'authorize') {
    const b = new FakeNode('button', { type: 'submit' });
    b.textContent = 'Authorize application';
    form.append(b);
  }
  const rootNode = new FakeNode('div');
  rootNode.append(form);
  return rootNode;
}

/**
 * Build GitHub's authorize/confirmation page (`/login/device/confirmation`):
 * a HIDDEN `input[name="user_code"]` plus TWO `button[name="authorize"]` submits —
 * value 1 = "Authorize" (grant), value 0 = "Cancel" (deny). This is the page the
 * autofill was wrongly filling + clicking Cancel on.
 */
function confirmationPage(): FakeNode {
  const form = new FakeNode('form');
  form.append(new FakeNode('input', { name: 'user_code', type: 'hidden', value: 'WDJB-MJHT' }));
  const authorize = new FakeNode('button', { name: 'authorize', value: '1', type: 'submit' });
  authorize.textContent = 'Authorize';
  const cancel = new FakeNode('button', { name: 'authorize', value: '0', type: 'submit' });
  cancel.textContent = 'Cancel';
  form.append(authorize, cancel);
  const rootNode = new FakeNode('div');
  rootNode.append(form);
  return rootNode;
}

/** Build the "Verify Session" interstitial: N "Continue as <user>" submits, no inputs. */
function interstitialPage(opts: { accounts?: number } = {}): FakeNode {
  const form = new FakeNode('form');
  const accounts = opts.accounts ?? 1;
  for (let i = 0; i < accounts; i += 1) {
    form.append(
      new FakeNode('input', {
        type: 'submit',
        value: 'Continue',
        'aria-label': `Continue as user${i}`,
      }),
    );
  }
  const rootNode = new FakeNode('div');
  rootNode.append(form);
  return rootNode;
}

// ---------------------------------------------------------------------------
// pending-code helpers (SW side) — unchanged behaviour, still validated here.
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
    const later = PENDING_USER_CODE_TTL_MS + 1;
    expect(await readPendingUserCode(storage, () => later)).toBeUndefined();
    const raw = await storage.get(PENDING_USER_CODE_KEY);
    expect(raw[PENDING_USER_CODE_KEY]).toBeTruthy();
  });

  it('returns undefined for missing / malformed records', async () => {
    const area = new FakeStorageArea();
    const storage = area as unknown as PendingCodeStorage;
    expect(await readPendingUserCode(storage)).toBeUndefined();

    await storage.set({ [PENDING_USER_CODE_KEY]: { code: '', createdAt: Date.now() } });
    expect(await readPendingUserCode(storage)).toBeUndefined();

    await storage.set({ [PENDING_USER_CODE_KEY]: { code: 'X', createdAt: 'nope' } });
    expect(await readPendingUserCode(storage)).toBeUndefined();

    await storage.set({ [PENDING_USER_CODE_KEY]: 'not-an-object' });
    expect(await readPendingUserCode(storage)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// selectors
// ---------------------------------------------------------------------------

describe('findCodeInputs / findSplitCodeInputs / findContinueButton', () => {
  it('finds and index-sorts the 8 split user-code boxes', () => {
    const root = codePage({ splitInputs: 8 });
    const split = findSplitCodeInputs(root as unknown as ParentNode);
    expect(split).toHaveLength(8);
    expect(split.map((i) => (i as unknown as FakeNode).getAttribute('id'))).toEqual([
      'user-code-0',
      'user-code-1',
      'user-code-2',
      'user-code-3',
      'user-code-4',
      'user-code-5',
      'user-code-6',
      'user-code-7',
    ]);
    // findCodeInputs prefers the split boxes.
    expect(findCodeInputs(root as unknown as ParentNode)).toHaveLength(8);
  });

  it('sorts split boxes by trailing index even when the DOM order is shuffled', () => {
    const form = new FakeNode('form');
    for (const i of [2, 0, 1]) {
      form.append(new FakeNode('input', { id: `user-code-${i}`, type: 'text' }));
    }
    const root = new FakeNode('div');
    root.append(form);
    const sorted = findSplitCodeInputs(root as unknown as ParentNode).map((n) =>
      (n as unknown as FakeNode).getAttribute('id'),
    );
    expect(sorted).toEqual(['user-code-0', 'user-code-1', 'user-code-2']);
  });

  it("excludes GitHub's hidden dash separator and orders by the data-next chain", () => {
    // The real layout: 9 inputs, user-code-4 is a readonly/d-none separator off
    // the focus chain (3 → 5). We must return exactly the 8 real code boxes in
    // chain order, never the separator (mapping 8 chars onto 9 boxes was the bug).
    const root = githubDeviceCodePage();
    const split = findSplitCodeInputs(root as unknown as ParentNode);
    expect(split.map((i) => (i as unknown as FakeNode).getAttribute('id'))).toEqual([
      'user-code-0',
      'user-code-1',
      'user-code-2',
      'user-code-3',
      'user-code-5',
      'user-code-6',
      'user-code-7',
      'user-code-8',
    ]);
    expect(findCodeInputs(root as unknown as ParentNode)).toHaveLength(8);
  });

  it('falls back to the single user_code field when no split boxes exist', () => {
    const root = codePage({ single: true });
    const inputs = findCodeInputs(root as unknown as ParentNode);
    expect(inputs).toHaveLength(1);
    expect((inputs[0] as unknown as FakeNode).getAttribute('name')).toBe('user_code');
  });

  it('finds the Continue submit and NEVER returns an Authorize button', () => {
    const cont = findContinueButton(codePage() as unknown as ParentNode);
    expect(cont).toBeTruthy();
    expect((cont as unknown as FakeNode).getAttribute('value')).toBe('Continue');

    const authorizeOnly = findContinueButton(
      codePage({ splitInputs: 0, button: 'authorize' }) as unknown as ParentNode,
    );
    expect(authorizeOnly).toBeUndefined();
  });

  it('findInterstitialContinue returns the lone "Continue as X" but not a multi-account picker', () => {
    expect(findInterstitialContinue(interstitialPage() as unknown as ParentNode)).toBeTruthy();
    // Two accounts → a real choice; do nothing.
    expect(
      findInterstitialContinue(interstitialPage({ accounts: 2 }) as unknown as ParentNode),
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// tryAutofillDeviceCode — code page
// ---------------------------------------------------------------------------

describe('tryAutofillDeviceCode — code page', () => {
  it('fills the 8 split boxes one char each (dashes stripped), dispatches input+change, clicks Continue', async () => {
    const root = codePage({ splitInputs: 8 });
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, messengerFor('WDJB-MJHT'));

    expect(result).toEqual({ action: 'filled', clickedContinue: true, inputs: 8 });
    const inputs = root.querySelectorAll('input[id^="user-code-"]') as FakeNode[];
    expect(inputs.map((i) => i.value).join('')).toBe('WDJBMJHT');
    // Every box got a bubbling input + change.
    for (const i of inputs) expect(i.dispatched).toEqual(['input', 'change']);
    const submit = doc.querySelector('input[type="submit"]') as FakeNode;
    expect(submit.clicks).toBe(1);
  });

  it('fills the single user_code field as a fallback (older layout)', async () => {
    const root = codePage({ single: true });
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, messengerFor('WDJB-MJHT'));

    expect(result.action).toBe('filled');
    expect((root.querySelector('input[name="user_code"]') as FakeNode).value).toBe('WDJB-MJHT');
  });

  it('never clicks an Authorize button — fills but reports clickedContinue:false', async () => {
    const root = codePage({ splitInputs: 8, button: 'authorize' });
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, messengerFor('WDJB-MJHT'));

    expect(result).toEqual({ action: 'filled', clickedContinue: false, inputs: 8 });
    const inputs = root.querySelectorAll('input[id^="user-code-"]') as FakeNode[];
    expect(inputs.map((i) => i.value).join('')).toBe('WDJBMJHT');
    const authorize = doc.querySelector('button') as FakeNode;
    expect(authorize.clicks).toBe(0);
  });

  it('is a no-op when the SW reports no pending code (no fill, no click)', async () => {
    const root = codePage({ splitInputs: 8 });
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, messengerFor(null));

    expect(result).toEqual({ action: 'skipped', reason: 'no-code' });
    const inputs = root.querySelectorAll('input[id^="user-code-"]') as FakeNode[];
    expect(inputs.every((i) => i.value === '')).toBe(true);
    expect((doc.querySelector('input[type="submit"]') as FakeNode).clicks).toBe(0);
  });

  it('is a no-op (no throw) with a pending code but no inputs and no interstitial Continue', async () => {
    const root = new FakeNode('div'); // empty page
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, messengerFor('WDJB-MJHT'));
    expect(result).toEqual({ action: 'skipped', reason: 'no-input' });
  });

  it('fills but does not throw when the Continue button is missing', async () => {
    const root = codePage({ splitInputs: 8, button: 'none' });
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, messengerFor('WDJB-MJHT'));
    expect(result).toEqual({ action: 'filled', clickedContinue: false, inputs: 8 });
  });

  it('de-dupes a real fill: a second attempt on the same document does nothing', async () => {
    const root = codePage({ splitInputs: 8 });
    const doc = new FakeDeviceDocument(root);
    const messenger = messengerFor('WDJB-MJHT');

    await tryAutofillDeviceCode(doc as unknown as Document, messenger);
    const submit = doc.querySelector('input[type="submit"]') as FakeNode;
    expect(submit.clicks).toBe(1);

    const second = await tryAutofillDeviceCode(doc as unknown as Document, messenger);
    expect(second).toEqual({ action: 'skipped', reason: 'already-done' });
    expect(submit.clicks).toBe(1);
  });

  it("fills GitHub's REAL 9-input layout correctly (skips the dash separator) and clicks Continue", async () => {
    // Regression for the reported bug: 8-char code, 9 boxes, user-code-4 hidden
    // separator. Old code shifted every char past the separator and left a 9≠8
    // completeness mismatch (never clicking Continue). Now: 8 real boxes filled
    // 1:1, the separator stays empty, and Continue is clicked.
    const root = githubDeviceCodePage();
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, messengerFor('WDJB-MJHT'));

    expect(result).toEqual({ action: 'filled', clickedContinue: true, inputs: 8 });
    // The eight real code boxes hold the de-hyphenated code, in order.
    const byId = (id: string) =>
      (root.querySelectorAll('input[id^="user-code-"]') as FakeNode[]).find((i) => i.getAttribute('id') === id);
    expect(['user-code-0', 'user-code-1', 'user-code-2', 'user-code-3', 'user-code-5', 'user-code-6', 'user-code-7', 'user-code-8']
      .map((id) => byId(id)?.value).join('')).toBe('WDJBMJHT');
    // The hidden separator box must NOT have been written.
    expect(byId('user-code-4')?.value).toBe('');
    expect((doc.querySelector('input[type="submit"]') as FakeNode).clicks).toBe(1);
  });

  it('does NOT set the done-flag on a no-input skip (a later attempt still fills)', async () => {
    // First attempt: pending code but boxes not present yet → skip WITHOUT flagging.
    const root = new FakeNode('div');
    const doc = new FakeDeviceDocument(root);
    const messenger = messengerFor('WDJB-MJHT');

    const first = await tryAutofillDeviceCode(doc as unknown as Document, messenger);
    expect(first).toEqual({ action: 'skipped', reason: 'no-input' });

    // Boxes render; a subsequent attempt on the SAME document must fill (flag not set).
    root.append(...codePage({ splitInputs: 8 }).children);
    const second = await tryAutofillDeviceCode(doc as unknown as Document, messenger);
    expect(second.action).toBe('filled');
    expect((root.querySelectorAll('input[id^="user-code-"]') as FakeNode[]).map((i) => i.value).join('')).toBe(
      'WDJBMJHT',
    );
  });
});

// ---------------------------------------------------------------------------
// tryAutofillDeviceCode — "Verify Session" interstitial
// ---------------------------------------------------------------------------

describe('tryAutofillDeviceCode — interstitial', () => {
  it('auto-advances the lone "Continue as X" when a pending code exists', async () => {
    const root = interstitialPage();
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, messengerFor('WDJB-MJHT'));

    expect(result).toEqual({ action: 'advanced-interstitial' });
    expect((doc.querySelector('input[type="submit"]') as FakeNode).clicks).toBe(1);
  });

  it('does NOTHING on the interstitial when there is no pending code', async () => {
    const root = interstitialPage();
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, messengerFor(null));

    expect(result).toEqual({ action: 'skipped', reason: 'no-code' });
    expect((doc.querySelector('input[type="submit"]') as FakeNode).clicks).toBe(0);
  });

  it('does NOTHING when a multi-account picker is shown (lets the user choose)', async () => {
    const root = interstitialPage({ accounts: 2 });
    const doc = new FakeDeviceDocument(root);

    const result = await tryAutofillDeviceCode(doc as unknown as Document, messengerFor('WDJB-MJHT'));

    expect(result).toEqual({ action: 'skipped', reason: 'no-input' });
    const submits = doc.querySelectorAll('input[type="submit"]') as FakeNode[];
    expect(submits.every((s) => s.clicks === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// tryAutofillDeviceCode — GitHub device FAILURE page
// ---------------------------------------------------------------------------

describe('authorize/confirmation page — never fill, never click (regression: auto-deny)', () => {
  it('findContinueButton never returns the Cancel (deny) button on the confirmation page', () => {
    // Both Authorize and Cancel are <button name="authorize"> submits. Excluding
    // only "Authorize" text used to pick "Cancel" → auto-deny. Now: neither.
    const root = confirmationPage();
    expect(findContinueButton(root as unknown as ParentNode)).toBeUndefined();
  });

  it('findContinueButton picks Continue, not Cancel, when both are present', () => {
    const form = new FakeNode('form');
    const cancel = new FakeNode('button', { type: 'submit' });
    cancel.textContent = 'Cancel';
    const cont = new FakeNode('input', { type: 'submit', value: 'Continue' });
    form.append(cancel, cont); // Cancel first in DOM — must still be skipped
    const root = new FakeNode('div');
    root.append(form);
    const btn = findContinueButton(root as unknown as ParentNode) as unknown as FakeNode;
    expect(btn.getAttribute('value')).toBe('Continue');
  });

  it('findCodeInputs ignores the hidden user_code field on the confirmation page', () => {
    expect(findCodeInputs(confirmationPage() as unknown as ParentNode)).toEqual([]);
  });

  it('isAuthorizePage matches by URL and by the authorize button', () => {
    expect(isAuthorizePage({ location: { pathname: '/login/device/confirmation' } } as unknown as Document)).toBe(true);
    // URL differs but the grant control is present → still guarded.
    expect(
      isAuthorizePage({
        location: { pathname: '/login/device' },
        querySelector: (s: string) => (/authorize/.test(s) ? {} : null),
      } as unknown as Document),
    ).toBe(true);
    expect(isAuthorizePage({ location: { pathname: '/login/device' }, querySelector: () => null } as unknown as Document)).toBe(false);
  });

  it('tryAutofillDeviceCode STOPS on the authorize page: reached-authorize, zero clicks', async () => {
    const root = confirmationPage();
    const doc = new FakeDeviceDocument(root);
    (doc as unknown as { location: { pathname: string } }).location = {
      pathname: '/login/device/confirmation',
    };
    const result = await tryAutofillDeviceCode(doc as unknown as Document, messengerFor('WDJB-MJHT'));
    expect(result).toEqual({ action: 'reached-authorize' });
    // Neither Authorize nor Cancel was clicked.
    const clicks = (root.querySelectorAll('button') as FakeNode[]).map((b) => b.clicks);
    expect(clicks.every((c) => c === 0)).toBe(true);
  });
});

describe('device failure page', () => {
  it('isFailurePage matches only the /login/device/failure path', () => {
    expect(
      isFailurePage({ location: { pathname: '/login/device/failure' } } as unknown as Document),
    ).toBe(true);
    expect(isFailurePage({ location: { pathname: '/login/device' } } as unknown as Document)).toBe(
      false,
    );
    expect(isFailurePage({} as unknown as Document)).toBe(false);
  });

  it('stops on the failure page: returns failure-page, never fills or clicks', async () => {
    const root = codePage({ splitInputs: 8 }); // even if boxes exist, we must bail first
    const doc = new FakeDeviceDocument(root);
    (doc as unknown as { location: { pathname: string; search: string } }).location = {
      pathname: '/login/device/failure',
      search: '?reason=not_found',
    };

    const result = await tryAutofillDeviceCode(doc as unknown as Document, messengerFor('WDJB-MJHT'));

    expect(result).toEqual({ action: 'failure-page' });
    const inputs = root.querySelectorAll('input[id^="user-code-"]') as FakeNode[];
    expect(inputs.every((i) => i.value === '')).toBe(true);
    expect((doc.querySelector('input[type="submit"]') as FakeNode).clicks).toBe(0);
  });

  it('injects a single de-duped notice bar on the failure page', async () => {
    const appended: Array<{ id?: string; textContent?: unknown }> = [];
    const byId: Record<string, unknown> = {};
    const fakeDoc = {
      documentElement: new FakeNode('html'),
      location: { pathname: '/login/device/failure', search: '?reason=not_found' },
      body: {
        appendChild: (el: { id?: string; textContent?: unknown }) => {
          appended.push(el);
          if (el.id) byId[el.id] = el;
        },
      },
      getElementById: (id: string) => byId[id] ?? null,
      createElement: () => new FakeNode('div'),
      querySelector: () => null,
      querySelectorAll: () => [],
    };

    await tryAutofillDeviceCode(fakeDoc as unknown as Document, messengerFor('WDJB-MJHT'));
    await tryAutofillDeviceCode(fakeDoc as unknown as Document, messengerFor('WDJB-MJHT'));

    expect(appended).toHaveLength(1);
    expect(appended[0]?.id).toBe('prnr-device-failure-notice');
    expect(String(appended[0]?.textContent)).toContain('GitHub');
  });

  it('does NOT arm an observer on the failure page', async () => {
    const root = new FakeNode('div');
    const doc = new FakeDeviceDocument(root);
    (doc as unknown as { location: { pathname: string; search: string } }).location = {
      pathname: '/login/device/failure',
      search: '?reason=not_found',
    };
    const win = new FakeDeviceWindow();

    const dispose = installDeviceAutofill(
      { window: win as unknown as Window, document: doc as unknown as Document },
      messengerFor('WDJB-MJHT'),
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(FakeMutationObserver.live.size).toBe(0);
    expect(win.pendingTimerCount()).toBe(0);
    dispose();
  });
});

// ---------------------------------------------------------------------------
// installDeviceAutofill lifecycle (+ MutationObserver path)
// ---------------------------------------------------------------------------

describe('installDeviceAutofill', () => {
  it('attempts once initially and de-dupes across turbo:load re-fires; disposer unbinds', async () => {
    const root = codePage({ splitInputs: 8 });
    const doc = new FakeDeviceDocument(root);
    const win = new FakeDeviceWindow();

    const dispose = installDeviceAutofill(
      { window: win as unknown as Window, document: doc as unknown as Document },
      messengerFor('WDJB-MJHT'),
    );

    const submit = doc.querySelector('input[type="submit"]') as FakeNode;
    await vi.waitFor(() => expect(submit.clicks).toBe(1));

    win.dispatch('turbo:load');
    await Promise.resolve();
    await Promise.resolve();
    expect(submit.clicks).toBe(1);

    dispose();
    expect(win.listenerCount('turbo:load')).toBe(0);
    expect(win.listenerCount('turbo:render')).toBe(0);
    expect(win.listenerCount('pjax:end')).toBe(0);
    expect(win.listenerCount('popstate')).toBe(0);
  });

  it('arms a MutationObserver and fills code boxes that render AFTER the initial attempt', async () => {
    // Start with an empty page (no boxes) but a pending code → observer is armed.
    const root = new FakeNode('div');
    const doc = new FakeDeviceDocument(root);
    const win = new FakeDeviceWindow();

    const dispose = installDeviceAutofill(
      { window: win as unknown as Window, document: doc as unknown as Document },
      messengerFor('WDJB-MJHT'),
    );

    // Initial attempt found nothing; the observer should now be live and a timeout armed.
    await vi.waitFor(() => expect(FakeMutationObserver.live.size).toBe(1));
    expect(win.pendingTimerCount()).toBe(1);

    // The code boxes render; firing the observer re-attempts and fills them.
    root.append(...codePage({ splitInputs: 8 }).children);
    FakeMutationObserver.fire();

    const submit = doc.querySelector('input[type="submit"]') as FakeNode;
    await vi.waitFor(() => expect(submit.clicks).toBe(1));
    expect((root.querySelectorAll('input[id^="user-code-"]') as FakeNode[]).map((i) => i.value).join('')).toBe(
      'WDJBMJHT',
    );
    // Once filled the observer is disconnected (and its timeout cleared).
    await vi.waitFor(() => expect(FakeMutationObserver.live.size).toBe(0));
    expect(win.pendingTimerCount()).toBe(0);

    dispose();
  });

  it('does NOT arm an observer when there is no pending code (manual visit)', async () => {
    const root = new FakeNode('div');
    const doc = new FakeDeviceDocument(root);
    const win = new FakeDeviceWindow();

    const dispose = installDeviceAutofill(
      { window: win as unknown as Window, document: doc as unknown as Document },
      messengerFor(null),
    );

    // Let the initial attempt settle; no observer, no timer.
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeMutationObserver.live.size).toBe(0);
    expect(win.pendingTimerCount()).toBe(0);
    dispose();
  });

  it('disconnects the observer when its timeout fires (bounded wait)', async () => {
    const root = new FakeNode('div');
    const doc = new FakeDeviceDocument(root);
    const win = new FakeDeviceWindow();

    const dispose = installDeviceAutofill(
      { window: win as unknown as Window, document: doc as unknown as Document },
      messengerFor('WDJB-MJHT'),
    );

    await vi.waitFor(() => expect(FakeMutationObserver.live.size).toBe(1));
    // Fire the single pending timer (the observe timeout) → observer disconnects.
    win.runTimer(1);
    expect(FakeMutationObserver.live.size).toBe(0);
    dispose();
  });
});
