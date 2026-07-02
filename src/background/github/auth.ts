/**
 * U3 — Auth: token-provider seam (KTD2).
 *
 * Auth is a **GitHub App user-to-server token** obtained via device flow (U3.1),
 * with a fine-grained PAT paste as a fallback. The credential is established ONLY
 * in an extension-context surface (options page / action popup — U3's `options/`)
 * and written to `chrome.storage.local`; it is read only here, in the service
 * worker. `chrome.storage.local` is inherently unreadable from untrusted
 * (page/content-script) contexts, which is why the token lives there and never
 * transits the content-script overlay.
 *
 * The device-flow user token expires (8h by default); a matching refresh token
 * (~6 months, single-use) is stored alongside it. {@link GithubUserTokenProvider}
 * silently refreshes an about-to-expire access token before returning it, so the
 * rest of the app (client, pulls, reviews) never sees an expiry — it just calls
 * {@link TokenProvider.getToken}.
 *
 * The provider sits behind an interface so the credential source (PAT paste,
 * device-flow user token, a later OAuth-via-backend) can change without touching
 * the client or review logic (KTD2).
 *
 * SECURITY: the token/refresh values must never be logged, embedded in a thrown
 * Error message, or returned to a non-service-worker caller. `client.ts` scrubs
 * the Authorization header/token from any error/log string it produces.
 */

/**
 * Legacy storage key under which a bare fine-grained PAT string was persisted in
 * `chrome.storage.local` (pre-U3.1). Still read for back-compat and cleared on
 * {@link GithubUserTokenProvider.clear}. New writes go to
 * {@link USER_TOKEN_STORAGE_KEY} as a structured credential. Exported so the
 * options page and tests reference the exact same key.
 */
export const PAT_STORAGE_KEY = 'github.pat' as const;

/**
 * Storage key for the structured, refresh-aware credential (JSON). Holds either a
 * pasted PAT or a device-flow user token bundle (access + refresh + expiries).
 * Exported so the options page and tests reference the exact same key.
 */
export const USER_TOKEN_STORAGE_KEY = 'github.userToken' as const;

/**
 * Skew subtracted from an access token's expiry when deciding whether to refresh
 * proactively: if it expires within this window we refresh now rather than send a
 * request that may 401 mid-flight. 60s comfortably covers clock skew + a request.
 */
export const REFRESH_SKEW_MS = 60_000;

/**
 * The storage access level the token area is pinned to. `chrome.storage.local`
 * defaults to trusted-contexts-only; we set it explicitly (idempotently) so the
 * credential can never be exposed to the page/content-script world, and so the
 * invariant is self-documenting and enforced rather than implicit (KTD2).
 */
export const TOKEN_ACCESS_LEVEL = 'TRUSTED_CONTEXTS' as const;

/**
 * The persisted, structured credential (JSON under {@link USER_TOKEN_STORAGE_KEY}).
 * A pasted PAT never expires and carries no refresh token; a device-flow user
 * token carries its type and — when the GitHub App has token-expiration ON —
 * the refresh token and both expiry instants (epoch ms).
 */
export type StoredCredential =
  | { source: 'pat'; accessToken: string }
  | {
      source: 'device-flow';
      accessToken: string;
      tokenType: string;
      /** Single-use refresh token (`ghr_…`); absent for expiry-disabled apps. */
      refreshToken?: string;
      /** When the access token expires, epoch ms; absent when expiry is off. */
      accessTokenExpiresAt?: number;
      /** When the refresh token expires, epoch ms; absent when expiry is off. */
      refreshTokenExpiresAt?: number;
    };

/**
 * The minimal token-endpoint body {@link GithubUserTokenProvider.persistTokenResponse}
 * consumes. Structurally a subset of device-flow's `TokenEndpointBody`; declared
 * locally so `auth.ts` does not import `device-flow.ts` (which imports it — a
 * cycle). The refresh function is INJECTED for the same reason.
 */
export interface UserTokenResponseBody {
  access_token?: string;
  token_type?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
}

