/**
 * Static + user-overridable configuration.
 *
 * The GitHub **Device Flow** (secret-less, no backend) needs a **GitHub App**
 * *Client ID*. Unlike a client secret, the Client ID is not a credential — it is
 * safe to bake into the shipped extension. We therefore keep it here as a
 * constant, filled at release time, and additionally allow an options-entered
 * override (persisted in `chrome.storage.local`) so a build with an empty
 * constant is still usable for local testing before the real ID is minted
 * (KTD2: OAuth-via-no-backend slots behind the same token seam).
 *
 * The App **slug** (its handle in the install URL, `github.com/apps/<slug>`) is
 * likewise public and baked at release. It is only used to build the
 * "install this app on the repo" link surfaced when a user-to-server token hits
 * a repo the GitHub App is not installed on.
 *
 * The effective client id is: the options override if a non-blank one is set,
 * else {@link GITHUB_OAUTH_CLIENT_ID}. {@link resolveClientId} implements that;
 * {@link resolveAppSlug} mirrors it for the slug.
 */

/**
 * The baked-in **GitHub App Client ID** for Device Flow. PLACEHOLDER — fill this
 * with the real Client ID at release. It is NOT a secret (Device Flow uses no
 * client secret), so shipping it in the bundle is expected and safe. When left
 * empty, the options page's Client ID field is used instead (see
 * {@link resolveClientId}).
 */
export const GITHUB_OAUTH_CLIENT_ID = 'Iv23liWoAZiM1QFMyMLe' as const;

/**
 * The baked-in **GitHub App slug** — the app's handle in its install URL,
 * `https://github.com/apps/<slug>/installations/new`. PLACEHOLDER — fill this
 * with the real slug at release. Public (not a secret) and used only to build
 * the install link shown when a repo lacks the app installation. When empty,
 * the options page's App Slug field is used instead (see {@link resolveAppSlug}).
 */
export const GITHUB_APP_SLUG = 'pr-story-reviews' as const;

/**
 * Storage key for an options-entered App Slug override. Kept alongside the
 * Client ID key namespace. Exported so the options page and tests reference the
 * same key.
 */
export const APP_SLUG_OVERRIDE_STORAGE_KEY = 'github.appSlug' as const;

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

/**
 * Resolve the effective GitHub App slug: the non-blank options override if
 * present, else the baked-in {@link GITHUB_APP_SLUG}. Returns `undefined` when
 * neither yields a non-empty value (the caller then omits the install link
 * rather than linking to `github.com/apps//installations/new`). Mirrors
 * {@link resolveClientId}.
 *
 * @param storage Storage area to read the override from. Injectable for tests.
 */
export async function resolveAppSlug(storage: ClientIdStorage): Promise<string | undefined> {
  let override: string | undefined;
  try {
    const record = await storage.get(APP_SLUG_OVERRIDE_STORAGE_KEY);
    const value = record[APP_SLUG_OVERRIDE_STORAGE_KEY];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) override = trimmed;
    }
  } catch {
    // Storage may be unavailable in some contexts; fall through to the constant.
  }
  if (override !== undefined) return override;
  const baked = GITHUB_APP_SLUG.trim();
  return baked.length > 0 ? baked : undefined;
}

/**
 * Persist (or clear, when blank) the options-entered App Slug override. Mirrors
 * {@link saveClientIdOverride}.
 * @param slug The App slug to store; a blank value removes the override.
 * @param storage Storage area to write to. Injectable for tests.
 */
export async function saveAppSlugOverride(
  slug: string,
  storage: ClientIdStorage & {
    set(items: Record<string, unknown>): Promise<void>;
    remove(keys: string): Promise<void>;
  },
): Promise<void> {
  const trimmed = slug.trim();
  if (trimmed.length === 0) {
    await storage.remove(APP_SLUG_OVERRIDE_STORAGE_KEY);
    return;
  }
  await storage.set({ [APP_SLUG_OVERRIDE_STORAGE_KEY]: trimmed });
}

/**
 * Storage key for the "auto-open" preference — whether the overlay mounts itself
 * automatically when the content script detects a GitHub pull request. Default
 * on. When off, the overlay stays dormant until the user opens it from the popup
 * ("Open on this pull request"), which force-mounts it regardless of this pref.
 */
