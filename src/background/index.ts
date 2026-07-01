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
 *   parse PR coordinates → new GithubClient(new PatTokenProvider())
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
import { PatTokenProvider } from './github/auth.js';
import { GithubClient } from './github/client.js';
import { fetchRawPrData, type RawPrData } from './github/pulls.js';
import { analyzeInOffscreen } from './offscreen-host.js';
import {
  isContentToSwRequest,
  type ContentToSwRequest,
  type GetManifestResponse,
  type GetReviewStateResponse,
  type PrCoordinates,
  type SaveReviewStateResponse,
} from './messages.js';
import { loadReviewState, saveReviewState } from '../storage/state.js';
import type { NarrativeManifest } from '../manifest-model/schema.js';
import type { AnalysisInput } from '../analysis/types.js';

/**
 * Fetch a PR's raw inputs and analyze them into a manifest. Split out (and
 * exported) so tests can drive the orchestration with injected github/offscreen
 * fakes without touching the messaging layer.
 *
 * `RawPrData` is structurally identical to `AnalysisInput`, so it is forwarded to
 * the offscreen document directly (the `satisfies` makes the handoff explicit).
 */
export async function buildManifest(
  coordinates: PrCoordinates,
  deps: {
    fetchRawPrData: (
      client: GithubClient,
      owner: string,
      repo: string,
      number: number,
    ) => Promise<RawPrData>;
    analyze: (input: AnalysisInput) => Promise<NarrativeManifest>;
    createClient: () => GithubClient;
  },
): Promise<NarrativeManifest> {
  const client = deps.createClient();
  const raw = await deps.fetchRawPrData(
    client,
    coordinates.owner,
    coordinates.repo,
    coordinates.number,
  );
  const input = raw satisfies AnalysisInput;
  return deps.analyze(input);
}

/** Production dependency wiring for {@link buildManifest}. */
function productionDeps(): Parameters<typeof buildManifest>[1] {
  return {
    fetchRawPrData,
    analyze: (input) => analyzeInOffscreen(input),
    createClient: () => new GithubClient(new PatTokenProvider()),
  };
}

/**
 * Handle one content→SW request and produce the response. Pure with respect to
 * the messaging transport (returns the response object); the top-level listener
 * adapts it to `onMessage`. Exported for direct round-trip testing.
 */
export async function handleRequest(
  request: ContentToSwRequest,
  deps: Parameters<typeof buildManifest>[1] = productionDeps(),
): Promise<GetManifestResponse | GetReviewStateResponse | SaveReviewStateResponse> {
  try {
    switch (request.type) {
      case 'pr-narrative-reader/get-manifest': {
        const manifest = await buildManifest(request.coordinates, deps);
        return { ok: true, manifest };
      }
      case 'pr-narrative-reader/get-review-state': {
        const state = (await loadReviewState(request.pr)) ?? { verdicts: [] };
        return { ok: true, state };
      }
      case 'pr-narrative-reader/save-review-state': {
        await saveReviewState(request.pr, { verdicts: request.verdicts });
        return { ok: true };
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
export function registerMessageListener(
  deps: Parameters<typeof buildManifest>[1] = productionDeps(),
): boolean {
  const onMessage = browser.runtime?.onMessage;
  if (!onMessage?.addListener) return false;

  onMessage.addListener((message: unknown): Promise<unknown> | undefined => {
    if (!isContentToSwRequest(message)) return undefined; // not ours; let others handle
    // Returning a Promise tells webextension-polyfill to reply asynchronously.
    return handleRequest(message, deps);
  });
  return true;
}

// Register synchronously at top level (no-op under Node/tests without a runtime).
registerMessageListener();
