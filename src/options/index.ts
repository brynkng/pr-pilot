/**
 * U2/U3.1 — Options page controller (token-entry surface) + Device Flow sign-in.
 *
 * This is the ONLY surface where GitHub credentials are established (KTD2). It
 * runs in the extension context (options page / action popup), so nothing
 * transits the content-script overlay. Two paths converge on ONE stored
 * credential that the reader's {@link GithubUserTokenProvider} (and thus the
 * whole app) reads:
 *  1. **Connect GitHub (Device Flow)** — a secret-less, backend-less GitHub App
 *     grant: the SW hands back a `user_code` to type at github.com/login/device
 *     and polls for the user-to-server token in the background, persisting the
 *     bundle (access + refresh + expiries) on success.
 *  2. **PAT paste** (fallback) — the user pastes a fine-grained token, persisted
 *     via {@link GithubUserTokenProvider.persistPat}.
 *
 * The DOM wiring is factored behind {@link bindOptionsPage} (PAT) and
 * {@link bindDeviceFlow} (sign-in) so both are testable against fakes without a
 * real document. All rendering uses `textContent` — never `innerHTML`.
 */

import { GithubUserTokenProvider } from '../background/github/auth.js';
import {
  saveAppSlugOverride,
  saveClientIdOverride,
  loadAutoOpenEnabled,
  saveAutoOpenEnabled,
  loadSpotlightEnabled,
  saveSpotlightEnabled,
  loadHistorySignalsEnabled,
  saveHistorySignalsEnabled,
  type ClientIdStorage,
} from '../config.js';
import { OPEN_OVERLAY } from '../background/messages.js';
import { DEVICE_VERIFICATION_URL } from '../background/github/device-flow.js';
import {
  GET_AUTH_STATE,
  GET_DEVICE_FLOW_STATUS,
  START_DEVICE_FLOW,
  type DeviceFlowStatus,
  type GetAuthStateResponse,
  type GetDeviceFlowStatusResponse,
  type OptionsToSwRequest,
  type StartDeviceFlowResponse,
} from '../background/messages.js';

/** The subset of an `<input>`/`<button>` surface the controller drives. */
export interface OptionsElements {
  tokenInput: Pick<HTMLInputElement, 'value' | 'type'>;
  saveButton: Pick<HTMLButtonElement, 'disabled'> & {
    addEventListener(type: 'click', handler: () => void): void;
  };
  clearButton: Pick<HTMLButtonElement, 'disabled'> & {
    addEventListener(type: 'click', handler: () => void): void;
  };
  revealButton?: {
    addEventListener(type: 'click', handler: () => void): void;
  };
  /** Renders a status line to the user. `tone` styles success vs failure. */
  setStatus(message: string, tone: 'ok' | 'error' | 'neutral'): void;
}

/** Everything the controller needs, injectable for tests. */
export interface OptionsDeps {
  /**
   * Persists / clears the credential. Defaults to a {@link GithubUserTokenProvider}
   * over `storage.local`; the pasted PAT is stored via `persistPat` as the
   * structured credential the reader reads.
   */
  provider?: Pick<GithubUserTokenProvider, 'persistPat' | 'clear'>;
}

/**
 * Wire the options-page behaviour onto the given elements:
 *  - Save: trim the pasted token; reject empty input; otherwise persist via the
 *    provider (→ `chrome.storage.local` @ TRUSTED_CONTEXTS) and clear the field.
 *  - Clear: remove the stored credential.
 *  - Reveal (optional): toggle the input between password/text.
 *
 * All storage errors are surfaced to the status line WITHOUT echoing the token.
 * Returns the bound handlers so tests can invoke them directly.
 */
