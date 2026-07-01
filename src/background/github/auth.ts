/**
 * U3 — Auth: token-provider seam (KTD2).
 *
 * v1 auth is a user-supplied fine-grained PAT. The token is entered ONLY in an
 * extension-context surface (options page / action popup — U3's `options/`) and
 * written to `chrome.storage.local`; it is read only here, in the service
 * worker. `chrome.storage.local` is inherently unreadable from untrusted
 * (page/content-script) contexts, which is why the token lives there and never
 * transits the content-script overlay.
 *
 * The provider sits behind an interface so OAuth-via-tiny-backend can slot into
 * a later phase without touching the client or review logic (KTD2).
 *
 * SECURITY: the token value must never be logged, embedded in a thrown Error
 * message, or returned to a non-service-worker caller. `client.ts` scrubs the
 * Authorization header/token from any error/log string it produces.
 */

/**
 * The storage key under which the fine-grained PAT is persisted in
 * `chrome.storage.local`. Exported so the options page (token intake, U3) and
 * tests reference the exact same key.
 */
export const PAT_STORAGE_KEY = 'github.pat' as const;

/**
 * The storage access level the token area is pinned to. `chrome.storage.local`
 * defaults to trusted-contexts-only; we set it explicitly (idempotently) so the
 * credential can never be exposed to the page/content-script world, and so the
 * invariant is self-documenting and enforced rather than implicit (KTD2).
 */
export const TOKEN_ACCESS_LEVEL = 'TRUSTED_CONTEXTS' as const;

/**
 * Supplies a bearer token for GitHub REST calls. Async because a later OAuth
 * implementation may refresh a token before returning it. Returns `undefined`
 * when no token is configured (the caller surfaces a "set your token" state
 * rather than sending an unauthenticated request).
 */
export interface TokenProvider {
  /** Resolve the current bearer token, or `undefined` if none is configured. */
  getToken(): Promise<string | undefined>;
}

/**
 * A `TokenProvider` that reads a user-supplied fine-grained PAT from
 * `chrome.storage.local` (KTD2). Intended to run only in the service worker.
 *
 * The token is written by the options page, not by this class — this provider
 * is read-only over the credential by design, so read paths (the SW) never need
 * write capability. `persist`/`clear` are provided for the options-page intake
 * surface and tests, but the SW only ever calls {@link getToken}.
 */
export class PatTokenProvider implements TokenProvider {
  readonly #storage: chrome.storage.StorageArea;

  /**
   * @param storage Storage area to read the token from. Defaults to
   *   `chrome.storage.local` (trusted-contexts-only). Injectable for tests.
   */
  constructor(storage: chrome.storage.StorageArea = chrome.storage.local) {
    this.#storage = storage;
  }

  /** Read the stored PAT, or `undefined` if unset or blank. */
  async getToken(): Promise<string | undefined> {
    const record = await this.#storage.get<Record<string, unknown>>(PAT_STORAGE_KEY);
    const value = record[PAT_STORAGE_KEY];
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  /**
   * Persist a PAT to trusted-contexts-only storage. Called from the options
   * page (extension context), never from the content script. Pins the access
   * level to `TRUSTED_CONTEXTS` first so the value is never exposed to an
   * untrusted context, tolerating runtimes where `setAccessLevel` is absent.
   */
  async persist(token: string): Promise<void> {
    await ensureTrustedAccess(this.#storage);
    await this.#storage.set<Record<string, unknown>>({ [PAT_STORAGE_KEY]: token });
  }

  /** Remove the stored PAT (e.g. on user sign-out / rotation). */
  async clear(): Promise<void> {
    await this.#storage.remove<Record<string, unknown>>(PAT_STORAGE_KEY);
  }
}

/**
 * Idempotently pin a storage area to trusted-contexts-only. No-ops when the
 * runtime does not expose `setAccessLevel` (older/polyfilled environments);
 * `chrome.storage.local` is trusted-only by default there regardless.
 */
async function ensureTrustedAccess(storage: chrome.storage.StorageArea): Promise<void> {
  // Narrow to the promise-returning single-arg form; some runtimes omit it
  // entirely (polyfills), in which case `chrome.storage.local` is trusted-only
  // by default regardless and we simply no-op.
  const withAccess = storage as {
    setAccessLevel?: (opts: { accessLevel: chrome.storage.AccessLevel }) => Promise<void>;
  };
  if (typeof withAccess.setAccessLevel !== 'function') return;
  try {
    await withAccess.setAccessLevel({ accessLevel: TOKEN_ACCESS_LEVEL });
  } catch {
    // Some Chrome builds reject setAccessLevel on `local` (it is already the
    // default). The trusted-only guarantee still holds; swallow and continue.
  }
}
