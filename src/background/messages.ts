/**
 * U2 — Content-script ↔ service-worker message contract.
 *
 * The content script never fetches `api.github.com` (CORS — KTD1) and never sees
 * the token (KTD2); it asks the service worker to do all privileged work and
 * hand back a finished {@link NarrativeManifest}. These are the typed request /
 * response shapes for that channel, shared by both ends so the contract is
 * enforced at compile time on the sender and the receiver.
 *
 * All messages are discriminated on `type`. Requests carry `target: 'sw'` so the
 * service worker can distinguish content-script traffic from the offscreen
 * traffic (`target: 'offscreen'`) it also relays.
 */

import type { NarrativeManifest, PullRequestRef, ReviewVerdict } from '../manifest-model/schema.js';
import type { IntentFile } from '../manifest-model/intent.js';
import type { SubmitVerdictReviewResult } from './github/reviews.js';

/** Discriminators for every content→SW message. */
export const GET_MANIFEST = 'pr-pilot/get-manifest' as const;
export const GET_REVIEW_STATE = 'pr-pilot/get-review-state' as const;
export const SAVE_REVIEW_STATE = 'pr-pilot/save-review-state' as const;
export const SUBMIT_REVIEW = 'pr-pilot/submit-review' as const;
/**
 * Content→SW: the `device-autofill` content script asks the service worker for
 * the pending display `user_code` (zero-typing connect). The SW is a trusted
 * context and CAN read `chrome.storage.local` (which is pinned trusted-only by
 * the token store — see `auth.ts`), whereas the content script cannot; so the SW
 * brokers the code. ONLY the short display code (e.g. `WDJB-MJHT`) is ever
 * returned — never the secret `device_code`.
 */
export const GET_PENDING_DEVICE_CODE = 'pr-pilot/get-pending-device-code' as const;

/**
 * Popup→content discriminator: ask the content script on a specific tab to
 * force-open the overlay for the PR it is on, bypassing the auto-open
 * preference. Carries `target: 'content'` so it never collides with the
 * content→SW (`'sw'`) or options→SW (`'sw-options'`) channels. Sent via
 * `chrome.tabs.sendMessage` to the active tab, not `runtime.sendMessage`.
 */
export const OPEN_OVERLAY = 'pr-pilot/open-overlay' as const;

/**
 * Discriminators for the options→SW channel (GitHub Device Flow sign-in).
 * These carry `target: 'sw-options'` (NOT `'sw'`) so they never collide with the
 * content→SW traffic: the content script does device work through neither, and
 * device flow must run in the SW (the only context that persists the token).
 */
export const START_DEVICE_FLOW = 'pr-pilot/start-device-flow' as const;
export const GET_DEVICE_FLOW_STATUS = 'pr-pilot/device-flow-status' as const;
export const GET_AUTH_STATE = 'pr-pilot/get-auth-state' as const;

/**
 * PR coordinates the content script derives from the page and sends to the SW.
 * `headSha` is optional: the content script supplies it when it can read it from
 * the DOM, but the SW re-derives the authoritative HEAD from the GitHub API
 * regardless (it never trusts the page for the pinned sha).
 */
export interface PrCoordinates {
  owner: string;
  repo: string;
  number: number;
  /** HEAD sha read from the page, if available (advisory only). */
  headSha?: string;
}

/** Ask the SW to fetch + analyze a PR and return its manifest. */
export interface GetManifestRequest {
  type: typeof GET_MANIFEST;
  target: 'sw';
  coordinates: PrCoordinates;
}

/** Ask the SW for any persisted review state for a PR (U8 fills the shape). */
export interface GetReviewStateRequest {
  type: typeof GET_REVIEW_STATE;
  target: 'sw';
  pr: PullRequestRef;
}

/** Persist review verdicts/progress for a PR (stub relay in U2; U8 completes). */
export interface SaveReviewStateRequest {
  type: typeof SAVE_REVIEW_STATE;
  target: 'sw';
  pr: PullRequestRef;
  verdicts: ReviewVerdict[];
}

/**
 * Ask the SW to submit the recorded verdicts as ONE batched GitHub review (U7).
 * The content script never fetches GitHub (CORS — KTD1) and never sees the token
 * (KTD2), so it hands the verdicts + PR identity to the SW, which does the hunk
 * anchoring, HEAD revalidation, and the single POST. `pr.headSha` is the sha the
 * manifest (and thus the verdicts) was built against — the SW revalidates the
 * live HEAD against it (KTD6, submit-time revalidation Open Question).
 */
export interface SubmitReviewRequest {
  type: typeof SUBMIT_REVIEW;
  target: 'sw';
  pr: PullRequestRef;
  verdicts: ReviewVerdict[];
  /**
   * Map of chunk id → repo-relative file path, so the SW can anchor each
   * verdict's comment to the right file's diff hunk without re-deriving the
   * (stateless) manifest. The content script builds this from the manifest it
   * rendered; the SW re-fetches only the raw file patches (for hunk lines).
   */
  chunkPaths: Record<string, string>;
  /** Optional top-level review body. */
  body?: string;
}