export function bindOptionsPage(
  elements: OptionsElements,
  deps: OptionsDeps = {},
): { save: () => Promise<void>; clear: () => Promise<void> } {
  const provider = deps.provider ?? new GithubUserTokenProvider();

  const save = async (): Promise<void> => {
    const token = elements.tokenInput.value.trim();
    if (token.length === 0) {
      elements.setStatus('Paste a fine-grained token before saving.', 'error');
      return;
    }
    elements.saveButton.disabled = true;
    try {
      await provider.persistPat(token);
      // Never keep the secret in the DOM after a successful save.
      elements.tokenInput.value = '';
      elements.setStatus('Token saved. It is stored for the service worker only.', 'ok');
    } catch (err) {
      elements.setStatus(`Could not save token: ${errorMessage(err)}`, 'error');
    } finally {
      elements.saveButton.disabled = false;
    }
  };

  const clear = async (): Promise<void> => {
    elements.clearButton.disabled = true;
    try {
      await provider.clear();
      elements.tokenInput.value = '';
      elements.setStatus('Stored token cleared.', 'ok');
    } catch (err) {
      elements.setStatus(`Could not clear token: ${errorMessage(err)}`, 'error');
    } finally {
      elements.clearButton.disabled = false;
    }
  };

  elements.saveButton.addEventListener('click', () => void save());
  elements.clearButton.addEventListener('click', () => void clear());
  elements.revealButton?.addEventListener('click', () => {
    elements.tokenInput.type = elements.tokenInput.type === 'password' ? 'text' : 'password';
  });

  return { save, clear };
}

/** Extract a safe, token-free message from a thrown value. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Device Flow sign-in controller.
// ---------------------------------------------------------------------------

/** How often the options page polls the SW for device-flow status (ms). */
const STATUS_POLL_INTERVAL_MS = 1500;

/** The element surface the Device Flow controller drives (all via textContent). */
export interface DeviceFlowElements {
  /** "Connect GitHub" button; disabled while a flow is in progress. */
  connectButton: Pick<HTMLButtonElement, 'disabled'> & {
    addEventListener(type: 'click', handler: () => void): void;
  };
  /** Client ID field (used when the baked-in constant is empty). */
  clientIdInput: Pick<HTMLInputElement, 'value'>;
  /**
   * App Slug field (used when the baked-in constant is empty), so a tester can
   * set the GitHub App's install-URL handle without a rebuild. Optional — when
   * absent, the slug is simply not overridden.
   */
  appSlugInput?: Pick<HTMLInputElement, 'value'>;
  /**
   * Show/hide the code area and render its parts. `userCode` is displayed
   * prominently; `verificationUri` is linked/opened. `visible:false` hides it.
   */
  showCode(info: {
    visible: boolean;
    userCode?: string;
    verificationUri?: string;
    verificationUriComplete?: string;
  }): void;
  /** Render the sign-in status line. `tone` styles success vs failure. */
  setStatus(message: string, tone: 'ok' | 'error' | 'neutral'): void;
  /** Render the persistent "connected / not connected" indicator. */
  setConnection(connected: boolean): void;
}

/** Everything the Device Flow controller needs, injectable for tests. */
export interface DeviceFlowDeps {
  /** Send an options→SW message and await its typed response. */
  sendMessage: (message: OptionsToSwRequest) => Promise<unknown>;
  /** Persist (or clear) the Client ID override. Defaults to `chrome.storage.local`. */
  saveClientId?: (clientId: string) => Promise<void>;
  /** Persist (or clear) the App Slug override. Defaults to `chrome.storage.local`. */
  saveAppSlug?: (slug: string) => Promise<void>;
  /** Open the verification URL (defaults to `window.open`). */
  openUrl?: (url: string) => void;
  /** Poll interval override (ms), for deterministic tests. */
  pollIntervalMs?: number;
  /** Injectable timers, for deterministic tests. */
  setTimeoutImpl?: (handler: () => void, ms: number) => unknown;
}

