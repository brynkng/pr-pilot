/**
 * U3 — GitHub REST client (service worker).
 *
 * An authenticated `fetch` wrapper for `api.github.com` (KTD2, U3) providing:
 *  - bounded concurrency (a pool of ~6) so we never approach GitHub's
 *    100-concurrent secondary limit;
 *  - a per-request `AbortController` with a timeout under the MV3 service
 *    worker's 30s fetch cap, so a slow/large fetch aborts cleanly;
 *  - backoff that honors `Retry-After` and the `x-ratelimit-*` reset window on
 *    403/429 (primary + secondary rate limits), then retries;
 *  - **scrubbing of the Authorization header/token value from every thrown
 *    error and any log string** — the credential must never leak (KTD2, Risks:
 *    token exposure).
 *
 * All GitHub API access in the extension routes through here (content scripts
 * cannot fetch `api.github.com` cross-origin — KTD1), so this is the single
 * choke point for auth, limits, and scrubbing.
 */

import type { TokenProvider } from './auth.js';

/** Base URL for the GitHub REST API. */
export const GITHUB_API_BASE = 'https://api.github.com';

/** GitHub REST API version header value (KTD "REST 2022-11-28"). */
export const GITHUB_API_VERSION = '2022-11-28';

/**
 * The placeholder substituted for any secret (token value / Authorization
 * header) found in an outgoing error or log string. Exported for tests.
 */
export const REDACTED = '[REDACTED]';

/** Options controlling the client's concurrency, timeout, and backoff. */
export interface GithubClientOptions {
  /** Max in-flight requests. GitHub's secondary limit is 100 concurrent; default 6. */
  maxConcurrency?: number;
  /** Per-request timeout in ms; must stay under the SW's 30s fetch cap. Default 25000. */
  timeoutMs?: number;
  /** Max retry attempts after the initial try (rate-limit / abort / network). Default 4. */
  maxRetries?: number;
  /** Base backoff in ms for exponential fallback when no server hint is present. Default 1000. */
  baseBackoffMs?: number;
  /** Ceiling for any single backoff wait in ms (caps honored server hints too). Default 60000. */
  maxBackoffMs?: number;
  /** Injectable sleep, for deterministic tests. Defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable clock (epoch ms), for deterministic rate-limit-reset math in tests. */
  now?: () => number;
  /** Injectable `fetch`, for tests. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

/** Per-call options for a single request. */
export interface RequestOptions {
  method?: string;
  /** Extra request headers (merged over the defaults; `Authorization` is set internally). */
  headers?: Record<string, string>;
  /** Overrides the default `Accept: application/vnd.github+json`. */
  accept?: string;
  /** Request body (already-serialized). */
  body?: string;
  /** Abort signal from the caller; combined with the internal timeout signal. */
  signal?: AbortSignal;
}

/**
 * An error thrown for a non-OK HTTP response after retries are exhausted (or
 * for a non-retryable status). Carries the status and a scrubbed body snippet.
 * Its `message` and all fields are guaranteed free of the token/Authorization.
 */
export class GithubApiError extends Error {
  readonly status: number;
  /** Scrubbed response body snippet (may be empty). */
  readonly bodySnippet: string;

