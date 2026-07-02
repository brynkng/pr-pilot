/**
 * U3.1 GithubUserTokenProvider tests (refresh-aware credential store):
 *  - a valid, comfortably-unexpired device token is returned WITHOUT refreshing;
 *  - a near-expiry token triggers a refresh, returns the NEW access token, and
 *    persists the NEW bundle (refresh token + recomputed expiry);
 *  - SINGLE-FLIGHT: two concurrent getToken() calls that both need a refresh call
 *    the injected refresh EXACTLY once (refresh tokens are single-use);
 *  - an `invalid_grant` refresh CLEARS storage and returns undefined (reconnect);
 *  - a network/http refresh failure returns the STALE token and does NOT clear;
 *  - a PAT credential is returned as-is (never refreshed);
 *  - a legacy `github.pat` string is read as a pat credential (back-compat);
 *  - malformed stored JSON is treated as absent;
 *  - forceRefresh refreshes even a still-fresh token (client 401 recovery).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GithubUserTokenProvider,
  PAT_STORAGE_KEY,
  USER_TOKEN_STORAGE_KEY,
  type RefreshOutcome,
  type StoredCredential,
} from '../../../src/background/github/auth.js';
import { FakeStorageArea, installChromeStorage, uninstallChrome } from './helpers.js';

afterEach(() => uninstallChrome());

const CLIENT_ID = 'Iv1.testclient';
const NOW = 1_000_000_000_000; // fixed clock base (epoch ms)

/** Seed `area` with a device-flow credential JSON under the structured key. */
async function seedDeviceCredential(
  area: FakeStorageArea,
  credential: Partial<Extract<StoredCredential, { source: 'device-flow' }>> & { accessToken: string },
): Promise<void> {
  const full: Extract<StoredCredential, { source: 'device-flow' }> = {
    source: 'device-flow',
    tokenType: 'bearer',
    ...credential,
  };
  await area.set({ [USER_TOKEN_STORAGE_KEY]: JSON.stringify(full) });
}

/** Build a provider over `area` with an injected refresh + fixed clock. */
function makeProvider(
  area: FakeStorageArea,
  refresh: (clientId: string, refreshToken: string) => Promise<RefreshOutcome>,
  now: () => number = () => NOW,
): GithubUserTokenProvider {
  return new GithubUserTokenProvider({
    storage: area as unknown as chrome.storage.StorageArea,
    resolveClientId: async () => CLIENT_ID,
    refresh,
    now,
  });
}

