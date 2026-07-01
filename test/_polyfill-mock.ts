/**
 * A `webextension-polyfill` mock for tests.
 *
 * The real `webextension-polyfill` THROWS at import time unless
 * `globalThis.chrome.runtime.id` is set (it refuses to load outside a browser
 * extension). Rather than fake a whole extension environment, tests that
 * transitively import modules using `browser.*` mock the polyfill with this
 * `browser` object, whose `storage`/`runtime` lazily delegate to whatever
 * `globalThis.chrome` the test installed (e.g. via `installChromeStorage`).
 *
 * Usage (at the TOP of a test file, before other imports):
 *   vi.mock('webextension-polyfill', () => import('../_polyfill-mock.js'));
 *
 * NOT a `.test.ts`, so vitest's `include` skips it.
 */

type AnyRecord = Record<string, unknown>;

function chromeGlobal(): AnyRecord {
  return ((globalThis as { chrome?: AnyRecord }).chrome ?? {}) as AnyRecord;
}

/** Lazy delegate to `globalThis.chrome.storage.local`. */
const storageLocal = {
  async get(keys: string): Promise<AnyRecord> {
    const local = (chromeGlobal().storage as AnyRecord | undefined)?.['local'] as
      | { get(k: string): Promise<AnyRecord> }
      | undefined;
    return local ? local.get(keys) : {};
  },
  async set(items: AnyRecord): Promise<void> {
    const local = (chromeGlobal().storage as AnyRecord | undefined)?.['local'] as
      | { set(i: AnyRecord): Promise<void> }
      | undefined;
    await local?.set(items);
  },
  async remove(keys: string): Promise<void> {
    const local = (chromeGlobal().storage as AnyRecord | undefined)?.['local'] as
      | { remove(k: string): Promise<void> }
      | undefined;
    await local?.remove(keys);
  },
};

/** Lazy delegate to `globalThis.chrome.runtime` for messaging. */
const runtime = {
  onMessage: {
    addListener(listener: (...args: unknown[]) => unknown): void {
      const rt = chromeGlobal().runtime as
        | { onMessage?: { addListener?: (l: unknown) => void } }
        | undefined;
      rt?.onMessage?.addListener?.(listener);
    },
  },
  async sendMessage(message: unknown): Promise<unknown> {
    const rt = chromeGlobal().runtime as
      | { sendMessage?: (m: unknown) => Promise<unknown> }
      | undefined;
    return rt?.sendMessage ? rt.sendMessage(message) : undefined;
  },
};

const browser = { storage: { local: storageLocal }, runtime };

export default browser;
export { browser };
