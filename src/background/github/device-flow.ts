/**
 * GitHub App **Device Flow** sign-in (service worker only).
 *
 * A secret-less, backend-less grant: the user is shown a short `user_code` to
 * type into `https://github.com/login/device`, and the extension polls for the
 * resulting **user-to-server** access token. On success the token bundle
 * (access + refresh + expiries) is written through
 * {@link GithubUserTokenProvider.persistTokenResponse}, the *same* store
 * `TokenProvider.getToken` reads, so the rest of the app (client, pulls, reviews)
 * works unchanged (KTD2: auth slots behind the token seam without touching the
 * client/review logic).
 *
 * With the GitHub App's token-expiration ON, the token endpoint returns
 * `expires_in` (8h) plus a single-use `refresh_token` (~6mo). Refresh is handled
 * by {@link refreshUserToken} here and driven by the provider's silent-refresh
 * path. GitHub Apps ignore the OAuth `scope` parameter — access is governed by
 * the app's installation + permissions — so device-code requests send NO scope.
 *
 * Why NOT route through {@link GithubClient}: device flow hits
 * `github.com/login/*` (not `api.github.com`), needs no `Authorization` header,
 * and must NOT have the token scrubber applied to its own response. It also
 * expects a JSON body only when we send `Accept: application/json`. So this uses
 * a small dedicated `fetch` that still honors the MV3 service-worker 30s fetch
 * cap via an `AbortController` timeout (mirroring the client's pattern).
 *
 * SECURITY: the resulting `access_token`/`refresh_token` are never logged, never
 * embedded in a thrown error, and never returned to a non-service-worker caller —
 * they only ever flow into the provider's persist. The `device_code` is likewise
 * treated as sensitive (a bearer of a pending grant) and is not surfaced to the UI.
 */

import type { GithubUserTokenProvider } from './auth.js';

/** Device-flow endpoints on `github.com` (NOT the `api.github.com` REST host). */
export const DEVICE_CODE_URL = 'https://github.com/login/device/code';
export const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';

/** The user-facing verification page where the `user_code` is entered. */
export const DEVICE_VERIFICATION_URL = 'https://github.com/login/device';

/**
 * Per-request timeout for a single device-flow HTTP call, under the MV3 service
 * worker's 30s fetch cap. Each *poll* is one request; the overall flow spans
 * many polls bounded by `expires_in`.
 */
const REQUEST_TIMEOUT_MS = 25_000;

/** GitHub's documented `slow_down` back-pressure increment (seconds). */
const SLOW_DOWN_INCREMENT_S = 5;

/** A minimum floor for the poll interval (seconds) if the server omits one. */
const MIN_POLL_INTERVAL_S = 5;

/** The realtime `sleep`/`now` seam, so tests drive polling deterministically. */
export interface DeviceFlowClock {
  /** Sleep for `ms` milliseconds. Defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Current epoch time in ms. Defaults to `Date.now`. */
  now?: () => number;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The raw fields we consume from the `POST /login/device/code` response. The
 * `verification_uri` is where the user enters the `user_code`;
 * `verification_uri_complete` (when present) prefills it.
 */
export interface DeviceCodeResponse {
  /** Opaque code the SW polls with. SENSITIVE — never surfaced to the UI. */
  deviceCode: string;
  /** Short code the user types on the verification page. Safe to display. */
  userCode: string;
  /** Page the user visits to enter the code. */
  verificationUri: string;
  /** A verification URL with the code prefilled, when GitHub provides one. */
  verificationUriComplete?: string;
  /** Seconds until the `device_code` expires and the flow must restart. */
  expiresIn: number;
  /** Minimum seconds to wait between polls. */
  interval: number;
}

/**
 * Result of {@link requestDeviceCode}. `ok:false` distinguishes a missing
 * client id (configuration) from a network/HTTP failure so the options UI can
 * point the user at the right fix.
 */
export type RequestDeviceCodeResult =
  | { ok: true; data: DeviceCodeResponse }
  | { ok: false; reason: 'no_client_id' | 'network' | 'http'; message: string };

/**
 * Terminal + progress states of the access-token poll.
 *  - `connected`  — access token obtained and persisted (the token itself is
 *    intentionally NOT included; `tokenType` is informational, e.g. `bearer`);
 *  - `denied`     — the user declined the grant (`access_denied`);
 *  - `expired`    — the `device_code` expired before authorization (restart);
 *  - `aborted`    — the caller's `AbortSignal` fired (e.g. options page left);
 *  - `error`      — an unexpected HTTP/network/parse failure (with a safe message).
 */
export type PollResult =
  | { status: 'connected'; tokenType: string }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'aborted' }
  | { status: 'error'; message: string };

