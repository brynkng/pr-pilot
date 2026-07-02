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
import type { SubmitVerdictReviewResult } from './github/reviews.js';

/** Discriminators for every content→SW message. */
export const GET_MANIFEST = 'pr-narrative-reader/get-manifest' as const;
export const GET_REVIEW_STATE = 'pr-narrative-reader/get-review-state' as const;
export const SAVE_REVIEW_STATE = 'pr-narrative-reader/save-review-state' as const;
export const SUBMIT_REVIEW = 'pr-narrative-reader/submit-review' as const;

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

/** The union of every content→SW request. */
export type ContentToSwRequest =
  | GetManifestRequest
  | GetReviewStateRequest
  | SaveReviewStateRequest
  | SubmitReviewRequest;

/** Minimal persisted review state (content-hash-keyed detail is U8). */
export interface ReviewState {
  verdicts: ReviewVerdict[];
}

/** The SW's response to {@link GetManifestRequest}. */
export type GetManifestResponse =
  | { ok: true; manifest: NarrativeManifest }
  | { ok: false; error: string };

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

/** Type guard: a well-formed content→SW request of any kind. */
export function isContentToSwRequest(value: unknown): value is ContentToSwRequest {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v['target'] !== 'sw') return false;
  return (
    v['type'] === GET_MANIFEST ||
    v['type'] === GET_REVIEW_STATE ||
    v['type'] === SAVE_REVIEW_STATE ||
    v['type'] === SUBMIT_REVIEW
  );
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
