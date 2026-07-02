/**
 * Zero-typing connect: the pending device **user_code**, shared between the
 * service worker (which starts the flow and knows the code) and the
 * `device-autofill` content script (which fills it into `github.com/login/device`).
 *
 * The service worker cannot reach into the GitHub tab, and the content script
 * cannot start the flow — so the short display `user_code` is written here, into
 * `chrome.storage.local`, and the content script reads it back. This is the ONLY
 * device-flow value that crosses that boundary.
 *
 * SECURITY: this is the short, human-readable `user_code` GitHub already prints on
 * the verification page (e.g. `WDJB-MJHT`) — NOT the secret `device_code` bearer
 * that polls for the token. Storing/sharing the display code is safe; the
 * `device_code` never leaves the service worker (see `device-flow.ts`).
 *
 * `chrome.storage.local` here is intentionally the DEFAULT (trusted-only is not
 * required): the content script that reads it runs in the page/isolated world and
 * needs read access. Because the value is non-secret this is fine — contrast the
 * PAT, which is pinned to `TRUSTED_CONTEXTS` in `auth.ts`.
 */

/**
 * Storage key for the pending device user_code. Exported so both the SW and the
 * content script reference the exact same key.
 */
export const PENDING_USER_CODE_KEY = 'github.deviceUserCode' as const;

/**
 * How long a stored user_code is considered fresh. GitHub's device codes expire
 * (typically ~15 min / `expires_in`), and a stale code left in storage should
 * never be auto-filled into an unrelated later visit — so the reader treats
 * anything older than this as absent.
 */
export const PENDING_USER_CODE_TTL_MS = 15 * 60 * 1000;

/** The persisted shape: the display code plus when it was written (epoch ms). */
export interface PendingUserCode {
  /** The short user_code GitHub prints on the verification page (safe to store). */
  code: string;
  /** When this code was written, in epoch milliseconds (for TTL checks). */
  createdAt: number;
}

/**
 * The minimal `chrome.storage.local` surface these helpers need. Kept structural
 * (not the exact `chrome`/`browser` StorageArea type) so it is satisfied by both
 * the real area and the test fake, and so callers can pass `browser.storage.local`
 * or `chrome.storage.local` interchangeably across environments.
 */
export interface PendingCodeStorage {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string): Promise<void>;
}

/**
 * Persist the pending user_code. Called by the SW right after a device code is
 * obtained. `now` is injectable so tests pin `createdAt` deterministically.
 */
export async function setPendingUserCode(
  code: string,
  storage: PendingCodeStorage,
  now: () => number = Date.now,
): Promise<void> {
  const value: PendingUserCode = { code, createdAt: now() };
  await storage.set({ [PENDING_USER_CODE_KEY]: value });
}

/** Remove the pending user_code (called on every terminal outcome + new flow). */
export async function clearPendingUserCode(storage: PendingCodeStorage): Promise<void> {
  await storage.remove(PENDING_USER_CODE_KEY);
}

/**
 * Read the pending user_code, or `undefined` when absent, malformed, or older
 * than {@link PENDING_USER_CODE_TTL_MS}. The freshness check lives here so both
 * the (future) SW readers and the content script share one definition of "stale".
 * A stale code is treated as absent (and left for the SW to clear) — the reader
 * never auto-fills it.
 */
export async function readPendingUserCode(
  storage: PendingCodeStorage,
  now: () => number = Date.now,
): Promise<PendingUserCode | undefined> {
  let record: Record<string, unknown>;
  try {
    record = await storage.get(PENDING_USER_CODE_KEY);
  } catch {
    // Storage may be unavailable in some contexts; treat as no pending code.
    return undefined;
  }
  const value = record[PENDING_USER_CODE_KEY];
  if (typeof value !== 'object' || value === null) return undefined;
  const { code, createdAt } = value as { code?: unknown; createdAt?: unknown };
  if (typeof code !== 'string' || code.length === 0) return undefined;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return undefined;
  if (now() - createdAt > PENDING_USER_CODE_TTL_MS) return undefined;
  return { code, createdAt };
}
