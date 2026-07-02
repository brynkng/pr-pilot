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
import {
  submitVerdictReview,
  type SubmitVerdictReviewParams,
  type SubmitVerdictReviewResult,
} from './github/reviews.js';
import { analyzeInOffscreen } from './offscreen-host.js';
import {
  isContentToSwRequest,
  type ContentToSwRequest,
  type GetManifestResponse,
  type GetReviewStateResponse,
  type PrCoordinates,
  type SaveReviewStateResponse,
  type SubmitReviewRequest,
  type SubmitReviewResponse,
} from './messages.js';
import { loadReviewState, saveReviewState } from '../storage/state.js';
import type { NarrativeManifest, ReviewVerdict } from '../manifest-model/schema.js';
import type { AnalysisInput } from '../analysis/types.js';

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
  ) => Promise<RawPrData>;
  analyze: (input: AnalysisInput) => Promise<NarrativeManifest>;
  createClient: () => GithubClient;
  /** Submit recorded verdicts as ONE batched review (U7). */
  submitReview: (
    client: GithubClient,
    params: SubmitVerdictReviewParams,
  ) => Promise<SubmitVerdictReviewResult>;
}

export async function buildManifest(
  coordinates: PrCoordinates,
  deps: SwDeps,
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

/** Production dependency wiring for the service-worker orchestration. */
function productionDeps(): SwDeps {
  return {
    fetchRawPrData,
    analyze: (input) => analyzeInOffscreen(input),
    createClient: () => new GithubClient(new PatTokenProvider()),
    submitReview: (client, params) => submitVerdictReview(client, params),
  };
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
> {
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
      case 'pr-narrative-reader/submit-review': {
        // submitVerdictReview never throws for an expected failure — it returns a
        // typed result that preserves verdicts (head-moved / failed). An
        // UNEXPECTED throw still lands in the catch below as { ok:false }.
        const result = await submitReviewForRequest(request, deps);
        return { ok: true, result };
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
    if (!isContentToSwRequest(message)) return undefined; // not ours; let others handle
    // Returning a Promise tells webextension-polyfill to reply asynchronously.
    return handleRequest(message, deps);
  });
  return true;
}

// Register synchronously at top level (no-op under Node/tests without a runtime).
registerMessageListener();
