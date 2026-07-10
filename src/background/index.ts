/**
 * U2 — Service worker (message router; owns the offscreen document).
 *
 * The service worker is the extension's privileged core (KTD1):
 *  - it is the ONLY context that fetches `api.github.com` (content-script fetches
 *    are CORS-blocked), and the only reader of the PAT (KTD2);
 *  - it owns the offscreen document where WASM analysis runs (KTD1);
 *  - it routes messages between the content script, the offscreen document,
 *    GitHub, and `chrome.storage.local`.
 *
 * Orchestration on a `get-manifest` request from the content script:
 *   parse PR coordinates → new GithubClient(new GithubUserTokenProvider(...))
 *   → fetchRawPrData(...) → ensure offscreen doc → send AnalyzePrRequest
 *   (input = RawPrData, which satisfies AnalysisInput) → receive NarrativeManifest
 *   → return it to the content script.
 *
 * The `onMessage` listener is registered SYNCHRONOUSLY at top level so the SW can
 * wake from eviction and handle the message that woke it (an async registration
 * would miss it). `browser.*` (webextension-polyfill) is used for messaging so
 * the same code runs on Firefox (KTD7); the Chrome-only offscreen lifecycle is
 * isolated in `offscreen-host.ts`.
 */

import browser from 'webextension-polyfill';
import { GithubUserTokenProvider } from './github/auth.js';
import { GithubClient, isAppNotInstalledError, isNotFoundError } from './github/client.js';
import { fetchRawPrData, type RawPrData } from './github/pulls.js';
import {
  submitVerdictReview,
  type SubmitVerdictReviewParams,
  type SubmitVerdictReviewResult,
} from './github/reviews.js';
import {
  pollForAccessToken,
  refreshUserToken,
  requestDeviceCode,
  type PollResult,
  type RequestDeviceCodeResult,
} from './github/device-flow.js';
import {
  clearPendingUserCode,
  readPendingUserCode,
  setPendingUserCode,
  type PendingCodeStorage,
} from './github/pending-code.js';
import { analyzeInOffscreen } from './offscreen-host.js';
import {
  isContentToSwRequest,
  isOptionsToSwRequest,
  type ContentToSwRequest,
  type DeviceFlowStatus,
  type GetAuthStateResponse,
  type GetDeviceFlowStatusResponse,
  type GetManifestResponse,
  type GetPendingDeviceCodeResponse,
  type GetReviewStateResponse,
  type OptionsToSwRequest,
  type PrCoordinates,
  type SaveReviewStateResponse,
  type StartDeviceFlowRequest,
  type StartDeviceFlowResponse,
  type SubmitReviewRequest,
  type SubmitReviewResponse,
} from './messages.js';
import { loadHistorySignalsEnabled, resolveAppSlug, resolveClientId } from '../config.js';
import { loadReviewState, saveReviewState } from '../storage/state.js';
import type { NarrativeManifest, ReviewVerdict } from '../manifest-model/schema.js';
import type { AnalysisInput } from '../analysis/types.js';
import { parseIntentFile } from '../manifest-model/intent-validate.js';
import type { IntentFile } from '../manifest-model/intent.js';

/**
 * Fetch a PR's raw inputs and analyze them into a manifest. Split out (and
 * exported) so tests can drive the orchestration with injected github/offscreen
 * fakes without touching the messaging layer.
 *
 * `RawPrData` is structurally identical to `AnalysisInput`, so it is forwarded to
 * the offscreen document directly (the `satisfies` makes the handoff explicit).
 */
/**
 * The service worker's injectable dependencies: GitHub fetch, offscreen analyze,
 * client construction, and (U7) review submission. Tests inject fakes so the
 * orchestration is driven without a real network or offscreen document.
 */
export interface SwDeps {
  fetchRawPrData: (
    client: GithubClient,
    owner: string,
    repo: string,
    number: number,
    options?: { includeHistory?: boolean },
  ) => Promise<RawPrData>;
  analyze: (input: AnalysisInput) => Promise<NarrativeManifest>;
  createClient: () => GithubClient;
  /** Submit recorded verdicts as ONE batched review (U7). */
  submitReview: (
    client: GithubClient,
    params: SubmitVerdictReviewParams,
  ) => Promise<SubmitVerdictReviewResult>;
  /**
   * Device Flow (sign-in) collaborators; injectable so tests avoid real HTTP.
   * Optional so the content→SW orchestration tests (which never touch sign-in)
   * need not construct it; the options handlers resolve production deps when it
   * is absent (see {@link resolveDeviceFlowDeps}).
   */
  deviceFlow?: DeviceFlowDeps;
}