/** Progress callback invoked on each `authorization_pending` / `slow_down` tick. */
export interface PollHandlers {
  /**
   * Called before each wait while authorization is still pending. `intervalMs`
   * is the (possibly slow_down-increased) delay about to elapse; `slowDown` is
   * true when GitHub just asked us to back off.
   */
  onPending?: (info: { intervalMs: number; slowDown: boolean }) => void;
}

/** Injectable `fetch`, for tests. */
export interface DeviceFlowFetch {
  fetchImpl?: typeof fetch;
}

/**
 * Shape of the JSON body GitHub returns from the token endpoint (device-code
 * exchange AND refresh). With the GitHub App's token-expiration ON, success
 * carries `refresh_token` + both `*_expires_in` windows; GitHub Apps do not
 * return a meaningful `scope`. Exported so the provider's persist path and tests
 * share one shape.
 */
export interface TokenEndpointBody {
  access_token?: string;
  token_type?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
}

/**
 * Fetch `url` as JSON with a bounded timeout and the caller's abort signal
 * combined with the internal one. Device flow needs `Accept: application/json`
 * (otherwise GitHub replies form-encoded). Never carries an `Authorization`
 * header. Throws on non-2xx (the caller maps it to a typed failure).
 */
async function postJson(
  url: string,
  body: Record<string, string>,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const controller = new AbortController();
  const onCallerAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`GitHub device flow ${response.status} ${response.statusText}`);
    }
    return (await response.json()) as unknown;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * Step 1 — request a device + user code (`POST /login/device/code`). On success
 * returns the codes/URIs and the recommended poll `interval`/`expires_in`. The
 * `clientId` must be non-empty (resolve it via `config.resolveClientId` first).
 *
 * No `scope` is sent: GitHub Apps ignore it (access is governed by the app's
 * installation + fine-grained permissions, not OAuth scopes).
 */
