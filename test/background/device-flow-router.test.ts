/**
 * SW options-channel (Device Flow) router tests:
 *  - START_DEVICE_FLOW resolves the client id, requests a device code, returns
 *    the user_code/verification_uri, and BEGINS polling in the background;
 *  - once the (injected) poll persists the token, GET_DEVICE_FLOW_STATUS reports
 *    `connected` and GET_AUTH_STATE reports connected:true — i.e. the token
 *    converges on the store the reader's TokenProvider reads;
 *  - a missing client id short-circuits with reason `no_client_id`;
 *  - starting a new flow aborts the previous poll (only one at a time).
 */
import { afterEach, describe, expect, it } from 'vitest';
// The real webextension-polyfill throws at import unless chrome.runtime.id is
// set; mock it with a lazy delegate to whatever chrome the test installs.
import { vi } from 'vitest';
vi.mock('webextension-polyfill', () => import('../_polyfill-mock.js'));
import {
  handleOptionsRequest,
  startDeviceFlow,
  type DeviceFlowDeps,
  type SwDeps,
} from '../../src/background/index.js';
import {
  GET_AUTH_STATE,
  GET_DEVICE_FLOW_STATUS,
  START_DEVICE_FLOW,
  type StartDeviceFlowResponse,
} from '../../src/background/messages.js';
import type { PatTokenProvider } from '../../src/background/github/auth.js';
import type { PollResult, RequestDeviceCodeResult } from '../../src/background/github/device-flow.js';
import {
  readPendingUserCode,
  type PendingCodeStorage,
} from '../../src/background/github/pending-code.js';
import { FakeStorageArea, installChromeStorage, uninstallChrome } from './github/helpers.js';

afterEach(() => uninstallChrome());

/** A tiny stub token provider backed by an in-memory value. */
function stubProvider(): PatTokenProvider & { stored: string | undefined } {
  const holder = { stored: undefined as string | undefined };
  return {
    stored: holder.stored,
    getToken: async () => holder.stored,
    persist: async (token: string) => void (holder.stored = token),
    clear: async () => void (holder.stored = undefined),
    // Expose the live holder via a getter so assertions read the latest value.
    get storedLive() {
      return holder.stored;
    },
  } as unknown as PatTokenProvider & { stored: string | undefined };
}

/** Build SwDeps whose device-flow collaborators are fully injected (no HTTP). */
function deviceFlowDeps(options: {
  clientId?: string | undefined;
  code?: RequestDeviceCodeResult;
  poll?: (signal: AbortSignal) => Promise<PollResult>;
  provider?: PatTokenProvider;
  pendingCodeStorage?: PendingCodeStorage;
}): {
  deps: SwDeps;
  provider: PatTokenProvider;
  sawSignal: { current?: AbortSignal };
  pendingCodeStorage: PendingCodeStorage;
} {
  const provider = options.provider ?? stubProvider();
  const pendingCodeStorage =
    options.pendingCodeStorage ?? (new FakeStorageArea() as unknown as PendingCodeStorage);
  const sawSignal: { current?: AbortSignal } = {};
  const deviceFlow: DeviceFlowDeps = {
    resolveClientId: async () => options.clientId,
    requestDeviceCode: async () =>
      options.code ?? {
        ok: true,
        data: {
          deviceCode: 'dc-1',
          userCode: 'WDJB-MJHT',
          verificationUri: 'https://github.com/login/device',
          expiresIn: 900,
          interval: 5,
        },
      },
    pollForAccessToken: async ({ signal }) => {
      sawSignal.current = signal;
      return options.poll ? options.poll(signal) : { status: 'connected', scope: 'repo', tokenType: 'bearer' };
    },
    tokenProvider: provider,
    pendingCodeStorage,
  };
  // Only the device-flow slice is exercised here; the rest throw if touched.
  const deps: SwDeps = {
    fetchRawPrData: async () => {
      throw new Error('not used');
    },
    analyze: async () => {
      throw new Error('not used');
    },
    createClient: () => ({}) as never,
    submitReview: async () => {
      throw new Error('not used');
    },
    deviceFlow,
  };
  return { deps, provider, sawSignal, pendingCodeStorage };
}

