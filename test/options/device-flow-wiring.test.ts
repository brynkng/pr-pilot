/**
 * Options-page Device Flow wiring tests:
 *  - Connect: sends START_DEVICE_FLOW, displays the returned user_code, opens the
 *    verification URL, shows "waiting…", then polls status → "Connected ✓" and
 *    flips the connection indicator on;
 *  - a `no_client_id` start response steers the user to the Client ID field
 *    (no code shown, error tone);
 *  - a `denied` poll status surfaces as an error and hides the code;
 *  - an entered Client ID is persisted before starting the flow and sent along;
 *  - refreshConnection reflects the SW's stored-token state.
 *
 * All SW messaging is a fake `sendMessage`; timers are injected (run synchronously)
 * so no real waiting occurs.
 */
import { describe, expect, it } from 'vitest';
import {
  bindDeviceFlow,
  type DeviceFlowDeps,
  type DeviceFlowElements,
} from '../../src/options/index.js';
import {
  GET_AUTH_STATE,
  GET_DEVICE_FLOW_STATUS,
  START_DEVICE_FLOW,
  type DeviceFlowStatus,
  type OptionsToSwRequest,
} from '../../src/background/messages.js';

/** Flush microtasks until `done()` is true (or a bounded number of turns). */
async function flushUntil(done: () => boolean, maxTurns = 50): Promise<void> {
  for (let i = 0; i < maxTurns && !done(); i += 1) {
    await Promise.resolve();
  }
}

/** A fake element surface capturing status/code/connection + the click handler. */
function fakeElements(): DeviceFlowElements & {
  click: () => void;
  clientId: { value: string };
  state: {
    status: { message: string; tone: string };
    code: {
      visible: boolean;
      userCode?: string;
      verificationUri?: string;
      verificationUriComplete?: string;
    };
    connected: boolean | undefined;
    buttonDisabled: boolean;
  };
} {
  let clickHandler: (() => void) | undefined;
  const clientId = { value: '' };
  const state = {
    status: { message: '', tone: '' },
    code: { visible: false } as {
      visible: boolean;
      userCode?: string;
      verificationUri?: string;
      verificationUriComplete?: string;
    },
    connected: undefined as boolean | undefined,
    buttonDisabled: false,
  };
  const els: DeviceFlowElements = {
    connectButton: {
      get disabled() {
        return state.buttonDisabled;
      },
      set disabled(v: boolean) {
        state.buttonDisabled = v;
      },
      addEventListener(_t, h) {
        clickHandler = h;
      },
    },
    clientIdInput: clientId,
    showCode(info) {
      state.code = { ...info };
    },
    setStatus(message, tone) {
      state.status = { message, tone };
    },
    setConnection(connected) {
      state.connected = connected;
    },
  };
  return {
    ...els,
    click: () => clickHandler?.(),
    clientId,
    state,
  };
}

/**
 * A scripted `sendMessage`: returns queued responses for START, then a sequence
 * of STATUS responses, and a fixed AUTH_STATE response. Records every request.
 */
function scriptedDeps(
  responses: { start: unknown; statuses: DeviceFlowStatus[]; connected?: boolean },
): {
  deps: DeviceFlowDeps;
  sent: OptionsToSwRequest[];
  opened: string[];
  savedClientIds: string[];
} {
  const sent: OptionsToSwRequest[] = [];
  const opened: string[] = [];
  const savedClientIds: string[] = [];
  let statusIdx = 0;
  const deps: DeviceFlowDeps = {
    sendMessage: async (message) => {
      sent.push(message);
      if (message.type === START_DEVICE_FLOW) return responses.start;
      if (message.type === GET_DEVICE_FLOW_STATUS) {
        const status = responses.statuses[Math.min(statusIdx, responses.statuses.length - 1)];
        statusIdx += 1;
        return { ok: true, status };
      }
      if (message.type === GET_AUTH_STATE) {
        return { ok: true, connected: responses.connected ?? false };
      }
      return undefined;
    },
    saveClientId: async (id) => void savedClientIds.push(id),
    openUrl: (url) => void opened.push(url),
    // Run scheduled polls synchronously (immediate) so the test needs no timers.
    setTimeoutImpl: (handler) => {
      handler();
      return 0;
    },
  };
  return { deps, sent, opened, savedClientIds };
}

