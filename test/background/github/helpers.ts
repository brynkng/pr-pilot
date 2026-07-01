/**
 * Test helpers for the U3 GitHub layer: an in-memory `chrome.storage` mock that
 * models the trusted-vs-untrusted access-level boundary, plus small builders
 * for mocked `fetch` responses.
 *
 * These are NOT tests (no `.test.ts` suffix) so vitest's `include` skips them.
 */

/**
 * An in-memory StorageArea that records its access level and, crucially, refuses
 * reads from a simulated *untrusted* context unless the area has been opened to
 * untrusted contexts — modeling why the PAT (stored in `chrome.storage.local`,
 * trusted-only) is unreadable from a content script.
 */
export class FakeStorageArea {
  #data = new Map<string, unknown>();
  /** The access level this area is pinned to. Local defaults to trusted-only. */
  accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS' = 'TRUSTED_CONTEXTS';
  /** Simulated caller context. A content script is untrusted. */
  callerContext: 'trusted' | 'untrusted' = 'trusted';
  /** Count of setAccessLevel calls, to assert the invariant is pinned. */
  setAccessLevelCalls = 0;

  async get<T = Record<string, unknown>>(key?: string | string[] | null): Promise<T> {
    if (this.callerContext === 'untrusted' && this.accessLevel === 'TRUSTED_CONTEXTS') {
      // Chrome throws for storage.local access from an untrusted context.
      throw new Error('Access to storage is not allowed from this context.');
    }
    const out: Record<string, unknown> = {};
    const keys =
      key == null ? [...this.#data.keys()] : Array.isArray(key) ? key : [key];
    for (const k of keys) {
      if (this.#data.has(k)) out[k] = this.#data.get(k);
    }
    return out as T;
  }

  async set<T = Record<string, unknown>>(items: Partial<T>): Promise<void> {
    for (const [k, v] of Object.entries(items as Record<string, unknown>)) {
      this.#data.set(k, v);
    }
  }

  async remove(key: string | string[]): Promise<void> {
    for (const k of Array.isArray(key) ? key : [key]) this.#data.delete(k);
  }

  async setAccessLevel(opts: {
    accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS';
  }): Promise<void> {
    this.setAccessLevelCalls += 1;
    this.accessLevel = opts.accessLevel;
  }
}

/** Install a minimal `chrome.storage.local` global backed by `area`. */
export function installChromeStorage(area: FakeStorageArea): void {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: area,
      AccessLevel: {
        TRUSTED_CONTEXTS: 'TRUSTED_CONTEXTS',
        TRUSTED_AND_UNTRUSTED_CONTEXTS: 'TRUSTED_AND_UNTRUSTED_CONTEXTS',
      },
    },
  };
}

/** Remove the `chrome` global (test teardown). */
export function uninstallChrome(): void {
  delete (globalThis as unknown as { chrome?: unknown }).chrome;
}

/** Build a JSON `Response` with optional headers. */
export function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

/** Build a text `Response` with optional headers. */
export function textResponse(
  body: string,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(body, {
    status: init.status ?? 200,
    headers: { 'content-type': 'text/plain', ...init.headers },
  });
}

/** A no-op sleep for deterministic backoff tests (records the requested waits). */
export function recordingSleep(): { sleep: (ms: number) => Promise<void>; waits: number[] } {
  const waits: number[] = [];
  return { sleep: async (ms: number) => void waits.push(ms), waits };
}