/**
 * Result of a refresh attempt, as {@link GithubUserTokenProvider} needs it. `ok`
 * carries the new bundle (a new access token AND a new single-use refresh token);
 * a failure distinguishes a dead refresh token (`invalid_grant` → force reconnect)
 * from a transient network/HTTP error (keep the credential, surface a normal API
 * error). This is the shape `device-flow.refreshUserToken` returns.
 */
export type RefreshOutcome =
  | { ok: true; body: UserTokenResponseBody }
  | { ok: false; kind: 'invalid_grant' | 'network' | 'http'; message: string };

/** The injected refresh function (wired to `device-flow.refreshUserToken` by the SW). */
export type RefreshFn = (clientId: string, refreshToken: string) => Promise<RefreshOutcome>;

/** Options controlling a {@link TokenProvider.getToken} resolution. */
export interface GetTokenOptions {
  /**
   * Force a refresh of the access token before returning it (device-flow
   * provider only), even if the cached one looks unexpired. The client sets this
   * when it gets a 401 to recover from server-side early invalidation / skew.
   * Providers without a refresh notion (PAT) ignore it.
   */
  forceRefresh?: boolean;
}

/**
 * Supplies a bearer token for GitHub REST calls. Async because the device-flow
 * provider may refresh an about-to-expire token before returning it. Returns
 * `undefined` when no credential is configured (the caller surfaces a "connect
 * GitHub" state rather than sending an unauthenticated request).
 */
export interface TokenProvider {
  /**
   * Resolve the current bearer token, or `undefined` if none is configured.
   * When `opts.forceRefresh` is set, a refresh-capable provider refreshes first.
   */
  getToken(opts?: GetTokenOptions): Promise<string | undefined>;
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

  /**
   * Read the stored PAT, or `undefined` if unset or blank. Accepts (and ignores)
   * {@link GetTokenOptions} so it stays interchangeable with the refresh-aware
   * provider behind the {@link TokenProvider} seam — a PAT cannot be refreshed.
   */
  async getToken(_opts?: GetTokenOptions): Promise<string | undefined> {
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

/** Collaborators injected into {@link GithubUserTokenProvider} (all optional). */
export interface UserTokenProviderDeps {
  /** Storage area for the credential. Defaults to `chrome.storage.local`. */
  storage?: chrome.storage.StorageArea;
  /** Resolve the effective GitHub App client id (for refresh). */
  resolveClientId?: () => Promise<string | undefined>;
  /**
   * Refresh an access token from a refresh token. INJECTED (not imported) so
   * `auth.ts` never imports `device-flow.ts` — that would be a cycle, since
   * device-flow persists through this provider.
   */
  refresh?: RefreshFn;
  /** Current epoch time (ms). Injectable for deterministic expiry tests. */
  now?: () => number;
}

/**
 * A refresh-aware {@link TokenProvider} over the structured credential
 * ({@link StoredCredential}) at {@link USER_TOKEN_STORAGE_KEY} (U3.1). Runs only
 * in the service worker.
 *
 * The device-flow poll and the options paste path write through this provider
 * ({@link persistTokenResponse} / {@link persistPat}); the reader's client reads
 * through {@link getToken}, which:
 *  - returns a PAT (or an expiry-less device token) verbatim;
 *  - returns a device token whose access token is still comfortably valid;
 *  - otherwise refreshes (single-flight — refresh tokens are single-use, so
 *    concurrent callers MUST share one refresh) and returns the fresh token.
 *
 * SECURITY: access/refresh values never leave this class except as the returned
 * bearer string to the SW-only client; they are never logged or thrown.
 */
export class GithubUserTokenProvider implements TokenProvider {
  readonly #storage: chrome.storage.StorageArea;
  readonly #resolveClientId: () => Promise<string | undefined>;
  readonly #refresh: RefreshFn;
  readonly #now: () => number;
  /**
   * The in-flight refresh, shared by all concurrent {@link getToken} callers that
   * need one. Single-flight is CRITICAL: refresh tokens are single-use, so two
   * parallel refreshes would each invalidate the other's new token. Declared as a
   * plain union (not `?`) so the `.finally` reset to `undefined` is allowed under
   * `exactOptionalPropertyTypes`.
   */
  #refreshInFlight: Promise<string | undefined> | undefined = undefined;

  constructor(deps: UserTokenProviderDeps = {}) {
    this.#storage = deps.storage ?? chrome.storage.local;
    this.#resolveClientId = deps.resolveClientId ?? (async () => undefined);
    this.#refresh =
      deps.refresh ?? (async () => ({ ok: false, kind: 'network', message: 'no refresh configured' }));
    this.#now = deps.now ?? Date.now;
  }

  /**
   * Resolve the current bearer token, refreshing an about-to-expire device-flow
   * token first (see the class doc for the decision table). Returns `undefined`
   * when no credential is stored or when a dead refresh token forced a reconnect.
   */
  async getToken(opts?: GetTokenOptions): Promise<string | undefined> {
    const credential = await this.#readCredential();
    if (!credential) return undefined;

    // A PAT (or a device token from an expiry-disabled app) is returned as-is.
    if (credential.source === 'pat' || credential.accessTokenExpiresAt === undefined) {
      return credential.accessToken;
    }

    const forceRefresh = opts?.forceRefresh === true;
    const stillFresh = credential.accessTokenExpiresAt - this.#now() > REFRESH_SKEW_MS;
    if (!forceRefresh && stillFresh) return credential.accessToken;

    // Needs a refresh: join the single in-flight refresh (or start it).
    return this.#refreshSingleFlight(credential);
  }

  /** Share one refresh across concurrent callers (single-use refresh tokens). */
  #refreshSingleFlight(credential: Extract<StoredCredential, { source: 'device-flow' }>): Promise<string | undefined> {
    if (this.#refreshInFlight) return this.#refreshInFlight;
    const inFlight = this.#doRefresh(credential).finally(() => {
      this.#refreshInFlight = undefined;
    });
    this.#refreshInFlight = inFlight;
    return inFlight;
  }