describe('handleOptionsRequest — START_DEVICE_FLOW', () => {
  it('returns the user code + verification URI and begins polling to persist the token', async () => {
    const provider = stubProvider();
    const { deps } = deviceFlowDeps({
      clientId: 'Iv1.client',
      provider,
      poll: async () => {
        await provider.persist('gho_fromDeviceFlow');
        return { status: 'connected', scope: 'repo', tokenType: 'bearer' };
      },
    });

    const response = (await handleOptionsRequest(
      { type: START_DEVICE_FLOW, target: 'sw-options' },
      deps,
    )) as StartDeviceFlowResponse;

    expect(response.ok).toBe(true);
    if (response.ok) {
      expect(response.userCode).toBe('WDJB-MJHT');
      expect(response.verificationUri).toBe('https://github.com/login/device');
      expect(response.interval).toBe(5);
    }

    // The background poll ran (it awaited persist synchronously in this stub), so
    // the token now converges on the store the reader's TokenProvider reads.
    expect(await provider.getToken()).toBe('gho_fromDeviceFlow');

    // Status reflects connected; auth-state reports connected:true.
    const status = await handleOptionsRequest(
      { type: GET_DEVICE_FLOW_STATUS, target: 'sw-options' },
      deps,
    );
    expect(status.ok).toBe(true);
    if (status.ok && 'status' in status) expect(status.status.state).toBe('connected');

    const auth = await handleOptionsRequest({ type: GET_AUTH_STATE, target: 'sw-options' }, deps);
    expect(auth.ok).toBe(true);
    if (auth.ok && 'connected' in auth) expect(auth.connected).toBe(true);
  });

  it('short-circuits with no_client_id when none is configured', async () => {
    const { deps } = deviceFlowDeps({ clientId: undefined });
    const response = (await handleOptionsRequest(
      { type: START_DEVICE_FLOW, target: 'sw-options' },
      deps,
    )) as StartDeviceFlowResponse;
    expect(response.ok).toBe(false);
    if (!response.ok) expect(response.reason).toBe('no_client_id');
  });

  it('publishes the pending user_code to storage for the autofill content script', async () => {
    // A poll that never resolves keeps the flow "pending" so the code stays set.
    const { deps, pendingCodeStorage } = deviceFlowDeps({
      clientId: 'Iv1.client',
      poll: () => new Promise<PollResult>(() => {}),
    });

    await handleOptionsRequest({ type: START_DEVICE_FLOW, target: 'sw-options' }, deps);

    const pending = await readPendingUserCode(pendingCodeStorage);
    expect(pending?.code).toBe('WDJB-MJHT');
  });

  it('clears the pending user_code on a terminal poll outcome', async () => {
    // A poll that resolves terminally (denied) must clear the published code.
    const { deps, pendingCodeStorage } = deviceFlowDeps({
      clientId: 'Iv1.client',
      poll: async () => ({ status: 'denied' }),
    });

    await handleOptionsRequest({ type: START_DEVICE_FLOW, target: 'sw-options' }, deps);

    // The terminal `.finally` clears asynchronously; wait for it.
    await vi.waitFor(async () =>
      expect(await readPendingUserCode(pendingCodeStorage)).toBeUndefined(),
    );
  });

  it('uses an explicit clientId from the request over the resolved one', async () => {
    let seenClientId: string | undefined;
    const provider = stubProvider();
    const deviceFlow: DeviceFlowDeps = {
      resolveClientId: async () => 'Iv1.resolved',
      requestDeviceCode: async (clientId) => {
        seenClientId = clientId;
        return {
          ok: true,
          data: {
            deviceCode: 'dc',
            userCode: 'AAAA',
            verificationUri: 'https://github.com/login/device',
            expiresIn: 900,
            interval: 5,
          },
        };
      },
      pollForAccessToken: async () => ({ status: 'expired' }),
      tokenProvider: provider,
      pendingCodeStorage: new FakeStorageArea() as unknown as PendingCodeStorage,
    };
    const deps: SwDeps = {
      fetchRawPrData: async () => ({}) as never,
      analyze: async () => ({}) as never,
      createClient: () => ({}) as never,
      submitReview: async () => ({}) as never,
      deviceFlow,
    };

    await startDeviceFlow(
      { type: START_DEVICE_FLOW, target: 'sw-options', clientId: 'Iv1.explicit' },
      deps,
    );
    expect(seenClientId).toBe('Iv1.explicit');
  });

  it('aborts the previous poll when a new flow starts', async () => {
    // A poll that resolves only when its signal aborts, so we can observe the
    // supersede behaviour deterministically.
    const provider = stubProvider();
    const abortedSignals: boolean[] = [];
    const deviceFlow: DeviceFlowDeps = {
      resolveClientId: async () => 'Iv1.client',
      requestDeviceCode: async () => ({
        ok: true,
        data: {
          deviceCode: 'dc',
          userCode: 'AAAA',
          verificationUri: 'https://github.com/login/device',
          expiresIn: 900,
          interval: 5,
        },
      }),
      pollForAccessToken: ({ signal }) =>
        new Promise<PollResult>((resolve) => {
          if (signal.aborted) {
            abortedSignals.push(true);
            resolve({ status: 'aborted' });
            return;
          }
          signal.addEventListener('abort', () => {
            abortedSignals.push(true);
            resolve({ status: 'aborted' });
          });
        }),
      tokenProvider: provider,
      pendingCodeStorage: new FakeStorageArea() as unknown as PendingCodeStorage,
    };
    const deps: SwDeps = {
      fetchRawPrData: async () => ({}) as never,
      analyze: async () => ({}) as never,
      createClient: () => ({}) as never,
      submitReview: async () => ({}) as never,
      deviceFlow,
    };

    // First flow starts a hanging poll; the second flow must abort the first.
    await startDeviceFlow({ type: START_DEVICE_FLOW, target: 'sw-options' }, deps);
    await startDeviceFlow({ type: START_DEVICE_FLOW, target: 'sw-options' }, deps);
    // Let microtasks settle so the abort listener fires.
    await Promise.resolve();
    await Promise.resolve();
    expect(abortedSignals.length).toBeGreaterThanOrEqual(1);
  });
});

describe('handleOptionsRequest — status defaults', () => {
  it('reports idle status and connected:false before any flow / token', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const { deps } = deviceFlowDeps({ clientId: 'Iv1.client', provider: stubProvider() });

    const auth = await handleOptionsRequest({ type: GET_AUTH_STATE, target: 'sw-options' }, deps);
    expect(auth.ok).toBe(true);
    if (auth.ok && 'connected' in auth) expect(auth.connected).toBe(false);
  });
});