/**
 * Wire the Device Flow sign-in behaviour:
 *  - Connect: persist any entered Client ID override, ask the SW to START the
 *    flow, display the returned `user_code` + open the verification URL, then
 *    poll the SW for status until it resolves (connected / denied / expired /
 *    error), updating the status line and the connection indicator.
 *  - {@link refreshConnection}: query the SW for whether a token is stored and
 *    render the indicator (called on load).
 *
 * Returns the bound handlers so tests can invoke them directly.
 */
export function bindDeviceFlow(
  elements: DeviceFlowElements,
  deps: DeviceFlowDeps,
): { connect: () => Promise<void>; refreshConnection: () => Promise<void> } {
  const openUrl = deps.openUrl ?? ((url: string) => void globalThis.open?.(url, '_blank', 'noopener'));
  const storageForConfig = (): ClientIdStorage & {
    set(items: Record<string, unknown>): Promise<void>;
    remove(keys: string): Promise<void>;
  } =>
    chrome.storage.local as unknown as ClientIdStorage & {
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string): Promise<void>;
    };
  const saveClientId =
    deps.saveClientId ?? ((clientId: string) => saveClientIdOverride(clientId, storageForConfig()));
  const saveAppSlug =
    deps.saveAppSlug ?? ((slug: string) => saveAppSlugOverride(slug, storageForConfig()));
  const scheduleTimeout =
    deps.setTimeoutImpl ?? ((handler: () => void, ms: number) => setTimeout(handler, ms));
  const pollMs = deps.pollIntervalMs ?? STATUS_POLL_INTERVAL_MS;

  /** Poll the SW for status until a terminal state, then finalize the UI. */
  const pollStatus = async (): Promise<void> => {
    const response = (await deps.sendMessage({
      type: GET_DEVICE_FLOW_STATUS,
      target: 'sw-options',
    })) as GetDeviceFlowStatusResponse | undefined;
    const status: DeviceFlowStatus = response?.ok ? response.status : { state: 'idle' };

    if (status.state === 'pending') {
      // Still waiting on the user; schedule another poll.
      scheduleTimeout(() => void pollStatus(), pollMs);
      return;
    }
    // Terminal: finalize the UI and stop polling.
    finalize(status);
  };

  /** Apply a terminal status to the UI (status line, code visibility, indicator). */
  const finalize = (status: DeviceFlowStatus): void => {
    elements.connectButton.disabled = false;
    switch (status.state) {
      case 'connected':
        elements.showCode({ visible: false });
        elements.setStatus('Connected ✓', 'ok');
        elements.setConnection(true);
        break;
      case 'denied':
        elements.showCode({ visible: false });
        elements.setStatus('Authorization was declined on GitHub.', 'error');
        break;
      case 'expired':
        elements.showCode({ visible: false });
        elements.setStatus('The code expired. Click Connect GitHub to try again.', 'error');
        break;
      case 'error':
        elements.showCode({ visible: false });
        elements.setStatus(`Sign-in failed: ${status.error}`, 'error');
        break;
      case 'idle':
        elements.showCode({ visible: false });
        elements.setStatus('', 'neutral');
        break;
    }
  };

  const connect = async (): Promise<void> => {
    elements.connectButton.disabled = true;
    elements.setStatus('Requesting a device code from GitHub…', 'neutral');
    elements.showCode({ visible: false });

    // Persist any entered Client ID first so the SW can resolve it (and so it
    // sticks for next time). Failure here is non-fatal — the SW may still have a
    // baked-in id — so we surface it but continue.
    const enteredClientId = elements.clientIdInput.value.trim();
    if (enteredClientId.length > 0) {
      try {
        await saveClientId(enteredClientId);
      } catch (err) {
        elements.setStatus(`Could not save Client ID: ${errorMessage(err)}`, 'error');
      }
    }

    // Persist any entered App Slug too (used only for the install link surfaced
    // when a repo lacks the app). Non-fatal — sign-in works without it.
    const enteredAppSlug = elements.appSlugInput?.value.trim() ?? '';
    if (enteredAppSlug.length > 0) {
      try {
        await saveAppSlug(enteredAppSlug);
      } catch (err) {
        elements.setStatus(`Could not save App Slug: ${errorMessage(err)}`, 'error');
      }
    }

    let response: StartDeviceFlowResponse | undefined;
    try {
      const request: OptionsToSwRequest =
        enteredClientId.length > 0
          ? { type: START_DEVICE_FLOW, target: 'sw-options', clientId: enteredClientId }
          : { type: START_DEVICE_FLOW, target: 'sw-options' };
      response = (await deps.sendMessage(request)) as StartDeviceFlowResponse | undefined;
    } catch (err) {
      elements.connectButton.disabled = false;
      elements.setStatus(`Could not start sign-in: ${errorMessage(err)}`, 'error');
      return;
    }

    if (!response || !response.ok) {
      elements.connectButton.disabled = false;
      const message =
        response?.ok === false
          ? response.reason === 'no_client_id'
            ? 'Enter a GitHub OAuth Client ID above, then click Connect GitHub.'
            : `Could not start sign-in: ${response.error}`
          : 'Could not start sign-in (no response from the extension).';
      elements.setStatus(message, 'error');
      return;
    }

    // Show the code prominently and open the verification page.
    const codeInfo: {
      visible: boolean;
      userCode: string;
      verificationUri: string;
      verificationUriComplete?: string;
    } = {
      visible: true,
      userCode: response.userCode,
      verificationUri: response.verificationUri,
    };
    if (response.verificationUriComplete !== undefined) {
      codeInfo.verificationUriComplete = response.verificationUriComplete;
    }
    elements.showCode(codeInfo);
    elements.setStatus(
      `Waiting for authorization… Enter code ${response.userCode} at ${response.verificationUri}`,
      'neutral',
    );
    openUrl(response.verificationUriComplete ?? response.verificationUri);

    // Begin polling the SW for the outcome.
    scheduleTimeout(() => void pollStatus(), pollMs);
  };

  const refreshConnection = async (): Promise<void> => {
    try {
      const response = (await deps.sendMessage({ type: GET_AUTH_STATE, target: 'sw-options' })) as
        | GetAuthStateResponse
        | undefined;
      elements.setConnection(response?.ok ? response.connected : false);
    } catch {
      elements.setConnection(false);
    }
  };

  elements.connectButton.addEventListener('click', () => void connect());

  return { connect, refreshConnection };
}

