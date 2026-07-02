/**
 * GitHub App Device Flow tests (secret-less sign-in):
 *  - requestDeviceCode returns user_code / verification_uri / interval and sends
 *    NO scope (GitHub Apps ignore it);
 *  - pollForAccessToken returns `authorization_pending` then `access_token`, and
 *    PERSISTS the bundle at TRUSTED_CONTEXTS so a GithubUserTokenProvider.getToken()
 *    reads it (the reader "just works" after connecting);
 *  - `slow_down` increases the poll interval by 5s;
 *  - `expired_token` / `access_denied` surface as typed failures (no throw);
 *  - polling respects an AbortSignal and the expiry deadline;
 *  - refreshUserToken exchanges a refresh token and maps a dead one to invalid_grant;
 *  - device-flow HTTP is fully mocked (no network);
 *  - a missing client id is reported without a request.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACCESS_TOKEN_URL,
  DEVICE_CODE_URL,
  pollForAccessToken,
  refreshUserToken,
  requestDeviceCode,
} from '../../../src/background/github/device-flow.js';
import { GithubUserTokenProvider, TOKEN_ACCESS_LEVEL } from '../../../src/background/github/auth.js';
import { FakeStorageArea, installChromeStorage, jsonResponse, uninstallChrome } from './helpers.js';

afterEach(() => {
  uninstallChrome();
  vi.restoreAllMocks();
});

const CLIENT_ID = 'Iv1.testclientid';
const DEVICE_CODE = 'dev-code-abc123';

/** A no-op sleep that records requested waits (ms) for deterministic assertions. */
function recordingSleep(): { sleep: (ms: number) => Promise<void>; waits: number[] } {
  const waits: number[] = [];
  return { sleep: async (ms: number) => void waits.push(ms), waits };
}

/** Build a fresh GithubUserTokenProvider over `area` (no refresh needed here). */
function providerOver(area: FakeStorageArea, now: () => number = () => 0): GithubUserTokenProvider {
  return new GithubUserTokenProvider({
    storage: area as unknown as chrome.storage.StorageArea,
    now,
  });
}

describe('requestDeviceCode', () => {
  it('posts client_id with NO scope (GitHub Apps ignore it) and returns the codes/URIs/interval', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        device_code: DEVICE_CODE,
        user_code: 'WDJB-MJHT',
        verification_uri: 'https://github.com/login/device',
        verification_uri_complete: 'https://github.com/login/device?user_code=WDJB-MJHT',
        expires_in: 900,
        interval: 5,
      }),
    );

    const result = await requestDeviceCode(CLIENT_ID, { fetchImpl });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.userCode).toBe('WDJB-MJHT');
      expect(result.data.verificationUri).toBe('https://github.com/login/device');
      expect(result.data.verificationUriComplete).toContain('user_code=WDJB-MJHT');
      expect(result.data.interval).toBe(5);
      expect(result.data.expiresIn).toBe(900);
      // device_code is returned to the SW (for polling) but is not user-facing.
      expect(result.data.deviceCode).toBe(DEVICE_CODE);
    }

    // Sent to the device-code endpoint with Accept: application/json and NO scope key.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(DEVICE_CODE_URL);
    expect((init?.headers as Record<string, string>)['Accept']).toBe('application/json');
    const body = JSON.parse(String(init?.body)) as Record<string, string>;
    expect(body['client_id']).toBe(CLIENT_ID);
    expect('scope' in body).toBe(false);
    // Never carries an Authorization header (device flow is unauthenticated).
    expect((init?.headers as Record<string, string>)['Authorization']).toBeUndefined();
  });

  it('reports a missing client id WITHOUT making a request', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await requestDeviceCode('   ', { fetchImpl });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('no_client_id');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('surfaces a GitHub error object as a typed http failure', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'device_flow_disabled' }));
    const result = await requestDeviceCode(CLIENT_ID, { fetchImpl });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('http');
      expect(result.message).toContain('device_flow_disabled');
    }
  });
});