/**
 * Ask the SW for the pending display `user_code` to auto-fill on
 * `github.com/login/device`. Carries no payload beyond the discriminator +
 * target; the SW reads the pending code from its trusted `chrome.storage.local`.
 */
export interface GetPendingDeviceCodeRequest {
  type: typeof GET_PENDING_DEVICE_CODE;
  target: 'sw';
}

/**
 * Popup→content: force-open the overlay on the tab this message is delivered to.
 * No payload beyond the discriminator + target; the content script re-derives the
 * PR coordinates from its own page.
 */
export interface OpenOverlayRequest {
  type: typeof OPEN_OVERLAY;
  target: 'content';
}

/** Narrowing guard for a popup→content open-overlay request. */
export function isOpenOverlayRequest(value: unknown): value is OpenOverlayRequest {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return v['target'] === 'content' && v['type'] === OPEN_OVERLAY;
}

/** The union of every content→SW request. */
export type ContentToSwRequest =
  | GetManifestRequest
  | GetReviewStateRequest
  | SaveReviewStateRequest
  | SubmitReviewRequest
  | GetPendingDeviceCodeRequest;

/** Minimal persisted review state (content-hash-keyed detail is U8). */
export interface ReviewState {
  verdicts: ReviewVerdict[];
}

/**
 * The SW's response to {@link GetManifestRequest}. On failure `error` is a
 * scrubbed, human-readable message. When the failure is specifically "the GitHub
 * App is not installed on this repo" (U3.1 install-gating), `appNotInstalled` is
 * set so the overlay renders an actionable install prompt; `installUrl` is the
 * `github.com/apps/<slug>/installations/new` link when a slug is configured
 * (omitted otherwise). Neither carries any token/secret.
 *
 * `intentFile` (feat/author-mode-annotations, R6 two-writer reconcile) carries
 * the SAME committed `docs/intent/<branch>.json` the SW fetched and fed to
 * offscreen analysis (parsed + validated), when one exists for this PR. This
 * lets the content script's author mode reconcile local edits against it at
 * export time (`AuthorModeController`'s `resolveExistingIntent`) instead of
 * exporting local-edits-only. Omitted when no intent file was found, or it
 * failed validation (the same tolerant, never-throw posture the offscreen
 * merge already has — a malformed intent file degrades to "as if absent"
 * here too).
 */
export type GetManifestResponse =
  | { ok: true; manifest: NarrativeManifest; intentFile?: IntentFile }
  | { ok: false; error: string; appNotInstalled?: boolean; installUrl?: string };

/** The SW's response to {@link GetReviewStateRequest}. */
export type GetReviewStateResponse =
  | { ok: true; state: ReviewState }
  | { ok: false; error: string };

/** The SW's response to {@link SaveReviewStateRequest}. */
export type SaveReviewStateResponse = { ok: true } | { ok: false; error: string };

/**
 * The SW's response to {@link SubmitReviewRequest} (U7). On `ok` it carries the
 * full {@link SubmitVerdictReviewResult} (submitted / head-moved / failed) so the
 * content UI reacts precisely — surface the review URL, warn on a moved HEAD, or
 * keep the verdicts and offer re-submit on failure. `ok:false` is reserved for
 * an UNEXPECTED throw in the handler (verdicts are still safe in storage).
 */
export type SubmitReviewResponse =
  | { ok: true; result: SubmitVerdictReviewResult }
  | { ok: false; error: string };

/**
 * The SW's response to {@link GetPendingDeviceCodeRequest}: the short display
 * `user_code` when one is pending and fresh, else `null` (absent/stale). This is
 * the ONLY device-flow value the content script ever receives — the secret
 * `device_code` never appears here and stays in the SW.
 */
export type GetPendingDeviceCodeResponse = { code: string | null };

/** Type guard: a well-formed content→SW request of any kind. */
export function isContentToSwRequest(value: unknown): value is ContentToSwRequest {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v['target'] !== 'sw') return false;
  return (
    v['type'] === GET_MANIFEST ||
    v['type'] === GET_REVIEW_STATE ||
    v['type'] === SAVE_REVIEW_STATE ||
    v['type'] === SUBMIT_REVIEW ||
    v['type'] === GET_PENDING_DEVICE_CODE
  );
}

/** Narrowing guard for a get-pending-device-code request specifically. */
export function isGetPendingDeviceCodeRequest(
  value: unknown,
): value is GetPendingDeviceCodeRequest {
  return isContentToSwRequest(value) && value.type === GET_PENDING_DEVICE_CODE;
}