/**
 * Bootstrap the real page: resolve the DOM elements and bind both controllers
 * (PAT paste + Device Flow). Guarded so importing this module under Node (tests)
 * does not touch `document`.
 */
function bootstrap(): void {
  const doc = (globalThis as { document?: Document }).document;
  if (!doc) return;

  const tokenInput = doc.getElementById('token');
  const saveButton = doc.getElementById('save');
  const clearButton = doc.getElementById('clear');
  const revealButton = doc.getElementById('reveal');
  const statusEl = doc.getElementById('status');
  if (
    !(tokenInput instanceof HTMLInputElement) ||
    !(saveButton instanceof HTMLButtonElement) ||
    !(clearButton instanceof HTMLButtonElement)
  ) {
    return;
  }

  const elements: OptionsElements = {
    tokenInput,
    saveButton,
    clearButton,
    setStatus(message, tone) {
      if (!statusEl) return;
      statusEl.textContent = message;
      statusEl.setAttribute('data-tone', tone);
    },
  };
  if (revealButton instanceof HTMLButtonElement) {
    elements.revealButton = revealButton;
  }

  bindOptionsPage(elements);
  void bootstrapDeviceFlow(doc);
  void bootstrapAutoOpenToggle(doc);
  void bootstrapOpenHereButton(doc);
  void bootstrapSpotlightToggle(doc);
  void bootstrapHistorySignalsToggle(doc);
}

/**
 * Wire the "Open PR Pilot automatically on pull requests" preference checkbox to
 * `chrome.storage.local` (via {@link loadAutoOpenEnabled}/{@link saveAutoOpenEnabled}).
 * The content script reads it on each mount attempt. Default ON. Best-effort and
 * browser-only, mirroring {@link bootstrapSpotlightToggle}.
 */