/**
 * The Device Flow collaborators the SW orchestrates: resolve the client id,
 * request a device code, poll for the token, and the token provider the poll
 * persists into (the SAME store the reader's {@link TokenProvider} reads).
 */
export interface DeviceFlowDeps {
  /** Resolve the effective client id (options override, else baked-in). */
  resolveClientId: () => Promise<string | undefined>;
  /** Request a device + user code from GitHub. */
  requestDeviceCode: (clientId: string) => Promise<RequestDeviceCodeResult>;
  /** Poll GitHub for the access token; persists the bundle on success. */
  pollForAccessToken: (args: {
    clientId: string;
    deviceCode: string;
    interval: number;
    expiresIn: number;
    signal: AbortSignal;
  }) => Promise<PollResult>;
  /**
   * Provider used to report connection state (a token is stored). Only
   * {@link GithubUserTokenProvider.getToken} is exercised by the router; the
   * poll persists through the same provider via {@link pollForAccessToken}.
   */
  tokenProvider: Pick<GithubUserTokenProvider, 'getToken'>;
  /**
   * Where the pending display `user_code` is written for the `device-autofill`
   * content script (zero-typing connect). Shared `chrome.storage.local` surface;
   * injectable so tests observe the set/clear without a real storage area.
   */
  pendingCodeStorage: PendingCodeStorage;
}

/**
 * The result of {@link buildManifest}: the analyzed manifest, plus (R6,
 * feat/author-mode-annotations) the SAME committed intent file the SW fetched
 * and forwarded to offscreen analysis, parsed + validated, so the caller can
 * carry it to the content script for the author-mode export reconcile
 * ({@link GetManifestResponse.intentFile}). `intentFile` is omitted when no
 * `docs/intent/<branch>.json` was found for this PR, or it failed validation
 * — never thrown (KTD-M4's tolerant posture, applied here too).
 */
export interface BuildManifestResult {
  manifest: NarrativeManifest;
  intentFile?: IntentFile;
}

export async function buildManifest(
  coordinates: PrCoordinates,
  deps: SwDeps,
): Promise<BuildManifestResult> {
  const client = deps.createClient();
  const includeHistory = await loadHistorySignalsEnabled(
    browser.storage.local as unknown as { get(k: string): Promise<Record<string, unknown>> },
  );
  const raw = await deps.fetchRawPrData(
    client,
    coordinates.owner,
    coordinates.repo,
    coordinates.number,
    { includeHistory },
  );
  const input = raw satisfies AnalysisInput;
  const manifest = await deps.analyze(input);
  const result: BuildManifestResult = { manifest };
  if (raw.intent !== undefined) {
    const parsed = parseIntentFile(raw.intent);
    // Malformed/invalid intent: omit rather than surface a broken file to the
    // content script — the SAME degrade-gracefully posture `offscreen/index.ts`
    // already applies when merging it onto chunks.
    if (parsed.valid) result.intentFile = parsed.intent;
  }
  return result;
}

/** Resolve the effective GitHub App client id from the real storage area. */
function resolveClientIdFromStorage(): Promise<string | undefined> {
  return resolveClientId(
    browser.storage.local as unknown as { get(k: string): Promise<Record<string, unknown>> },
  );
}

/**
 * Build the GitHub App install URL (`github.com/apps/<slug>/installations/new`)
 * from the resolved app slug, or `undefined` when no slug is configured (the
 * overlay then shows the friendly text without a link). The slug is public.
 */
async function buildInstallUrl(): Promise<string | undefined> {
  const slug = await resolveAppSlug(
    browser.storage.local as unknown as { get(k: string): Promise<Record<string, unknown>> },
  );
  if (slug === undefined) return undefined;
  return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;
}

/**
 * Build the production {@link GithubUserTokenProvider}: it reads/writes the
 * structured credential in `chrome.storage.local` (trusted-only) and refreshes an
 * about-to-expire user token via {@link refreshUserToken}, resolving the app's
 * client id from storage. `refreshUserToken` is INJECTED (not imported by
 * `auth.ts`) to avoid a device-flow ↔ auth import cycle.
 */