export async function requestDeviceCode(
  clientId: string,
  options: DeviceFlowFetch = {},
): Promise<RequestDeviceCodeResult> {
  const trimmedId = clientId.trim();
  if (trimmedId.length === 0) {
    return {
      ok: false,
      reason: 'no_client_id',
      message: 'No GitHub App Client ID configured.',
    };
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  let payload: unknown;
  try {
    payload = await postJson(DEVICE_CODE_URL, { client_id: trimmedId }, fetchImpl, undefined);
  } catch (err) {
    return { ok: false, reason: 'network', message: errorMessage(err) };
  }

  if (typeof payload !== 'object' || payload === null) {
    return { ok: false, reason: 'http', message: 'Malformed device code response.' };
  }
  const p = payload as Record<string, unknown>;
  // An error object here means bad client_id / device flow disabled for the app.
  if (typeof p['error'] === 'string') {
    return { ok: false, reason: 'http', message: describeError(p['error'], p['error_description']) };
  }
  const deviceCode = p['device_code'];
  const userCode = p['user_code'];
  const verificationUri = p['verification_uri'];
  if (
    typeof deviceCode !== 'string' ||
    typeof userCode !== 'string' ||
    typeof verificationUri !== 'string'
  ) {
    return { ok: false, reason: 'http', message: 'Incomplete device code response.' };
  }
  const expiresIn = numberOr(p['expires_in'], 900);
  const interval = Math.max(MIN_POLL_INTERVAL_S, numberOr(p['interval'], MIN_POLL_INTERVAL_S));
  const data: DeviceCodeResponse = {
    deviceCode,
    userCode,
    verificationUri,
    expiresIn,
    interval,
  };
  if (typeof p['verification_uri_complete'] === 'string') {
    data.verificationUriComplete = p['verification_uri_complete'];
  }
  return { ok: true, data };
}

/**
 * Step 2 — poll `POST /login/oauth/access_token` until the grant resolves.
 *
 * Implements the documented contract:
 *  - `authorization_pending` → keep polling after `interval` seconds;
 *  - `slow_down` → increase the interval by {@link SLOW_DOWN_INCREMENT_S}s and keep polling;
 *  - `expired_token` → resolve `expired` (the caller restarts);
 *  - `access_denied` → resolve `denied`;
 *  - success (`access_token`) → persist the full bundle via
 *    {@link GithubUserTokenProvider.persistTokenResponse} (using the injected
 *    `now` as the expiry base), then resolve `connected`.
 *
 * Bounded by `expiresInS` (stops with `expired` once the window elapses) and by
 * `signal` (resolves `aborted` if the caller cancels — e.g. options page unloads
 * or the user starts a new flow). The access/refresh tokens are persisted but
 * never returned.
 *
 * @param clientId       Effective GitHub App client id (resolved by the caller).
 * @param deviceCode     The `device_code` from {@link requestDeviceCode}.
 * @param intervalS      Initial poll interval in seconds.
 * @param expiresInS     Seconds the device code stays valid.
 * @param provider       Where the token bundle is persisted (the token seam).
 * @param handlers       Optional progress callbacks + abort signal.
 * @param deps           Injectable fetch/clock for tests.
 */
export async function pollForAccessToken(
  clientId: string,
  deviceCode: string,
  intervalS: number,
  expiresInS: number,
  provider: Pick<GithubUserTokenProvider, 'persistTokenResponse'>,
  handlers: PollHandlers & { signal?: AbortSignal } = {},
  deps: DeviceFlowFetch & DeviceFlowClock = {},
): Promise<PollResult> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const sleep = deps.sleep ?? realSleep;
  const now = deps.now ?? Date.now;
  const signal = handlers.signal;

  const deadline = now() + Math.max(0, expiresInS) * 1000;
  let intervalMs = Math.max(MIN_POLL_INTERVAL_S, intervalS) * 1000;

  for (;;) {
    if (signal?.aborted) return { status: 'aborted' };
    if (now() >= deadline) return { status: 'expired' };

    let body: TokenEndpointBody;
    try {
      body = (await postJson(
        ACCESS_TOKEN_URL,
        {
          client_id: clientId,
          device_code: deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        },
        fetchImpl,
        signal,
      )) as TokenEndpointBody;
    } catch (err) {
      // A caller-initiated abort surfaces as `aborted`, not a generic error.
      if (signal?.aborted) return { status: 'aborted' };
      return { status: 'error', message: errorMessage(err) };
    }

    // Success: persist the full bundle via the SAME seam getToken() reads, then
    // done. The injected `now` is the expiry base so the stored expiries line up
    // with the clock the provider later reads.
    if (typeof body.access_token === 'string' && body.access_token.length > 0) {
      await provider.persistTokenResponse(body, now());
      return {
        status: 'connected',
        tokenType: typeof body.token_type === 'string' ? body.token_type : 'bearer',
      };
    }

    switch (body.error) {
      case 'authorization_pending':
        break; // keep polling at the current interval
      case 'slow_down':
        intervalMs += SLOW_DOWN_INCREMENT_S * 1000;
        break;
      case 'expired_token':
        return { status: 'expired' };
      case 'access_denied':
        return { status: 'denied' };
      default:
        // Any other error (e.g. incorrect_client_credentials) is terminal.
        return { status: 'error', message: describeError(body.error, body.error_description) };
    }

    if (handlers.onPending) {
      handlers.onPending({ intervalMs, slowDown: body.error === 'slow_down' });
    }

    // Wait the interval, but never past the expiry deadline.
    const remaining = deadline - now();
    if (remaining <= 0) return { status: 'expired' };
    await sleep(Math.min(intervalMs, remaining));
  }
}