  /**
   * Perform the refresh. On success persist the new bundle and return the new
   * access token. On a dead refresh token clear the credential and return
   * `undefined` (force reconnect). On a transient failure keep the credential and
   * return the existing (possibly-expired) access token so the API path surfaces
   * a normal error rather than a spurious "not connected".
   */
  async #doRefresh(
    credential: Extract<StoredCredential, { source: 'device-flow' }>,
  ): Promise<string | undefined> {
    const refreshToken = credential.refreshToken;
    const refreshDead =
      credential.refreshTokenExpiresAt !== undefined &&
      credential.refreshTokenExpiresAt <= this.#now();
    if (refreshToken === undefined || refreshDead) {
      // No way to refresh: the user must reconnect.
      await this.clear();
      return undefined;
    }

    const clientId = await this.#resolveClientId();
    if (clientId === undefined) {
      // Cannot refresh without the app's client id; do NOT discard the token —
      // let the API path surface a normal error (the id may be reconfigured).
      return credential.accessToken;
    }

    const outcome = await this.#refresh(clientId, refreshToken);
    if (outcome.ok) {
      await this.persistTokenResponse(outcome.body, this.#now());
      const next = await this.#readCredential();
      return next?.accessToken;
    }
    if (outcome.kind === 'invalid_grant') {
      await this.clear();
      return undefined;
    }
    // network / http: transient — keep the credential, surface via the API path.
    return credential.accessToken;
  }

  /**
   * Persist a device-flow token-endpoint response as the structured credential.
   * Pins trusted access first (reuse {@link ensureTrustedAccess}). Computes
   * `accessTokenExpiresAt`/`refreshTokenExpiresAt` from the `*_in` seconds when
   * present; omits them entirely for an expiry-disabled app (so `getToken`
   * treats the token as non-expiring). `nowMs` is the reference instant (the SW
   * passes the same clock the poll used) so the two expiries share a base.
   *
   * The access token is required; a body without one is a programmer error
   * upstream (the poll only calls this on success), so we throw a token-free error.
   */
  async persistTokenResponse(body: UserTokenResponseBody, nowMs: number): Promise<void> {
    const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
    if (accessToken.length === 0) {
      throw new Error('Cannot persist a token response without an access_token.');
    }
    const credential: Extract<StoredCredential, { source: 'device-flow' }> = {
      source: 'device-flow',
      accessToken,
      tokenType: typeof body.token_type === 'string' ? body.token_type : 'bearer',
    };
    if (typeof body.refresh_token === 'string' && body.refresh_token.length > 0) {
      credential.refreshToken = body.refresh_token;
    }
    if (typeof body.expires_in === 'number' && Number.isFinite(body.expires_in)) {
      credential.accessTokenExpiresAt = nowMs + body.expires_in * 1000;
    }
    if (
      typeof body.refresh_token_expires_in === 'number' &&
      Number.isFinite(body.refresh_token_expires_in)
    ) {
      credential.refreshTokenExpiresAt = nowMs + body.refresh_token_expires_in * 1000;
    }
    await this.#write(credential);
  }

  /**
   * Persist a pasted PAT as the structured credential (options paste path). The
   * value is trimmed; a device-flow bundle it replaces is overwritten wholesale.
   */
  async persistPat(token: string): Promise<void> {
    await this.#write({ source: 'pat', accessToken: token.trim() });
  }

  /**
   * Remove the stored credential (new structured key AND the legacy PAT key), so
   * a dead refresh token / user sign-out leaves no stale token behind.
   */
  async clear(): Promise<void> {
    await this.#storage.remove<Record<string, unknown>>([USER_TOKEN_STORAGE_KEY, PAT_STORAGE_KEY]);
  }

  /** Pin trusted access, then write the credential as JSON under the new key. */
  async #write(credential: StoredCredential): Promise<void> {
    await ensureTrustedAccess(this.#storage);
    await this.#storage.set<Record<string, unknown>>({
      [USER_TOKEN_STORAGE_KEY]: JSON.stringify(credential),
    });
  }

  /**
   * Read the structured credential. Back-compat: when the new key is absent but a
   * legacy `github.pat` string exists, treat it as `{ source:'pat' }`. A
   * malformed/partial stored JSON is treated as absent (never a half-credential).
   */
  async #readCredential(): Promise<StoredCredential | undefined> {
    const record = await this.#storage.get<Record<string, unknown>>([
      USER_TOKEN_STORAGE_KEY,
      PAT_STORAGE_KEY,
    ]);

    const raw = record[USER_TOKEN_STORAGE_KEY];
    if (typeof raw === 'string' && raw.length > 0) {
      const parsed = parseCredential(raw);
      if (parsed) return parsed;
      // Malformed structured credential: fall through to the legacy key so an
      // older pasted PAT still works, else treat as absent.
    }

    const legacy = record[PAT_STORAGE_KEY];
    if (typeof legacy === 'string') {
      const trimmed = legacy.trim();
      if (trimmed.length > 0) return { source: 'pat', accessToken: trimmed };
    }
    return undefined;
  }
}

