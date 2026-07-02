/**
 * U3 client tests (plan §U3 test scenarios — error + rate-limit paths required):
 *  - a 403/429 with `retry-after` backs off (honoring the header) then succeeds;
 *  - a fetch exceeding the timeout aborts (AbortController) and is retried;
 *  - an injected 401 error surfaces with the token / Authorization value SCRUBBED;
 *  - bounded concurrency never exceeds the configured pool size;
 *  - a caller-initiated abort is surfaced immediately (not retried).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  computeRateLimitBackoffMs,
  GithubApiError,
  GithubClient,
  makeScrubber,
  REDACTED,
} from '../../../src/background/github/client.js';
import type { TokenProvider } from '../../../src/background/github/auth.js';
import { jsonResponse, recordingSleep, textResponse } from './helpers.js';

const TOKEN = 'ghp_superSecretTokenValue123';
const staticTokens = (token: string | undefined): TokenProvider => ({
  getToken: async () => token,
});

describe('makeScrubber', () => {
  it('redacts the exact token value and any Authorization rendering', () => {
    const scrub = makeScrubber(TOKEN);
    expect(scrub(`boom Authorization: Bearer ${TOKEN} tail`)).not.toContain(TOKEN);
    expect(scrub(`headers {"authorization":"Bearer ${TOKEN}"}`)).toContain(REDACTED);
    // Verbatim token elsewhere is scrubbed too.
    expect(scrub(`the token was ${TOKEN}`)).toBe(`the token was ${REDACTED}`);
  });

  it('redacts a Bearer/token pattern even without knowing the value', () => {
    const scrub = makeScrubber(undefined);
    expect(scrub('Authorization: token ghp_abcDEF123')).toContain(REDACTED);
  });

  it('redacts ALL GitHub token renderings: ghu_, ghr_, and github_pat_', () => {
    const scrub = makeScrubber(undefined);
    // user-to-server access token
    expect(scrub('Authorization: Bearer ghu_userToServer123')).not.toContain('ghu_userToServer123');
    expect(scrub('Authorization: Bearer ghu_userToServer123')).toContain(REDACTED);
    // refresh token (must never leak in a log/error either)
    expect(scrub('sent token ghr_refreshTokenABC')).toContain(REDACTED);
    expect(scrub('sent token ghr_refreshTokenABC')).not.toContain('ghr_refreshTokenABC');
    // fine-grained PAT
    expect(scrub('bearer github_pat_11ABCDEfghijkl')).toContain(REDACTED);
    expect(scrub('bearer github_pat_11ABCDEfghijkl')).not.toContain('github_pat_11ABCDEfghijkl');
  });
});

describe('computeRateLimitBackoffMs', () => {
  it('prefers Retry-After seconds', () => {
    const h = new Headers({ 'retry-after': '3' });
    expect(computeRateLimitBackoffMs(h, 0, 0, 1000, 60000)).toBe(3000);
  });
  it('falls back to x-ratelimit-reset when remaining is 0', () => {
    const now = 1_000_000;
    const h = new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 5) });
    expect(computeRateLimitBackoffMs(h, 0, now, 1000, 60000)).toBe(5000);
  });
  it('uses exponential backoff with no server hint, clamped to max', () => {
    const h = new Headers();
    expect(computeRateLimitBackoffMs(h, 2, 0, 1000, 60000)).toBe(4000);
    expect(computeRateLimitBackoffMs(h, 20, 0, 1000, 60000)).toBe(60000);
  });
});

describe('GithubClient rate-limit backoff', () => {
  it('backs off on a 403 with Retry-After, then succeeds', async () => {
    const { sleep, waits } = recordingSleep();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('{"message":"rate limited"}', {
          status: 403,
          headers: { 'retry-after': '2' },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const client = new GithubClient(staticTokens(TOKEN), { sleep, fetchImpl, now: () => 0 });
    const result = await client.requestJson<{ ok: boolean }>('/repos/o/r/pulls/1');

    expect(result).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([2000]); // honored Retry-After
  });

  it('backs off on a 429 honoring x-ratelimit-reset, then succeeds', async () => {
    const { sleep, waits } = recordingSleep();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('{}', {
          status: 429,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '10' },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ done: 1 }));

    const client = new GithubClient(staticTokens(TOKEN), { sleep, fetchImpl, now: () => 5000 });
    await client.requestJson('/x');
    expect(waits).toEqual([5000]); // reset(10s) - now(5s)
  });
});

describe('GithubClient timeout + abort', () => {
  it('aborts a request that exceeds the timeout and retries', async () => {
    const { sleep } = recordingSleep();
    let call = 0;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      call += 1;
      const signal = (init as RequestInit).signal as AbortSignal;
      if (call === 1) {
        // Simulate a slow fetch: reject only once the timeout aborts the signal.
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted.');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return Promise.resolve(jsonResponse({ recovered: true }));
    });

    const client = new GithubClient(staticTokens(TOKEN), {
      sleep,
      fetchImpl,
      timeoutMs: 5, // tiny timeout so the first attempt aborts quickly
    });
    const result = await client.requestJson<{ recovered: boolean }>('/slow');
    expect(result).toEqual({ recovered: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('surfaces a caller-initiated abort immediately (no retry)', async () => {
    // Caller aborts before the request is even issued.
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      const signal = (init as RequestInit).signal as AbortSignal;
      const reject = (rej: (e: Error) => void): void => {
        const err = new Error('aborted by caller');
        err.name = 'AbortError';
        rej(err);
      };
      // Reject synchronously if already aborted; otherwise on the abort event.
      return new Promise<Response>((_resolve, rej) => {
        if (signal.aborted) reject(rej);
        else signal.addEventListener('abort', () => reject(rej), { once: true });
      });
    });
    const client = new GithubClient(staticTokens(TOKEN), { fetchImpl, maxRetries: 3 });
    await expect(client.request('/x', { signal: controller.signal })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1); // not retried
  });
});

describe('GithubClient error scrubbing', () => {
  it('scrubs the token from a thrown 401 error and its body snippet', async () => {
    // A hostile response body that echoes the Authorization header back.
    const body = `{"message":"Bad credentials","seen":"Bearer ${TOKEN}"}`;
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(body, { status: 401, statusText: 'Unauthorized' }),
    );
    const client = new GithubClient(staticTokens(TOKEN), { fetchImpl, maxRetries: 0 });

    let thrown: unknown;
    try {
      await client.request('/repos/o/r/pulls/1');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(GithubApiError);
    const apiError = thrown as GithubApiError;
    expect(apiError.status).toBe(401);
    // The token value must appear NOWHERE in the surfaced error.
    expect(apiError.message).not.toContain(TOKEN);
    expect(apiError.bodySnippet).not.toContain(TOKEN);
    expect(apiError.message).toContain(REDACTED);
  });

  it('scrubs the token from a network/abort error message', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(
      // A network error that (pathologically) contains the token.
      new Error(`connect ECONNREFUSED while sending Bearer ${TOKEN}`),
    );
    const { sleep } = recordingSleep();
    const client = new GithubClient(staticTokens(TOKEN), { fetchImpl, maxRetries: 1, sleep });
    let thrown: unknown;
    try {
      await client.request('/x');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toContain(TOKEN);
    expect((thrown as Error).message).toContain(REDACTED);
  });
});

describe('GithubClient concurrency bound', () => {
  it('never exceeds the configured pool size', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return jsonResponse({ ok: true });
    });
    const client = new GithubClient(staticTokens(TOKEN), { fetchImpl, maxConcurrency: 3 });
    await Promise.all(Array.from({ length: 12 }, (_v, i) => client.request(`/p/${i}`)));
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(fetchImpl).toHaveBeenCalledTimes(12);
  });
});

describe('GithubClient auth header', () => {
  it('sends Bearer + API version, and omits Authorization when no token', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}));
    const withToken = new GithubClient(staticTokens('ghp_abc'), { fetchImpl });
    await withToken.request('/a');
    const headers1 = (fetchImpl.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(headers1['Authorization']).toBe('Bearer ghp_abc');
    expect(headers1['X-GitHub-Api-Version']).toBe('2022-11-28');
    expect(headers1['Accept']).toBe('application/vnd.github+json');

    fetchImpl.mockClear();
    const noToken = new GithubClient(staticTokens(undefined), { fetchImpl });
    await noToken.request('/b', { accept: 'application/vnd.github.diff' });
    const headers2 = (fetchImpl.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(headers2['Authorization']).toBeUndefined();
    expect(headers2['Accept']).toBe('application/vnd.github.diff');
  });

  it('requestText returns the body text', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(textResponse('diff --git a b'));
    const client = new GithubClient(staticTokens(TOKEN), { fetchImpl });
    expect(await client.requestText('/d')).toBe('diff --git a b');
  });
});

describe('GithubClient one-shot 401 refresh-retry', () => {
  /** A provider whose forced refresh yields a different token exactly once. */
  function refreshingTokens(initial: string, refreshed: string): TokenProvider & { calls: boolean[] } {
    const calls: boolean[] = [];
    return {
      calls,
      getToken: async (opts) => {
        calls.push(opts?.forceRefresh === true);
        return opts?.forceRefresh ? refreshed : initial;
      },
    };
  }

  it('refreshes once on 401 and retries with the new token, returning 200', async () => {
    const tokens = refreshingTokens('ghu_stale', 'ghu_fresh');
    const fetchImpl = vi
      .fn<typeof fetch>()
      // First attempt (stale token) → 401.
      .mockResolvedValueOnce(new Response('{"message":"Bad credentials"}', { status: 401 }))
      // Retry (fresh token) → 200.
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const client = new GithubClient(tokens, { fetchImpl, maxRetries: 0 });
    const result = await client.requestJson<{ ok: boolean }>('/repos/o/r/pulls/1');

    expect(result).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // Exactly one forced refresh (the second getToken call).
    expect(tokens.calls).toEqual([false, true]);
    // The retry carried the refreshed bearer token.
    const retryHeaders = (fetchImpl.mock.calls[1]![1] as RequestInit).headers as Record<string, string>;
    expect(retryHeaders['Authorization']).toBe('Bearer ghu_fresh');
  });

  it('throws GithubApiError when the request stays 401 after the single refresh-retry', async () => {
    const tokens = refreshingTokens('ghu_stale', 'ghu_fresh');
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('{"message":"Bad credentials"}', { status: 401, statusText: 'Unauthorized' }));

    const client = new GithubClient(tokens, { fetchImpl, maxRetries: 0 });
    let thrown: unknown;
    try {
      await client.request('/x');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(GithubApiError);
    expect((thrown as GithubApiError).status).toBe(401);
    // Initial attempt + one retry only — the retry does NOT loop again.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(tokens.calls).toEqual([false, true]);
  });

  it('does NOT attempt a refresh-retry when no token was present', async () => {
    let forcedRefreshes = 0;
    const tokens: TokenProvider = {
      getToken: async (opts) => {
        if (opts?.forceRefresh) forcedRefreshes += 1;
        return undefined; // never authenticated
      },
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('{"message":"Requires authentication"}', { status: 401 }));

    const client = new GithubClient(tokens, { fetchImpl, maxRetries: 0 });
    await expect(client.request('/x')).rejects.toBeInstanceOf(GithubApiError);
    // No token → nothing to refresh; only the single initial attempt.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(forcedRefreshes).toBe(0);
  });

  it('does NOT retry when the forced refresh returns the same token', async () => {
    let calls = 0;
    const tokens: TokenProvider = {
      getToken: async () => {
        calls += 1;
        return 'ghu_same'; // refresh yields no new token
      },
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('{"message":"Bad credentials"}', { status: 401 }));

    const client = new GithubClient(tokens, { fetchImpl, maxRetries: 0 });
    await expect(client.request('/x')).rejects.toBeInstanceOf(GithubApiError);
    // Same token back → no point retrying: one attempt only.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2); // initial getToken + one forced getToken
  });
});