async function bootstrapAutoOpenToggle(doc: Document): Promise<void> {
  const toggle = doc.getElementById('auto-open-toggle');
  if (!(toggle instanceof HTMLInputElement)) return;
  const { default: browser } = await import('webextension-polyfill');
  const storage = browser.storage.local as unknown as ClientIdStorage & {
    set(items: Record<string, unknown>): Promise<void>;
  };
  try {
    toggle.checked = await loadAutoOpenEnabled(storage);
  } catch {
    toggle.checked = true; // default on
  }
  toggle.addEventListener('change', () => {
    void saveAutoOpenEnabled(toggle.checked, storage);
  });
}

/**
 * Wire the "Open on the current pull request" button: message the active tab's
 * content script to force-open the overlay (bypassing the auto-open preference),
 * then close the popup. Surfaces a hint when the active tab isn't a GitHub PR.
 * Best-effort and browser-only.
 */
async function bootstrapOpenHereButton(doc: Document): Promise<void> {
  const button = doc.getElementById('open-here');
  if (!(button instanceof HTMLButtonElement)) return;
  const statusEl = doc.getElementById('open-here-status');
  const setStatus = (message: string, tone: 'ok' | 'error' | 'neutral'): void => {
    if (!statusEl) return;
    statusEl.textContent = message;
    statusEl.setAttribute('data-tone', tone);
  };
  const { default: browser } = await import('webextension-polyfill');
  button.addEventListener('click', () => {
    void (async () => {
      button.disabled = true;
      try {
        const tabs = await browser.tabs.query({ active: true, currentWindow: true });
        const tab = tabs[0];
        const url = tab?.url ?? '';
        if (tab?.id === undefined || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(url)) {
          setStatus('Open a GitHub pull request in this tab first.', 'error');
          return;
        }
        await browser.tabs.sendMessage(tab.id, { type: OPEN_OVERLAY, target: 'content' });
        // The overlay is now up on the page; nothing more to show here.
        globalThis.close?.();
      } catch (err) {
        setStatus(`Could not open PR Pilot: ${errorMessage(err)}`, 'error');
      } finally {
        button.disabled = false;
      }
    })();
  });
}

/**
 * Wire the "file git-history signals" preference checkbox to
 * `chrome.storage.local` (via {@link loadHistorySignalsEnabled}/
 * {@link saveHistorySignalsEnabled}). Read by the service worker on the next PR
 * analysis. Default OFF (it adds a GitHub API call per changed file). Best-effort
 * and browser-only, mirroring {@link bootstrapSpotlightToggle}.
 */
async function bootstrapHistorySignalsToggle(doc: Document): Promise<void> {
  const toggle = doc.getElementById('history-signals-toggle');
  if (!(toggle instanceof HTMLInputElement)) return;
  const { default: browser } = await import('webextension-polyfill');
  const storage = browser.storage.local as unknown as ClientIdStorage & {
    set(items: Record<string, unknown>): Promise<void>;
  };
  try {
    toggle.checked = await loadHistorySignalsEnabled(storage);
  } catch {
    toggle.checked = false; // default off
  }
  toggle.addEventListener('change', () => {
    void saveHistorySignalsEnabled(toggle.checked, storage);
  });
}

/**
 * Wire the "Spotlight code on the page" preference checkbox to
 * `chrome.storage.local` (via {@link loadSpotlightEnabled}/{@link saveSpotlightEnabled}).
 * The content script observes the same key and updates the page live. Best-effort
 * and browser-only (dynamic polyfill import, mirroring the device-flow bootstrap).
 */