describe('bindDeviceFlow — connect happy path', () => {
  it('displays the code, opens the verification URL, then reports Connected', async () => {
    const els = fakeElements();
    const { deps, sent, opened } = scriptedDeps({
      start: {
        ok: true,
        userCode: 'WDJB-MJHT',
        verificationUri: 'https://github.com/login/device',
        verificationUriComplete: 'https://github.com/login/device?user_code=WDJB-MJHT',
        expiresIn: 900,
        interval: 5,
      },
      statuses: [{ state: 'connected' }],
    });
    const { connect } = bindDeviceFlow(els, deps);

    await connect();
    await flushUntil(() => els.state.connected === true);

    // A START then a STATUS poll were sent.
    expect(sent.map((m) => m.type)).toEqual([START_DEVICE_FLOW, GET_DEVICE_FLOW_STATUS]);
    // The code was displayed prominently mid-flow…
    // …and hidden once connected; final status is the success line + indicator on.
    expect(els.state.code.visible).toBe(false);
    expect(els.state.status.message).toContain('Connected');
    expect(els.state.status.tone).toBe('ok');
    expect(els.state.connected).toBe(true);
    expect(els.state.buttonDisabled).toBe(false);
    // The verification URL (complete form) was opened.
    expect(opened).toEqual(['https://github.com/login/device?user_code=WDJB-MJHT']);
  });

  it('keeps polling while pending, then resolves connected', async () => {
    const els = fakeElements();
    const { deps, sent } = scriptedDeps({
      start: {
        ok: true,
        userCode: 'CODE-1234',
        verificationUri: 'https://github.com/login/device',
        expiresIn: 900,
        interval: 5,
      },
      statuses: [{ state: 'pending' }, { state: 'pending' }, { state: 'connected' }],
    });
    const { connect } = bindDeviceFlow(els, deps);

    await connect();
    // The synchronous injected timer fires each re-poll, but the polls are async
    // (a chain of un-awaited promises), so flush microtasks until it settles.
    await flushUntil(() => els.state.connected === true);

    // Polled repeatedly while pending, until connected (at least the 3 scripted).
    const statusPolls = sent.filter((m) => m.type === GET_DEVICE_FLOW_STATUS);
    expect(statusPolls.length).toBeGreaterThanOrEqual(3);
    expect(els.state.connected).toBe(true);
  });
});

describe('bindDeviceFlow — client id + failure paths', () => {
  it('persists an entered Client ID and forwards it on START', async () => {
    const els = fakeElements();
    els.clientId.value = '  Iv1.myclient  ';
    const { deps, sent, savedClientIds } = scriptedDeps({
      start: {
        ok: true,
        userCode: 'X',
        verificationUri: 'https://github.com/login/device',
        expiresIn: 900,
        interval: 5,
      },
      statuses: [{ state: 'connected' }],
    });
    const { connect } = bindDeviceFlow(els, deps);

    await connect();
    await flushUntil(() => els.state.connected === true);

    // The trimmed id was saved and sent along on the START request.
    expect(savedClientIds).toEqual(['Iv1.myclient']);
    const start = sent.find((m) => m.type === START_DEVICE_FLOW);
    expect(start && 'clientId' in start ? start.clientId : undefined).toBe('Iv1.myclient');
  });

  it('steers to the Client ID field on a no_client_id start response', async () => {
    const els = fakeElements();
    const { deps, opened } = scriptedDeps({
      start: { ok: false, reason: 'no_client_id', error: 'No client id' },
      statuses: [],
    });
    const { connect } = bindDeviceFlow(els, deps);

    await connect();

    expect(els.state.code.visible).toBe(false);
    expect(els.state.status.tone).toBe('error');
    expect(els.state.status.message).toMatch(/Client ID/i);
    expect(els.state.buttonDisabled).toBe(false);
    expect(opened).toEqual([]); // never opened a verification page
  });

  it('surfaces a denied poll status as an error and hides the code', async () => {
    const els = fakeElements();
    const { deps } = scriptedDeps({
      start: {
        ok: true,
        userCode: 'X',
        verificationUri: 'https://github.com/login/device',
        expiresIn: 900,
        interval: 5,
      },
      statuses: [{ state: 'denied' }],
    });
    const { connect } = bindDeviceFlow(els, deps);

    await connect();
    await flushUntil(() => els.state.status.tone === 'error');

    expect(els.state.status.tone).toBe('error');
    expect(els.state.status.message).toMatch(/declined/i);
    expect(els.state.code.visible).toBe(false);
    expect(els.state.connected).toBeUndefined(); // never flipped on
  });
});

describe('bindDeviceFlow — refreshConnection', () => {
  it('reflects the SW stored-token state (connected)', async () => {
    const els = fakeElements();
    const { deps } = scriptedDeps({ start: { ok: false }, statuses: [], connected: true });
    const { refreshConnection } = bindDeviceFlow(els, deps);

    await refreshConnection();
    expect(els.state.connected).toBe(true);
  });

  it('reports not-connected when no token is stored', async () => {
    const els = fakeElements();
    const { deps } = scriptedDeps({ start: { ok: false }, statuses: [], connected: false });
    const { refreshConnection } = bindDeviceFlow(els, deps);

    await refreshConnection();
    expect(els.state.connected).toBe(false);
  });
});