export const AUTO_OPEN_ENABLED_STORAGE_KEY = 'ui.autoOpenEnabled' as const;

/**
 * Resolve whether the overlay auto-opens on a detected PR. Defaults to `true`
 * when the preference is unset or storage is unreadable (the feature ships on).
 * @param storage Storage area to read from. Injectable for tests.
 */
export async function loadAutoOpenEnabled(storage: ClientIdStorage): Promise<boolean> {
  try {
    const record = await storage.get(AUTO_OPEN_ENABLED_STORAGE_KEY);
    const value = record[AUTO_OPEN_ENABLED_STORAGE_KEY];
    if (typeof value === 'boolean') return value;
  } catch {
    // Storage unavailable — fall through to the default (on).
  }
  return true;
}

/**
 * Persist the auto-open preference.
 * @param enabled Whether the overlay auto-opens on a detected PR.
 * @param storage Storage area to write to. Injectable for tests.
 */
export async function saveAutoOpenEnabled(
  enabled: boolean,
  storage: { set(items: Record<string, unknown>): Promise<void> },
): Promise<void> {
  await storage.set({ [AUTO_OPEN_ENABLED_STORAGE_KEY]: enabled });
}

/**
 * Storage key for the on-page "spotlight" preference — whether walking a chunk
 * grays out everything except its lines on the GitHub diff. Default on.
 */
export const SPOTLIGHT_ENABLED_STORAGE_KEY = 'ui.spotlightEnabled' as const;

/**
 * Resolve whether the on-page spotlight is enabled. Defaults to `true` when the
 * preference is unset or storage is unreadable (the feature ships on).
 * @param storage Storage area to read from. Injectable for tests.
 */
export async function loadSpotlightEnabled(storage: ClientIdStorage): Promise<boolean> {
  try {
    const record = await storage.get(SPOTLIGHT_ENABLED_STORAGE_KEY);
    const value = record[SPOTLIGHT_ENABLED_STORAGE_KEY];
    if (typeof value === 'boolean') return value;
  } catch {
    // Storage unavailable — fall through to the default.
  }
  return true;
}

/**
 * Persist the on-page spotlight preference.
 * @param enabled Whether the spotlight is on.
 * @param storage Storage area to write to. Injectable for tests.
 */
export async function saveSpotlightEnabled(
  enabled: boolean,
  storage: { set(items: Record<string, unknown>): Promise<void> },
): Promise<void> {
  await storage.set({ [SPOTLIGHT_ENABLED_STORAGE_KEY]: enabled });
}

/**
 * A local (unexported) author-mode annotation for a single chunk
 * (feat/author-mode-annotations U10, R14). Both fields optional/independent —
 * an author can set just importance, just a note, or both.
 */
export interface AuthorModeChunkEdit {
  important?: boolean;
  note?: string;
}

/**
 * The full set of local, unexported author-mode edits for one PR view
 * (feat/author-mode-annotations U10, R14): a whole-PR note plus a per-chunk
 * edit map, keyed by chunk id. Persisted to `chrome.storage.local` (never the
 * repo — the content script cannot write it, KTD1/KTD2) until the author
 * exports (U11).
 */
export interface AuthorModeEdits {
  prNote?: string;
  chunks: Record<string, AuthorModeChunkEdit>;
}

/** Prefix for the per-PR author-mode edits storage key. */
export const AUTHOR_MODE_EDITS_STORAGE_PREFIX = 'authorMode.edits.' as const;

/**
 * The storage key for one PR's local author-mode edits, keyed by PR identity
 * (owner/repo/number — the coordinates reliably available to the content
 * script; see `manifest.pr`). Mirrors the spotlight-pref key-naming style.
 */
export function authorModeStorageKey(pr: { owner: string; repo: string; number: number }): string {
  return `${AUTHOR_MODE_EDITS_STORAGE_PREFIX}${pr.owner}/${pr.repo}/${pr.number}`;
}

