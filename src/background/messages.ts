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

/** Discriminators for every content→SW message. */
export const GET_MANIFEST = 'pr-narrative-reader/get-manifest' as const;
export const GET_REVIEW_STATE = 'pr-narrative-reader/get-review-state' as const;
export const SAVE_REVIEW_STATE = 'pr-narrative-reader/save-review-state' as const;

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

/** The union of every content→SW request. */
export type ContentToSwRequest =
  | GetManifestRequest
  | GetReviewStateRequest
  | SaveReviewStateRequest;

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

/** Type guard: a well-formed content→SW request of any kind. */
export function isContentToSwRequest(value: unknown): value is ContentToSwRequest {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v['target'] !== 'sw') return false;
  return (
    v['type'] === GET_MANIFEST ||
    v['type'] === GET_REVIEW_STATE ||
    v['type'] === SAVE_REVIEW_STATE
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