  constructor(status: number, scrubbedMessage: string, bodySnippet: string) {
    super(scrubbedMessage);
    this.name = 'GithubApiError';
    this.status = status;
    this.bodySnippet = bodySnippet;
  }
}

/**
 * True when `err` is a GitHub "the app isn't installed on this repo" failure
 * (U3.1 install-gating). A user-to-server token can only reach repos where the
 * GitHub App is installed AND the user has access; a missing installation
 * surfaces as **403 with body message "Resource not accessible by integration"**.
 * Pure + exported so the SW and content overlay can render an actionable
 * "install the app" state instead of a generic error. The body snippet is
 * already scrubbed, so matching it leaks nothing.
 */
export function isAppNotInstalledError(err: unknown): boolean {
  return (
    err instanceof GithubApiError &&
    err.status === 403 &&
    /not accessible by integration/i.test(err.bodySnippet)
  );
}

/**
 * True when `err` is a GitHub **404 Not Found**. For a GitHub App user-to-server
 * token this is the *other* face of "no access": GitHub returns 404 (not 403) for
 * a repo/PR the app's installation does not cover, to avoid leaking existence. On
 * the initial PR fetch — where the user is literally viewing the PR in the
 * browser — a 404 therefore means the app is not installed on (or not granted
 * access to) this repository, so the caller can render the same actionable
 * install-gating state rather than a bare "Not Found".
 */
export function isNotFoundError(err: unknown): boolean {
  return err instanceof GithubApiError && err.status === 404;
}

const DEFAULTS = {
  maxConcurrency: 6,
  timeoutMs: 25_000,
  maxRetries: 4,
  baseBackoffMs: 1_000,
  maxBackoffMs: 60_000,
} as const;

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Build a scrubber that removes a specific token value AND any Authorization
 * header rendering from an arbitrary string. Safe to call with `undefined`
 * token (only the generic Authorization pattern is scrubbed then).
 *
 * Exported for tests and for callers that log request context.
 */
export function makeScrubber(token: string | undefined): (text: string) => string {
  // Escape regex metacharacters in the (opaque) token value.
  const escaped = token ? token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : undefined;
  return (text: string): string => {
    let out = text;
    // Redact `Authorization: Bearer <anything>` / `token <anything>` renderings,
    // regardless of the concrete secret, so even an unexpected header shape is caught.
    out = out.replace(/(authorization"?\s*[:=]\s*"?)(bearer|token)\s+[^\s"'\\]+/gi, `$1$2 ${REDACTED}`);
    // Redact a `Bearer`/`token` prefix followed by ANY GitHub token rendering:
    // classic/user/refresh/server/app tokens (`gh?_…`) and fine-grained PATs
    // (`github_pat_…`). Covers ghp_/gho_/ghu_/ghr_/ghs_/gha_ in one pattern.
    out = out.replace(
      /\b(bearer|token)\s+(gh[a-z]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)/gi,
      `$1 ${REDACTED}`,
    );
    // Redact the exact token value wherever it appears verbatim.
    if (escaped) out = out.replace(new RegExp(escaped, 'g'), REDACTED);
    return out;
  };
}

/** A tiny FIFO semaphore bounding the number of concurrently-running tasks. */
class Semaphore {
  #available: number;
  readonly #waiters: Array<() => void> = [];

  constructor(permits: number) {
    this.#available = Math.max(1, permits);
  }

  async acquire(): Promise<void> {
    if (this.#available > 0) {
      this.#available -= 1;
      return;
    }
    await new Promise<void>((resolve) => this.#waiters.push(resolve));
  }

  release(): void {
    const next = this.#waiters.shift();
    if (next) {
      next();
    } else {
      this.#available += 1;
    }
  }
}

/** Parse `Retry-After` (delta-seconds or HTTP-date) into ms, relative to `nowMs`. */
function parseRetryAfterMs(value: string | null, nowMs: number): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(value);
  return Number.isNaN(dateMs) ? undefined : Math.max(0, dateMs - nowMs);
}

/**
 * Compute the backoff (ms) for a rate-limited response, preferring server hints:
 *  1. `Retry-After` (seconds or date);
 *  2. when `x-ratelimit-remaining: 0`, wait until `x-ratelimit-reset` (epoch s);
 *  3. otherwise exponential backoff from `baseBackoffMs`.
 * The result is clamped to `[0, maxBackoffMs]`.
 */
export function computeRateLimitBackoffMs(
  headers: Headers,
  attempt: number,
  nowMs: number,
  baseBackoffMs: number,
  maxBackoffMs: number,
): number {
  const retryAfter = parseRetryAfterMs(headers.get('retry-after'), nowMs);
  if (retryAfter !== undefined) return Math.min(retryAfter, maxBackoffMs);

  const remaining = headers.get('x-ratelimit-remaining');
  const reset = headers.get('x-ratelimit-reset');
  if (remaining !== null && Number(remaining) === 0 && reset !== null) {
    const resetMs = Number(reset) * 1000;
    if (Number.isFinite(resetMs)) return Math.min(Math.max(0, resetMs - nowMs), maxBackoffMs);
  }

  const backoff = baseBackoffMs * 2 ** attempt;
  return Math.min(backoff, maxBackoffMs);
}

/** True for statuses whose rate-limit semantics warrant a backoff + retry. */
function isRateLimited(status: number): boolean {
  return status === 429 || status === 403;
}

/**
 * The authenticated GitHub REST client. One instance is shared across all
 * pull/review calls so the concurrency pool is global (KTD "100 concurrent").
 */
export class GithubClient {
  readonly #tokens: TokenProvider;
  readonly #semaphore: Semaphore;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #baseBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #fetch: typeof fetch;

  constructor(tokens: TokenProvider, options: GithubClientOptions = {}) {
    this.#tokens = tokens;
    this.#semaphore = new Semaphore(options.maxConcurrency ?? DEFAULTS.maxConcurrency);
    this.#timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
    this.#maxRetries = options.maxRetries ?? DEFAULTS.maxRetries;
    this.#baseBackoffMs = options.baseBackoffMs ?? DEFAULTS.baseBackoffMs;
    this.#maxBackoffMs = options.maxBackoffMs ?? DEFAULTS.maxBackoffMs;
    this.#sleep = options.sleep ?? realSleep;
    this.#now = options.now ?? Date.now;
    this.#fetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * Perform a request against a GitHub API path (e.g. `/repos/o/r/pulls/1`) or
   * an absolute `api.github.com` URL. Returns the raw {@link Response} on 2xx
   * (the caller decodes JSON or text). Retries rate-limited responses, aborts
   * on timeout and retries, and throws a scrubbed {@link GithubApiError} on a
   * non-retryable/retries-exhausted non-OK response.
   *
   * ONE-SHOT 401 refresh-retry (U3.1): a user-to-server token can be invalidated
   * server-side before its recorded expiry (early invalidation / clock skew). If
   * a request that CARRIED a token comes back 401, we ask the token provider for a
   * forced refresh and — if that yields a *different* token — rebuild the
   * `Authorization` header and retry the request exactly once. This is distinct
   * from (and wraps) the rate-limit retry loop, and cannot loop more than once.
   */
  async request(path: string, options: RequestOptions = {}): Promise<Response> {
    const url = path.startsWith('http') ? path : `${GITHUB_API_BASE}${path}`;
    await this.#semaphore.acquire();
    try {
      const token = await this.#tokens.getToken();
      let scrub = makeScrubber(token);
      const headers = this.#buildHeaders(options, token);

      try {
        return await this.#requestWithRetries(url, headers, options, scrub);
      } catch (err) {
        // Only a 401 on a request that HAD a token is eligible for a refresh-retry.
        if (!(err instanceof GithubApiError) || err.status !== 401 || token === undefined) {
          throw err;
        }
        const refreshed = await this.#tokens.getToken({ forceRefresh: true });
        // No new token, or the same token came back → nothing more to try.
        if (refreshed === undefined || refreshed === token) throw err;

        scrub = makeScrubber(refreshed);
        const retryHeaders = this.#buildHeaders(options, refreshed);
        return await this.#requestWithRetries(url, retryHeaders, options, scrub);
      }
    } finally {
      this.#semaphore.release();
    }
  }

  /** Build the request headers, setting `Authorization` only when a token exists. */
  #buildHeaders(options: RequestOptions, token: string | undefined): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: options.accept ?? 'application/vnd.github+json',
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
      ...options.headers,
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    return headers;
  }

  /** Convenience: request a path and decode a JSON body of type `T`. */
  async requestJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.request(path, options);
    return (await response.json()) as T;
  }

  /** Convenience: request a path and decode a text body. */
  async requestText(path: string, options: RequestOptions = {}): Promise<string> {
    const response = await this.request(path, options);
    return await response.text();
  }

  async #requestWithRetries(
    url: string,
    headers: Record<string, string>,
    options: RequestOptions,
    scrub: (text: string) => string,
  ): Promise<Response> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.#maxRetries; attempt += 1) {
      const controller = new AbortController();
      const onCallerAbort = (): void => controller.abort();
      if (options.signal) {
        if (options.signal.aborted) controller.abort();
        else options.signal.addEventListener('abort', onCallerAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(), this.#timeoutMs);

      let response: Response;
      try {
        const init: RequestInit = { method: options.method ?? 'GET', headers, signal: controller.signal };
        if (options.body !== undefined) init.body = options.body;
        response = await this.#fetch(url, init);
      } catch (err) {
        // AbortError (timeout or caller abort) and network failures are retryable.
        lastError = err;
        clearTimeout(timer);
        if (options.signal) options.signal.removeEventListener('abort', onCallerAbort);
        // A caller-initiated abort must NOT be retried — surface it immediately.
        if (options.signal?.aborted) throw this.#scrubError(err, scrub);
        if (attempt < this.#maxRetries) {
          await this.#sleep(this.#backoff(attempt));
          continue;
        }
        throw this.#scrubError(err, scrub);
      } finally {
        clearTimeout(timer);
        if (options.signal) options.signal.removeEventListener('abort', onCallerAbort);
      }

      if (response.ok) return response;

      if (isRateLimited(response.status) && attempt < this.#maxRetries) {
        const waitMs = computeRateLimitBackoffMs(
          response.headers,
          attempt,
          this.#now(),
          this.#baseBackoffMs,
          this.#maxBackoffMs,
        );
        await this.#sleep(waitMs);
        continue;
      }

      // Non-retryable, or retries exhausted: throw a scrubbed error.
      throw await this.#httpError(response, scrub);
    }

    // Unreachable in practice (loop either returns or throws), but satisfies the
    // type checker and guards against a mis-set maxRetries.
    throw this.#scrubError(lastError ?? new Error('request failed'), scrub);
  }

  #backoff(attempt: number): number {
    return Math.min(this.#baseBackoffMs * 2 ** attempt, this.#maxBackoffMs);
  }

  /** Build a scrubbed {@link GithubApiError} from a non-OK response. */
  async #httpError(response: Response, scrub: (text: string) => string): Promise<GithubApiError> {
    let body = '';
    try {
      body = await response.text();
    } catch {
      body = '';
    }
    const snippet = scrub(body).slice(0, 500);
    // Omit the body from the surfaced message when it is an opaque HTML error
    // page (e.g. GitHub's 5xx "unicorn" page) — dumping markup is noise. JSON/
    // text bodies carry GitHub's useful `message`, so keep them (scrubbed). Add
    // a retry hint for 5xx, which are transient server-side failures.
    const isHtml = /^\s*<(?:!doctype|html)/i.test(body);
    const includeBody = !isHtml && body.trim().length > 0;
    const hint = response.status >= 500 ? ' (temporary GitHub server error — reload to retry)' : '';
    const message = scrub(
      `GitHub API ${response.status} ${response.statusText}${includeBody ? `: ${body}` : ''}${hint}`,
    ).slice(0, 600);
    return new GithubApiError(response.status, message, snippet);
  }

  /** Scrub an arbitrary thrown value into an Error with no secret in it. */
  #scrubError(err: unknown, scrub: (text: string) => string): Error {
    const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    const scrubbed = new Error(scrub(raw));
    scrubbed.name = err instanceof Error ? err.name : 'Error';
    return scrubbed;
  }
}
