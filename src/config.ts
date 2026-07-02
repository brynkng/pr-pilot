/**
 * Static + user-overridable configuration.
 *
 * The GitHub **Device Flow** (secret-less, no backend) needs an OAuth App /
 * GitHub App *Client ID*. Unlike a client secret, the Client ID is not a
 * credential — it is safe to bake into the shipped extension. We therefore keep
 * it here as a constant, filled at release time, and additionally allow an
 * options-entered override (persisted in `chrome.storage.local`) so a build with
 * an empty constant is still usable for local testing before the real ID is
 * minted (KTD2: OAuth-via-no-backend slots behind the same token seam).
 *
 * The effective client id is: the options override if a non-blank one is set,
 * else {@link GITHUB_OAUTH_CLIENT_ID}. {@link resolveClientId} implements that.
 */

/**
 * The baked-in GitHub OAuth App / GitHub App **Client ID** for Device Flow.
 * PLACEHOLDER — fill this with the real Client ID at release. It is NOT a
 * secret (Device Flow uses no client secret), so shipping it in the bundle is
 * expected and safe. When left empty, the options page's Client ID field is
 * used instead (see {@link resolveClientId}).
 */
export const GITHUB_OAUTH_CLIENT_ID = '' as const;

/**
 * Storage key for an options-entered Client ID override. Kept alongside the PAT
 * key namespace. Exported so the options page and tests reference the same key.
 */
export const CLIENT_ID_OVERRIDE_STORAGE_KEY = 'github.oauthClientId' as const;

/** The minimal storage surface {@link resolveClientId} reads from. */
export interface ClientIdStorage {
  get(keys: string): Promise<Record<string, unknown>>;
}

/**
 * Resolve the effective Device Flow client id: the non-blank options override
 * if present, else the baked-in {@link GITHUB_OAUTH_CLIENT_ID}. Returns
 * `undefined` when neither yields a non-empty value (the caller surfaces a
 * "configure a Client ID" state rather than starting an unusable flow).
 *
 * @param storage Storage area to read the override from. Injectable for tests.
 */
export async function resolveClientId(storage: ClientIdStorage): Promise<string | undefined> {
  let override: string | undefined;
  try {
    const record = await storage.get(CLIENT_ID_OVERRIDE_STORAGE_KEY);
    const value = record[CLIENT_ID_OVERRIDE_STORAGE_KEY];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) override = trimmed;
    }
  } catch {
    // Storage may be unavailable in some contexts; fall through to the constant.
  }
  if (override !== undefined) return override;
  const baked = GITHUB_OAUTH_CLIENT_ID.trim();
  return baked.length > 0 ? baked : undefined;
}

/**
 * Persist (or clear, when blank) the options-entered Client ID override.
 * @param clientId The Client ID to store; a blank value removes the override.
 * @param storage Storage area to write to. Injectable for tests.
 */
export async function saveClientIdOverride(
  clientId: string,
  storage: ClientIdStorage & {
    set(items: Record<string, unknown>): Promise<void>;
    remove(keys: string): Promise<void>;
  },
): Promise<void> {
  const trimmed = clientId.trim();
  if (trimmed.length === 0) {
    await storage.remove(CLIENT_ID_OVERRIDE_STORAGE_KEY);
    return;
  }
  await storage.set({ [CLIENT_ID_OVERRIDE_STORAGE_KEY]: trimmed });
}