/**
 * Outcome of a refresh-token exchange. `ok` carries the new bundle (a fresh
 * access token AND a fresh single-use refresh token — GitHub rotates it and
 * invalidates the old one). `invalid_grant` means the refresh token is dead
 * (expired / already used / revoked) → the caller must force a reconnect;
 * `network`/`http` are transient → the caller keeps the credential. Mirrors
 * {@link RefreshOutcome} in `auth.ts` (declared there to avoid an import cycle).
 */
export type RefreshResult =
  | { ok: true; body: TokenEndpointBody }
  | { ok: false; kind: 'invalid_grant' | 'network' | 'http'; message: string };

/**
 * GitHub `error` codes that mean the refresh token can never succeed again, so
 * the only recovery is a fresh device-flow sign-in. `bad_refresh_token` is
 * GitHub's documented code; `invalid_grant` is the generic OAuth equivalent;
 * `unauthorized`/`incorrect_client_credentials` here (on a refresh with no
 * secret) likewise cannot be retried into success.
 */
const DEAD_REFRESH_ERRORS = new Set([
  'bad_refresh_token',
  'invalid_grant',
  'unauthorized',
  'incorrect_client_credentials',
]);

/**
 * Refresh a user-to-server token: `POST /login/oauth/access_token` with
 * `{ client_id, grant_type: 'refresh_token', refresh_token }`. NO client secret
 * (the token came from device flow). Returns the new bundle on success, or a
 * typed failure the provider maps to reconnect-vs-retry.
 *
 * SECURITY: the refresh token is sent only in the request body; neither it nor
 * the returned tokens are logged, thrown, or returned outside the {@link RefreshResult}.
 *
 * @param clientId     Effective GitHub App client id.
 * @param refreshToken The stored single-use refresh token (`ghr_…`).
 * @param deps         Injectable `fetch` for tests.
 */
export async function refreshUserToken(
  clientId: string,
  refreshToken: string,
  deps: DeviceFlowFetch = {},
): Promise<RefreshResult> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
  let payload: unknown;
  try {
    payload = await postJson(
      ACCESS_TOKEN_URL,
      {
        client_id: clientId,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      },
      fetchImpl,
      undefined,
    );
  } catch (err) {
    return { ok: false, kind: 'network', message: errorMessage(err) };
  }

  if (typeof payload !== 'object' || payload === null) {
    return { ok: false, kind: 'http', message: 'Malformed refresh response.' };
  }
  const body = payload as TokenEndpointBody;

  if (typeof body.access_token === 'string' && body.access_token.length > 0) {
    return { ok: true, body };
  }

  const error = typeof body.error === 'string' ? body.error : 'unknown_error';
  const message = describeError(body.error, body.error_description);
  // A dead refresh token forces reconnect; anything else is treated as a
  // (retryable) http error so we don't discard a still-valid credential.
  const kind = DEAD_REFRESH_ERRORS.has(error) ? 'invalid_grant' : 'http';
  return { ok: false, kind, message };
}

/** Coerce an unknown to a finite number, else a fallback. */
function numberOr(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Build a human-readable message from a GitHub OAuth error code. */
function describeError(error: unknown, description: unknown): string {
  const code = typeof error === 'string' ? error : 'unknown_error';
  if (typeof description === 'string' && description.length > 0) {
    return `${code}: ${description}`;
  }
  return code;
}

/** Extract a safe message from a thrown value (device flow carries no secret). */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