describe('GithubUserTokenProvider.getToken', () => {
  it('returns a comfortably-unexpired device token without refreshing', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    await seedDeviceCredential(area, {
      accessToken: 'ghu_fresh',
      refreshToken: 'ghr_r',
      accessTokenExpiresAt: NOW + 3_600_000, // 1h out, well past the 60s skew
    });
    const refresh = vi.fn<(c: string, r: string) => Promise<RefreshOutcome>>();
    const provider = makeProvider(area, refresh);

    expect(await provider.getToken()).toBe('ghu_fresh');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes a near-expiry token, returns the new token, and persists the new bundle', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    await seedDeviceCredential(area, {
      accessToken: 'ghu_old',
      refreshToken: 'ghr_old',
      accessTokenExpiresAt: NOW + 10_000, // within the 60s skew → refresh
      refreshTokenExpiresAt: NOW + 15_897_600_000,
    });
    const refresh = vi.fn<(c: string, r: string) => Promise<RefreshOutcome>>().mockResolvedValue({
      ok: true,
      body: {
        access_token: 'ghu_new',
        token_type: 'bearer',
        refresh_token: 'ghr_new',
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
      },
    });
    const provider = makeProvider(area, refresh);

    expect(await provider.getToken()).toBe('ghu_new');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(CLIENT_ID, 'ghr_old');

    // The new bundle was persisted: rotated refresh token + recomputed expiry.
    const stored = JSON.parse(
      String((await area.get(USER_TOKEN_STORAGE_KEY))[USER_TOKEN_STORAGE_KEY]),
    ) as Extract<StoredCredential, { source: 'device-flow' }>;
    expect(stored.accessToken).toBe('ghu_new');
    expect(stored.refreshToken).toBe('ghr_new');
    expect(stored.accessTokenExpiresAt).toBe(NOW + 28800 * 1000);
    // The next read returns the new token straight from cache (no 2nd refresh).
    expect(await provider.getToken()).toBe('ghu_new');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('single-flight: two concurrent getToken() calls needing refresh refresh ONCE', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    await seedDeviceCredential(area, {
      accessToken: 'ghu_old',
      refreshToken: 'ghr_old',
      accessTokenExpiresAt: NOW + 5_000, // needs refresh
    });
    // A refresh that only resolves when we release it, so both callers overlap.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refresh = vi.fn<(c: string, r: string) => Promise<RefreshOutcome>>().mockImplementation(
      async () => {
        await gate;
        return {
          ok: true,
          body: { access_token: 'ghu_new', token_type: 'bearer', refresh_token: 'ghr_new', expires_in: 28800 },
        };
      },
    );
    const provider = makeProvider(area, refresh);

    const p1 = provider.getToken();
    const p2 = provider.getToken();
    release();
    const [a, b] = await Promise.all([p1, p2]);

    expect(a).toBe('ghu_new');
    expect(b).toBe('ghu_new');
    // CRITICAL: only one refresh happened despite two concurrent callers.
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('clears storage and returns undefined when refresh reports invalid_grant', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    await seedDeviceCredential(area, {
      accessToken: 'ghu_old',
      refreshToken: 'ghr_dead',
      accessTokenExpiresAt: NOW + 5_000,
    });
    const refresh = vi
      .fn<(c: string, r: string) => Promise<RefreshOutcome>>()
      .mockResolvedValue({ ok: false, kind: 'invalid_grant', message: 'bad_refresh_token' });
    const provider = makeProvider(area, refresh);

    expect(await provider.getToken()).toBeUndefined();
    // Credential (and any legacy key) wiped → forces a reconnect.
    expect((await area.get(USER_TOKEN_STORAGE_KEY))[USER_TOKEN_STORAGE_KEY]).toBeUndefined();
  });

  it('returns the STALE token and does NOT clear on a transient refresh failure', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    await seedDeviceCredential(area, {
      accessToken: 'ghu_stale',
      refreshToken: 'ghr_ok',
      accessTokenExpiresAt: NOW + 5_000,
    });
    const refresh = vi
      .fn<(c: string, r: string) => Promise<RefreshOutcome>>()
      .mockResolvedValue({ ok: false, kind: 'network', message: 'offline' });
    const provider = makeProvider(area, refresh);

    // Falls back to the existing token so the API path surfaces a normal error.
    expect(await provider.getToken()).toBe('ghu_stale');
    // Credential is preserved (a later request can retry the refresh).
    expect((await area.get(USER_TOKEN_STORAGE_KEY))[USER_TOKEN_STORAGE_KEY]).toBeDefined();
  });

  it('returns a PAT credential as-is (never refreshes)', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    await area.set({ [USER_TOKEN_STORAGE_KEY]: JSON.stringify({ source: 'pat', accessToken: 'github_pat_x' }) });
    const refresh = vi.fn<(c: string, r: string) => Promise<RefreshOutcome>>();
    const provider = makeProvider(area, refresh);

    expect(await provider.getToken()).toBe('github_pat_x');
    expect(await provider.getToken({ forceRefresh: true })).toBe('github_pat_x');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('reads a legacy github.pat string as a pat credential (back-compat)', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    await area.set({ [PAT_STORAGE_KEY]: '  github_pat_legacy  ' });
    const provider = makeProvider(area, vi.fn());

    expect(await provider.getToken()).toBe('github_pat_legacy');
  });

  it('treats malformed stored JSON as absent (no credential)', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    await area.set({ [USER_TOKEN_STORAGE_KEY]: '{ not valid json' });
    const provider = makeProvider(area, vi.fn());

    expect(await provider.getToken()).toBeUndefined();
  });

  it('forceRefresh refreshes even a still-fresh token (client 401 recovery)', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    await seedDeviceCredential(area, {
      accessToken: 'ghu_fresh',
      refreshToken: 'ghr_r',
      accessTokenExpiresAt: NOW + 3_600_000, // fresh — normally no refresh
    });
    const refresh = vi.fn<(c: string, r: string) => Promise<RefreshOutcome>>().mockResolvedValue({
      ok: true,
      body: { access_token: 'ghu_forced', token_type: 'bearer', refresh_token: 'ghr_r2', expires_in: 28800 },
    });
    const provider = makeProvider(area, refresh);

    expect(await provider.getToken({ forceRefresh: true })).toBe('ghu_forced');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('returns undefined when nothing is stored', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = makeProvider(area, vi.fn());
    expect(await provider.getToken()).toBeUndefined();
  });
});

describe('GithubUserTokenProvider.persistTokenResponse', () => {
  it('omits expiry fields for an expiry-disabled app (non-expiring token)', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = makeProvider(area, vi.fn());

    // No expires_in / refresh_token_expires_in → treated as non-expiring.
    await provider.persistTokenResponse({ access_token: 'ghu_noexpiry', token_type: 'bearer' }, NOW);

    const stored = JSON.parse(
      String((await area.get(USER_TOKEN_STORAGE_KEY))[USER_TOKEN_STORAGE_KEY]),
    ) as Extract<StoredCredential, { source: 'device-flow' }>;
    expect(stored.accessTokenExpiresAt).toBeUndefined();
    expect(stored.refreshTokenExpiresAt).toBeUndefined();
    // A non-expiring token is returned as-is without any refresh wiring.
    expect(await provider.getToken()).toBe('ghu_noexpiry');
  });
});