/**
 * Parse a persisted {@link StoredCredential} JSON string, returning `undefined`
 * for anything malformed/partial (so a corrupt value reads as "no credential"
 * rather than a half-populated one). Validates the discriminant and the fields
 * each variant requires.
 */
function parseCredential(raw: string): StoredCredential | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const accessToken = v['accessToken'];
  if (typeof accessToken !== 'string' || accessToken.length === 0) return undefined;

  if (v['source'] === 'pat') {
    return { source: 'pat', accessToken };
  }
  if (v['source'] === 'device-flow') {
    const credential: Extract<StoredCredential, { source: 'device-flow' }> = {
      source: 'device-flow',
      accessToken,
      tokenType: typeof v['tokenType'] === 'string' ? v['tokenType'] : 'bearer',
    };
    if (typeof v['refreshToken'] === 'string' && v['refreshToken'].length > 0) {
      credential.refreshToken = v['refreshToken'];
    }
    if (typeof v['accessTokenExpiresAt'] === 'number' && Number.isFinite(v['accessTokenExpiresAt'])) {
      credential.accessTokenExpiresAt = v['accessTokenExpiresAt'];
    }
    if (
      typeof v['refreshTokenExpiresAt'] === 'number' &&
      Number.isFinite(v['refreshTokenExpiresAt'])
    ) {
      credential.refreshTokenExpiresAt = v['refreshTokenExpiresAt'];
    }
    return credential;
  }
  return undefined;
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