function makeUserTokenProvider(): GithubUserTokenProvider {
  return new GithubUserTokenProvider({
    storage: browser.storage.local as unknown as chrome.storage.StorageArea,
    resolveClientId: resolveClientIdFromStorage,
    refresh: (clientId, refreshToken) => refreshUserToken(clientId, refreshToken),
  });
}

/**
 * Production Device Flow collaborators (real GitHub HTTP + storage). The token
 * provider is created LAZILY (only when a method is actually invoked) so merely
 * wiring `productionDeps()` at SW module load — which happens on import, even
 * under tests that never sign in — does not touch `chrome` at construction time.
 */
function productionDeviceFlowDeps(): DeviceFlowDeps {
  let cached: GithubUserTokenProvider | undefined;
  const provider = (): GithubUserTokenProvider => (cached ??= makeUserTokenProvider());
  return {
    resolveClientId: resolveClientIdFromStorage,
    requestDeviceCode: (clientId) => requestDeviceCode(clientId),
    pollForAccessToken: ({ clientId, deviceCode, interval, expiresIn, signal }) =>
      pollForAccessToken(clientId, deviceCode, interval, expiresIn, provider(), { signal }),
    // A thin facade whose getToken() defers construction too.
    tokenProvider: {
      getToken: (opts) => provider().getToken(opts),
    },
    // The non-secret display user_code is shared with the content script via the
    // default `chrome.storage.local` area (readable from the page world), NOT the
    // trusted-only token store — see pending-code.ts.
    pendingCodeStorage: browser.storage.local as unknown as PendingCodeStorage,
  };
}

/** Resolve the device-flow deps from `deps`, constructing production ones lazily. */
function resolveDeviceFlowDeps(deps: SwDeps): DeviceFlowDeps {
  return deps.deviceFlow ?? productionDeviceFlowDeps();
}

/** Production dependency wiring for the service-worker orchestration. */
function productionDeps(): SwDeps {
  return {
    fetchRawPrData,
    analyze: (input) => analyzeInOffscreen(input),
    // The reader's client reads through GithubUserTokenProvider — the SAME store
    // the device-flow poll persists into, with silent refresh — so a device-flow
    // sign-in makes the whole app work with no further wiring (KTD2: auth behind
    // the token seam).
    createClient: () => new GithubClient(makeUserTokenProvider()),
    submitReview: (client, params) => submitVerdictReview(client, params),
    deviceFlow: productionDeviceFlowDeps(),
  };
}

/**
 * In-flight Device Flow session state, held in SW memory. It is a best-effort
 * progress cache for the options page's status polling — NOT the source of
 * truth for "connected" (that is always "is a token stored", queried via
 * {@link GetAuthStateRequest}), so an evicted-and-restarted SW that loses this
 * state still reports the persisted token correctly. Only one flow runs at a
 * time; starting a new one aborts the previous poll.
 */
interface DeviceFlowSession {
  status: DeviceFlowStatus;
  controller: AbortController;
}

let deviceFlowSession: DeviceFlowSession | undefined;

/**
 * Start a Device Flow: resolve the client id (an explicit `clientId` on the
 * request overrides it), request a device code, and — on success — begin polling
 * in the background (persisting the token on completion). Returns the user-facing
 * code/URL for display. Any previous in-flight poll is aborted first so only one
 * runs at a time. Exported for direct testing.
 */