/** True if `v` looks like a valid, storable {@link AuthorModeChunkEdit}. */
function isChunkEdit(v: unknown): v is AuthorModeChunkEdit {
  return typeof v === 'object' && v !== null;
}

/** Defensively narrow a loaded storage value into a well-formed {@link AuthorModeEdits}. */
function normalizeAuthorModeEdits(value: unknown): AuthorModeEdits {
  if (typeof value !== 'object' || value === null) return { chunks: {} };
  const record = value as Record<string, unknown>;
  const out: AuthorModeEdits = { chunks: {} };
  if (typeof record['prNote'] === 'string') out.prNote = record['prNote'];
  const chunks = record['chunks'];
  if (typeof chunks === 'object' && chunks !== null) {
    for (const [id, edit] of Object.entries(chunks as Record<string, unknown>)) {
      if (!isChunkEdit(edit)) continue;
      const e: AuthorModeChunkEdit = {};
      if (typeof edit.important === 'boolean') e.important = edit.important;
      if (typeof edit.note === 'string') e.note = edit.note;
      out.chunks[id] = e;
    }
  }
  return out;
}

/**
 * Load the persisted local author-mode edits for a PR (feat/author-mode-
 * annotations U10). Defaults to an empty edit set when unset or storage is
 * unreadable — author mode simply starts with nothing annotated yet.
 * @param pr PR identity (owner/repo/number).
 * @param storage Storage area to read from. Injectable for tests.
 */
export async function loadAuthorModeEdits(
  pr: { owner: string; repo: string; number: number },
  storage: ClientIdStorage,
): Promise<AuthorModeEdits> {
  try {
    const key = authorModeStorageKey(pr);
    const record = await storage.get(key);
    return normalizeAuthorModeEdits(record[key]);
  } catch {
    return { chunks: {} };
  }
}

/**
 * Persist the local author-mode edits for a PR. Overwrites the whole set for
 * that PR (the controller owns the full in-memory map and writes it back
 * atomically on every change — small enough per PR that partial diffing isn't
 * warranted).
 * @param pr PR identity (owner/repo/number).
 * @param edits The edits to persist.
 * @param storage Storage area to write to. Injectable for tests.
 */
export async function saveAuthorModeEdits(
  pr: { owner: string; repo: string; number: number },
  edits: AuthorModeEdits,
  storage: { set(items: Record<string, unknown>): Promise<void> },
): Promise<void> {
  await storage.set({ [authorModeStorageKey(pr)]: edits });
}

/**
 * Storage key for the opt-in "history signals" preference — whether ranking
 * enriches chunks with per-file git-history heuristics (change-frequency /
 * hotspot, bus-factor, first-time-author, revert history). Default OFF: it
 * costs one extra GitHub API call per changed file, so users opt in.
 */
export const HISTORY_SIGNALS_ENABLED_STORAGE_KEY = 'analysis.historySignalsEnabled' as const;

/** Days of default-branch history the opt-in history signals summarize. */
export const HISTORY_SIGNALS_WINDOW_DAYS = 90 as const;

/**
 * Resolve whether the opt-in history signals are enabled. Defaults to `false`
 * when unset or storage is unreadable (the feature ships OFF — it adds GitHub
 * API calls, so it is user-enabled, mirroring the code-search extension seam).
 * @param storage Storage area to read from. Injectable for tests.
 */
export async function loadHistorySignalsEnabled(storage: ClientIdStorage): Promise<boolean> {
  try {
    const record = await storage.get(HISTORY_SIGNALS_ENABLED_STORAGE_KEY);
    const value = record[HISTORY_SIGNALS_ENABLED_STORAGE_KEY];
    if (typeof value === 'boolean') return value;
  } catch {
    // Storage unavailable — fall through to the default (off).
  }
  return false;
}

/**
 * Persist the opt-in history-signals preference.
 * @param enabled Whether the history signals are on.
 * @param storage Storage area to write to. Injectable for tests.
 */
export async function saveHistorySignalsEnabled(
  enabled: boolean,
  storage: { set(items: Record<string, unknown>): Promise<void> },
): Promise<void> {
  await storage.set({ [HISTORY_SIGNALS_ENABLED_STORAGE_KEY]: enabled });
}