async function bootstrapSpotlightToggle(doc: Document): Promise<void> {
  const toggle = doc.getElementById('spotlight-toggle');
  if (!(toggle instanceof HTMLInputElement)) return;
  const { default: browser } = await import('webextension-polyfill');
  const storage = browser.storage.local as unknown as ClientIdStorage & {
    set(items: Record<string, unknown>): Promise<void>;
  };
  try {
    toggle.checked = await loadSpotlightEnabled(storage);
  } catch {
    toggle.checked = true; // default on
  }
  toggle.addEventListener('change', () => {
    void saveSpotlightEnabled(toggle.checked, storage);
  });
}

/**
 * Resolve the Device Flow DOM surface and bind its controller (best-effort).
 * `webextension-polyfill` is imported DYNAMICALLY here (not at module top) so
 * importing this module under Node — where the polyfill throws because there is
 * no extension environment — never triggers it; this path only runs in a real
 * browser (guarded by `document` in {@link bootstrap}).
 */
async function bootstrapDeviceFlow(doc: Document): Promise<void> {
  const connectButton = doc.getElementById('connect');
  const clientIdInput = doc.getElementById('client-id');
  const appSlugInput = doc.getElementById('app-slug');
  const codeSection = doc.getElementById('device-code-section');
  const codeEl = doc.getElementById('user-code');
  const verifyLink = doc.getElementById('verify-link');
  const dfStatusEl = doc.getElementById('df-status');
  const connectionEl = doc.getElementById('connection-state');
  if (!(connectButton instanceof HTMLButtonElement) || !(clientIdInput instanceof HTMLInputElement)) {
    return;
  }

  const elements: DeviceFlowElements = {
    connectButton,
    clientIdInput,
    showCode({ visible, userCode, verificationUri, verificationUriComplete }) {
      if (codeSection) codeSection.hidden = !visible;
      if (codeEl) codeEl.textContent = visible && userCode ? userCode : '';
      if (verifyLink instanceof HTMLAnchorElement) {
        const href = verificationUriComplete ?? verificationUri ?? DEVICE_VERIFICATION_URL;
        verifyLink.href = href;
        verifyLink.textContent = visible ? (verificationUri ?? DEVICE_VERIFICATION_URL) : '';
      }
    },
    setStatus(message, tone) {
      if (!dfStatusEl) return;
      dfStatusEl.textContent = message;
      dfStatusEl.setAttribute('data-tone', tone);
    },
    setConnection(connected) {
      if (connectionEl) {
        connectionEl.textContent = connected ? 'Connected' : 'Not connected';
        connectionEl.setAttribute('data-connected', connected ? 'true' : 'false');
      }
      // Drive the page's state-adaptive layout (see index.html): connected →
      // compact status + collapsed Settings; disconnected → the Connect CTA.
      doc.body?.setAttribute('data-connected', connected ? 'true' : 'false');
    },
  };
  if (appSlugInput instanceof HTMLInputElement) {
    elements.appSlugInput = appSlugInput;
  }

  const { default: browser } = await import('webextension-polyfill');
  const { refreshConnection } = bindDeviceFlow(elements, {
    sendMessage: (message) => browser.runtime.sendMessage(message),
  });

  // Disconnect: clear the stored credential (device-flow token or PAT — one
  // store) and flip the UI back to the not-connected state. Lives here (the
  // browser-only bootstrap) rather than in the tested `bindDeviceFlow` so the
  // wiring test's element surface stays unchanged.
  const disconnectButton = doc.getElementById('disconnect');
  if (disconnectButton instanceof HTMLButtonElement) {
    const provider = new GithubUserTokenProvider();
    disconnectButton.addEventListener('click', () => {
      void (async () => {
        disconnectButton.disabled = true;
        try {
          await provider.clear();
          elements.showCode({ visible: false });
          elements.setConnection(false);
          elements.setStatus('Disconnected. Your stored token was removed.', 'neutral');
        } catch (err) {
          elements.setStatus(`Could not disconnect: ${errorMessage(err)}`, 'error');
        } finally {
          disconnectButton.disabled = false;
        }
      })();
    });
  }

  void refreshConnection();
}

bootstrap();