export async function startDeviceFlow(
  request: StartDeviceFlowRequest,
  deps: SwDeps,
): Promise<StartDeviceFlowResponse> {
  const flow = resolveDeviceFlowDeps(deps);
  // Abort any prior in-flight poll before starting a new flow, and clear any
  // stale pending user_code so the autofill content script never fills a code
  // from a superseded flow (a fresh one is written below once we have it).
  deviceFlowSession?.controller.abort();
  await clearPendingUserCode(flow.pendingCodeStorage);

  const clientId = request.clientId?.trim()
    ? request.clientId.trim()
    : await flow.resolveClientId();
  if (!clientId) {
    deviceFlowSession = undefined;
    return {
      ok: false,
      reason: 'no_client_id',
      error: 'No GitHub OAuth Client ID configured. Enter one below.',
    };
  }

  const codeResult = await flow.requestDeviceCode(clientId);
  if (!codeResult.ok) {
    deviceFlowSession = undefined;
    return { ok: false, reason: codeResult.reason, error: codeResult.message };
  }

  const { data } = codeResult;
  const controller = new AbortController();
  deviceFlowSession = { status: { state: 'pending' }, controller };

  // Publish the short display user_code for the `device-autofill` content script
  // to read on `github.com/login/device` (zero-typing connect). This is the
  // non-secret user_code only; the device_code stays in the SW.
  await setPendingUserCode(data.userCode, flow.pendingCodeStorage);

  // Poll in the background; the options page reads progress via GET_DEVICE_FLOW_STATUS.
  // `void` the promise deliberately: startDeviceFlow returns as soon as the code
  // is displayable; the poll outcome lands in `deviceFlowSession.status`.
  const session = deviceFlowSession;
  void flow
    .pollForAccessToken({
      clientId,
      deviceCode: data.deviceCode,
      interval: data.interval,
      expiresIn: data.expiresIn,
      signal: controller.signal,
    })
    .then((result) => {
      // Ignore if a newer flow superseded this one (its controller was aborted).
      if (deviceFlowSession !== session) return;
      deviceFlowSession.status = pollResultToStatus(result);
      // Clear the published user_code ONLY when it is genuinely spent/dead:
      // connected (used), denied, or expired. Do NOT clear on a transient
      // 'error' (network blip / 5xx) or 'aborted' (options page closed) — the
      // device authorization may still be valid and the user could still be
      // mid code-entry, so wiping it would needlessly break the autofill. A
      // superseding flow clears+rewrites the code; the TTL retires any leftover.
      if (
        result.status === 'connected' ||
        result.status === 'denied' ||
        result.status === 'expired'
      ) {
        void clearPendingUserCode(flow.pendingCodeStorage).catch(() => {});
      }
    })
    .catch((err: unknown) => {
      // A thrown poll error is transient — record it, but KEEP the pending code
      // so the autofill still works if the user is mid-flow on the device page.
      if (deviceFlowSession !== session) return;
      deviceFlowSession.status = {
        state: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
    });

  const response: StartDeviceFlowResponse = {
    ok: true,
    userCode: data.userCode,
    verificationUri: data.verificationUri,
    expiresIn: data.expiresIn,
    interval: data.interval,
  };
  if (data.verificationUriComplete !== undefined) {
    response.verificationUriComplete = data.verificationUriComplete;
  }
  return response;
}

/** Map a terminal/aborted poll result to the UI-facing status. */
function pollResultToStatus(result: PollResult): DeviceFlowStatus {
  switch (result.status) {
    case 'connected':
      return { state: 'connected' };
    case 'denied':
      return { state: 'denied' };
    case 'expired':
      return { state: 'expired' };
    case 'aborted':
      // A superseding flow aborted this one; treat as no-longer-pending.
      return { state: 'idle' };
    case 'error':
      return { state: 'error', error: result.message };
  }
}

/**
 * Handle one options→SW request (Device Flow sign-in). Kept separate from the
 * content→SW handler because the channels are distinct (`target: 'sw-options'`
 * vs `'sw'`) and carry different message unions. Exported for round-trip tests.
 */
export async function handleOptionsRequest(
  request: OptionsToSwRequest,
  deps: SwDeps = productionDeps(),
): Promise<StartDeviceFlowResponse | GetDeviceFlowStatusResponse | GetAuthStateResponse> {
  switch (request.type) {
    case 'pr-pilot/start-device-flow':
      return startDeviceFlow(request, deps);
    case 'pr-pilot/device-flow-status':
      return { ok: true, status: deviceFlowSession?.status ?? { state: 'idle' } };
    case 'pr-pilot/get-auth-state': {
      const token = await resolveDeviceFlowDeps(deps).tokenProvider.getToken();
      return { ok: true, connected: token !== undefined };
    }
  }
}

/**
 * U7 orchestration: submit the recorded verdicts as ONE batched GitHub review.
 * Split out (and exported) so tests can drive it with injected github fakes.
 *
 * The SW is stateless, so it re-fetches the PR's raw files (for their diff
 * patches) rather than holding the manifest. Anchoring maps each verdict's chunk
 * to a file path via the `chunkPaths` the content script sent (built from the
 * manifest it rendered), then to that file's first hunk line (or file-level).
 * {@link submitVerdictReview} handles HEAD revalidation and verdict-preserving
 * failure recovery — this wrapper only assembles its inputs.
 */
export async function submitReviewForRequest(
  request: SubmitReviewRequest,
  deps: SwDeps,
): Promise<SubmitVerdictReviewResult> {
  const client = deps.createClient();
  const raw = await deps.fetchRawPrData(
    client,
    request.pr.owner,
    request.pr.repo,
    request.pr.number,
  );
  const chunkPaths = request.chunkPaths;
  const params: SubmitVerdictReviewParams = {
    pr: request.pr,
    verdicts: request.verdicts,
    files: raw.files,
    chunkPath: (verdict: ReviewVerdict) => chunkPaths[verdict.chunkId],
  };
  if (request.body !== undefined) params.body = request.body;
  return deps.submitReview(client, params);
}

/**
 * Handle one content→SW request and produce the response. Pure with respect to
 * the messaging transport (returns the response object); the top-level listener
 * adapts it to `onMessage`. Exported for direct round-trip testing.
 */
export async function handleRequest(
  request: ContentToSwRequest,
  deps: SwDeps = productionDeps(),
): Promise<
  | GetManifestResponse
  | GetReviewStateResponse
  | SaveReviewStateResponse
  | SubmitReviewResponse
  | GetPendingDeviceCodeResponse
> {
  try {
    switch (request.type) {
      case 'pr-pilot/get-manifest': {
        try {
          const { manifest, intentFile } = await buildManifest(request.coordinates, deps);
          return intentFile !== undefined ? { ok: true, manifest, intentFile } : { ok: true, manifest };
        } catch (err) {
          // Install-gating (U3.1): a user-to-server token that reaches a repo the
          // GitHub App does not cover fails in one of two ways — a 403 "not
          // accessible by integration", OR (the common case on the initial PR
          // fetch) a 404 Not Found, since GitHub hides the existence of repos an
          // App installation can't see. Both mean the same thing to the user, so
          // surface the actionable install state (+ install link when a slug is
          // configured) instead of a bare error. The scrubbed message + install
          // URL carry no secret.
          if (isAppNotInstalledError(err) || isNotFoundError(err)) {
            const response: GetManifestResponse = {
              ok: false,
              error:
                "The PR Pilot GitHub App isn't installed on this repository, or its " +
                'installation doesn’t include it. Install or configure it (an org admin may need to), ' +
                'then reload — or paste a fine-grained token in the extension popup instead.',
              appNotInstalled: true,
            };
            const installUrl = await buildInstallUrl();
            if (installUrl !== undefined) response.installUrl = installUrl;
            return response;
          }
          throw err;
        }
      }
      case 'pr-pilot/get-review-state': {
        const state = (await loadReviewState(request.pr)) ?? { verdicts: [] };
        return { ok: true, state };
      }
      case 'pr-pilot/save-review-state': {
        await saveReviewState(request.pr, { verdicts: request.verdicts });
        return { ok: true };
      }
      case 'pr-pilot/submit-review': {
        // submitVerdictReview never throws for an expected failure — it returns a
        // typed result that preserves verdicts (head-moved / failed). An
        // UNEXPECTED throw still lands in the catch below as { ok:false }.
        const result = await submitReviewForRequest(request, deps);
        return { ok: true, result };
      }
      case 'pr-pilot/get-pending-device-code': {
        // The content script cannot read the trusted-only chrome.storage.local
        // (the token store pins it to TRUSTED_CONTEXTS), so the SW — a trusted
        // context — reads the pending display user_code and hands ONLY that short
        // code back. The secret device_code never leaves the SW. `null` when
        // absent or stale (TTL enforced by readPendingUserCode).
        const pending = await readPendingUserCode(
          resolveDeviceFlowDeps(deps).pendingCodeStorage,
        );
        return { code: pending?.code ?? null };
      }
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Register the content→SW message listener. Called synchronously at module load
 * (top level) so an evicted SW that is woken by a message still handles it.
 * Returns `true` if a listener was attached (a messaging context is present).
 */
export function registerMessageListener(deps: SwDeps = productionDeps()): boolean {
  const onMessage = browser.runtime?.onMessage;
  if (!onMessage?.addListener) return false;

  onMessage.addListener((message: unknown): Promise<unknown> | undefined => {
    // Returning a Promise tells webextension-polyfill to reply asynchronously;
    // returning undefined lets other listeners handle a message that is not ours.
    if (isContentToSwRequest(message)) return handleRequest(message, deps);
    if (isOptionsToSwRequest(message)) return handleOptionsRequest(message, deps);
    return undefined;
  });
  return true;
}

// Register synchronously at top level (no-op under Node/tests without a runtime).
registerMessageListener();