/** Narrowing guard for a get-manifest request specifically. */
export function isGetManifestRequest(value: unknown): value is GetManifestRequest {
  if (!isContentToSwRequest(value) || value.type !== GET_MANIFEST) return false;
  const c = value.coordinates as unknown;
  if (typeof c !== 'object' || c === null) return false;
  const coord = c as Record<string, unknown>;
  return (
    typeof coord['owner'] === 'string' &&
    typeof coord['repo'] === 'string' &&
    typeof coord['number'] === 'number'
  );
}

/** Whether `value` is a well-formed {@link PullRequestRef} (all fields present). */
export function isPullRequestRef(value: unknown): value is PullRequestRef {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['owner'] === 'string' &&
    typeof v['repo'] === 'string' &&
    typeof v['number'] === 'number' &&
    typeof v['headSha'] === 'string'
  );
}

/**
 * Narrowing guard for a submit-review request (U7). Validates the PR ref (the SW
 * uses it to fetch/POST) and that `verdicts` is an array; individual verdict
 * shapes are trusted from our own content script (they originate in the UI).
 */
export function isSubmitReviewRequest(value: unknown): value is SubmitReviewRequest {
  if (!isContentToSwRequest(value) || value.type !== SUBMIT_REVIEW) return false;
  const v = value as unknown as Record<string, unknown>;
  const paths = v['chunkPaths'];
  return (
    isPullRequestRef(v['pr']) &&
    Array.isArray(v['verdicts']) &&
    typeof paths === 'object' &&
    paths !== null
  );
}

// ---------------------------------------------------------------------------
// Options → SW channel: GitHub Device Flow sign-in.
//
// The options page cannot poll GitHub itself for the token (the token must be
// persisted by the SW, the only reader), so it asks the SW to run the flow. The
// SW starts polling in the background and reports progress via a status message
// the options page polls (kept simple + robust to an evicted-and-woken SW: the
// authoritative signal is always "is a token now present", not SW memory).
// ---------------------------------------------------------------------------

/**
 * Options → SW: begin a Device Flow. The SW requests a device code, returns the
 * `userCode`/`verificationUri` for display, and starts polling in the
 * background. An optional `clientId` overrides the resolved one for this run
 * (used when the baked-in constant is empty and the user typed an ID).
 */
export interface StartDeviceFlowRequest {
  type: typeof START_DEVICE_FLOW;
  target: 'sw-options';
  /** Explicit client id for this run; when omitted the SW resolves one. */
  clientId?: string;
}

/** Options → SW: ask for the current Device Flow poll status. */
export interface GetDeviceFlowStatusRequest {
  type: typeof GET_DEVICE_FLOW_STATUS;
  target: 'sw-options';
}

/** Options → SW: ask whether a token is currently stored (connection state). */
export interface GetAuthStateRequest {
  type: typeof GET_AUTH_STATE;
  target: 'sw-options';
}

/** The union of every options→SW request. */
export type OptionsToSwRequest =
  | StartDeviceFlowRequest
  | GetDeviceFlowStatusRequest
  | GetAuthStateRequest;

/**
 * The SW's response to {@link StartDeviceFlowRequest}. On `ok` it carries the
 * user-facing code + verification URL to display and begins polling; the token
 * itself never appears here. `no_client_id` is called out so the options page
 * can steer the user to the Client ID field.
 */
export type StartDeviceFlowResponse =
  | {
      ok: true;
      userCode: string;
      verificationUri: string;
      /** Prefilled verification URL, when GitHub provided one. */
      verificationUriComplete?: string;
      /** Seconds the code stays valid (for a UI countdown). */
      expiresIn: number;
      /** Poll interval in seconds. */
      interval: number;
    }
  | { ok: false; reason: 'no_client_id' | 'network' | 'http'; error: string };

/**
 * Poll status the options page reads. Mirrors the device-flow poll states plus
 * `idle` (no flow started). `connected` means the token is persisted and the
 * reader will "just work". No token value is ever included.
 */
export type DeviceFlowStatus =
  | { state: 'idle' }
  | { state: 'pending' }
  | { state: 'connected' }
  | { state: 'denied' }
  | { state: 'expired' }
  | { state: 'error'; error: string };

/** The SW's response to {@link GetDeviceFlowStatusRequest}. */
export type GetDeviceFlowStatusResponse = { ok: true; status: DeviceFlowStatus };

/** The SW's response to {@link GetAuthStateRequest}: is a token stored? */
export type GetAuthStateResponse = { ok: true; connected: boolean };

/** Type guard: a well-formed options→SW request of any kind. */
export function isOptionsToSwRequest(value: unknown): value is OptionsToSwRequest {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v['target'] !== 'sw-options') return false;
  return (
    v['type'] === START_DEVICE_FLOW ||
    v['type'] === GET_DEVICE_FLOW_STATUS ||
    v['type'] === GET_AUTH_STATE
  );
}