describe('pollForAccessToken', () => {
  it('polls authorization_pending then persists the access_token so getToken() reads it', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = providerOver(area);
    const { sleep, waits } = recordingSleep();

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'authorization_pending' }))
      .mockResolvedValueOnce(
        jsonResponse({ access_token: 'gho_deviceFlowToken', token_type: 'bearer', scope: 'repo' }),
      );

    const result = await pollForAccessToken(
      CLIENT_ID,
      DEVICE_CODE,
      5,
      900,
      provider,
      {},
      { fetchImpl, sleep, now: () => 0 },
    );

    expect(result.status).toBe('connected');
    if (result.status === 'connected') expect(result.tokenType).toBe('bearer');
    // Waited the interval once between the pending poll and the success poll.
    expect(waits).toEqual([5000]);
    // The token converges on the SAME store the reader's TokenProvider reads,
    // pinned trusted-only — so the reader "just works" after connecting.
    expect(await provider.getToken()).toBe('gho_deviceFlowToken');
    expect(area.accessLevel).toBe(TOKEN_ACCESS_LEVEL);

    // The token endpoint received the device_code grant.
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(ACCESS_TOKEN_URL);
    const body = JSON.parse(String(init?.body)) as Record<string, string>;
    expect(body['device_code']).toBe(DEVICE_CODE);
    expect(body['grant_type']).toBe('urn:ietf:params:oauth:grant-type:device_code');
  });

  it('increases the interval by 5s on slow_down', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = providerOver(area);
    const { sleep, waits } = recordingSleep();

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'slow_down' }))
      .mockResolvedValueOnce(jsonResponse({ error: 'authorization_pending' }))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'gho_afterSlowDown' }));

    const result = await pollForAccessToken(
      CLIENT_ID,
      DEVICE_CODE,
      5,
      900,
      provider,
      {},
      { fetchImpl, sleep, now: () => 0 },
    );

    expect(result.status).toBe('connected');
    // First wait bumped to 10s (5 + 5) by slow_down; the subsequent pending wait
    // stays at the increased interval (10s).
    expect(waits).toEqual([10000, 10000]);
    expect(await provider.getToken()).toBe('gho_afterSlowDown');
  });

  it('surfaces access_denied as a typed failure (no throw, no token)', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = providerOver(area);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'access_denied' }));

    const result = await pollForAccessToken(
      CLIENT_ID,
      DEVICE_CODE,
      5,
      900,
      provider,
      {},
      { fetchImpl, now: () => 0 },
    );

    expect(result.status).toBe('denied');
    expect(await provider.getToken()).toBeUndefined();
  });

  it('surfaces expired_token as a typed failure', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = providerOver(area);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'expired_token' }));

    const result = await pollForAccessToken(
      CLIENT_ID,
      DEVICE_CODE,
      5,
      900,
      provider,
      {},
      { fetchImpl, now: () => 0 },
    );

    expect(result.status).toBe('expired');
  });

  it('stops with `expired` once the expiry window elapses', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = providerOver(area);
    // now advances 6s per read; with expiresIn=5s the deadline is already passed
    // on the first loop check → no fetch at all.
    let t = 0;
    const now = (): number => (t += 6000);
    const fetchImpl = vi.fn<typeof fetch>();

    const result = await pollForAccessToken(
      CLIENT_ID,
      DEVICE_CODE,
      5,
      5,
      provider,
      {},
      { fetchImpl, now },
    );

    expect(result.status).toBe('expired');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('resolves `aborted` when the caller signal fires', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = providerOver(area);
    const controller = new AbortController();
    controller.abort(); // already aborted before the first loop check
    const fetchImpl = vi.fn<typeof fetch>();

    const result = await pollForAccessToken(
      CLIENT_ID,
      DEVICE_CODE,
      5,
      900,
      provider,
      { signal: controller.signal },
      { fetchImpl, now: () => 0 },
    );

    expect(result.status).toBe('aborted');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('invokes onPending while authorization is pending', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = providerOver(area);
    const { sleep } = recordingSleep();
    const pending: Array<{ intervalMs: number; slowDown: boolean }> = [];

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'authorization_pending' }))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'gho_x' }));

    await pollForAccessToken(
      CLIENT_ID,
      DEVICE_CODE,
      5,
      900,
      provider,
      { onPending: (info) => void pending.push(info) },
      { fetchImpl, sleep, now: () => 0 },
    );

    expect(pending).toEqual([{ intervalMs: 5000, slowDown: false }]);
  });

  it('persists the FULL token bundle (refresh + expiries) via persistTokenResponse with the injected now', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    // Spy the persist seam to capture exactly what the poll forwards.
    const persistTokenResponse = vi.fn<GithubUserTokenProvider['persistTokenResponse']>(
      async () => {},
    );
    const provider = { persistTokenResponse } as unknown as Pick<
      GithubUserTokenProvider,
      'persistTokenResponse'
    >;

    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        access_token: 'ghu_userToServerToken',
        token_type: 'bearer',
        refresh_token: 'ghr_refreshToken',
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
      }),
    );

    const result = await pollForAccessToken(CLIENT_ID, DEVICE_CODE, 5, 900, provider, {}, {
      fetchImpl,
      now: () => 1_000_000,
    });

    expect(result.status).toBe('connected');
    // Called once with the full body and the injected `now` as the expiry base.
    expect(persistTokenResponse).toHaveBeenCalledTimes(1);
    const [body, nowMs] = persistTokenResponse.mock.calls[0]!;
    expect(nowMs).toBe(1_000_000);
    expect(body.access_token).toBe('ghu_userToServerToken');
    expect(body.refresh_token).toBe('ghr_refreshToken');
    expect(body.expires_in).toBe(28800);
    expect(body.refresh_token_expires_in).toBe(15897600);
  });
});

describe('refreshUserToken', () => {
  it('exchanges a refresh token (no secret) and returns the new bundle', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        access_token: 'ghu_newAccess',
        token_type: 'bearer',
        refresh_token: 'ghr_newRefresh',
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
      }),
    );

    const result = await refreshUserToken(CLIENT_ID, 'ghr_oldRefresh', { fetchImpl });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.body.access_token).toBe('ghu_newAccess');
      expect(result.body.refresh_token).toBe('ghr_newRefresh');
    }

    // POSTed to the token endpoint with the refresh_token grant and NO client secret.
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(ACCESS_TOKEN_URL);
    const body = JSON.parse(String(init?.body)) as Record<string, string>;
    expect(body['client_id']).toBe(CLIENT_ID);
    expect(body['grant_type']).toBe('refresh_token');
    expect(body['refresh_token']).toBe('ghr_oldRefresh');
    expect('client_secret' in body).toBe(false);
  });

  it('maps a dead refresh token (bad_refresh_token) to invalid_grant', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'bad_refresh_token' }));

    const result = await refreshUserToken(CLIENT_ID, 'ghr_dead', { fetchImpl });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe('invalid_grant');
  });

  it('maps a transient network failure to kind:network', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('ECONNRESET'));
    const result = await refreshUserToken(CLIENT_ID, 'ghr_x', { fetchImpl });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe('network');
  });
});
