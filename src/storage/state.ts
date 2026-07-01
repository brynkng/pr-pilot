/**
 * U2 — Review-state persistence (STUB; completed in U8).
 *
 * Review state must survive service-worker eviction mid-review, so it is never
 * held in SW memory — it lives in `chrome.storage.local` (KTD5). U2 provides the
 * minimal read/write seam the service worker relays through; U8 replaces the
 * body with content-hash-keyed verdict carry-forward and the delta-since-last-
 * look recap. The storage key scheme and the {@link ReviewState} shape are the
 * stable seam.
 *
 * `browser.*` (webextension-polyfill) is used for storage so the same code runs
 * unchanged on Firefox (KTD7).
 */

import browser from 'webextension-polyfill';
import type { PullRequestRef } from '../manifest-model/schema.js';
import type { ReviewState } from '../background/messages.js';

/** Namespace prefix for every review-state key in `chrome.storage.local`. */
export const REVIEW_STATE_PREFIX = 'review-state/' as const;

/** Deterministic per-PR storage key: `review-state/<owner>/<repo>/<number>`. */
export function reviewStateKey(pr: PullRequestRef): string {
  return `${REVIEW_STATE_PREFIX}${pr.owner}/${pr.repo}/${pr.number}`;
}

/**
 * The storage surface this module needs. `browser.storage.local` satisfies it;
 * tests inject a fake. Kept structural so it does not couple to the exact
 * `chrome`/`browser` StorageArea type across environments.
 */
export interface StateStorage {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string): Promise<void>;
}

/** Resolve the default storage area (`browser.storage.local`). */
function defaultStorage(): StateStorage {
  return browser.storage.local as unknown as StateStorage;
}

/**
 * Load persisted review state for a PR, or `undefined` when none is stored.
 * U8 will additionally reconcile stored chunk hashes against the fresh manifest;
 * U2 returns the raw stored record verbatim.
 */
export async function loadReviewState(
  pr: PullRequestRef,
  storage: StateStorage = defaultStorage(),
): Promise<ReviewState | undefined> {
  const key = reviewStateKey(pr);
  const record = await storage.get(key);
  const value = record[key];
  if (typeof value !== 'object' || value === null) return undefined;
  const verdicts = (value as { verdicts?: unknown }).verdicts;
  return { verdicts: Array.isArray(verdicts) ? (verdicts as ReviewState['verdicts']) : [] };
}

/**
 * Persist review state for a PR. Called on every verdict change so nothing lives
 * only in SW memory (KTD5). U8 adds content-hash keying/normalization.
 */
export async function saveReviewState(
  pr: PullRequestRef,
  state: ReviewState,
  storage: StateStorage = defaultStorage(),
): Promise<void> {
  await storage.set({ [reviewStateKey(pr)]: state });
}

/** Remove persisted state for a PR (e.g. on an explicit reset). */
export async function clearReviewState(
  pr: PullRequestRef,
  storage: StateStorage = defaultStorage(),
): Promise<void> {
  await storage.remove(reviewStateKey(pr));
}
