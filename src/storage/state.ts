/**
 * U8 — Review-state persistence + content-hash carry-forward reconciliation.
 *
 * Review state must survive service-worker eviction mid-review, so it is never
 * held in SW memory — it lives in `chrome.storage.local` (KTD5). This module
 * owns both halves of that contract:
 *  - the per-PR read/write seam the service worker relays through
 *    ({@link loadReviewState} / {@link saveReviewState}); and
 *  - the reopen reconciliation ({@link reconcileReviewState}) that carries a
 *    reviewer's prior verdicts forward onto a freshly-rebuilt manifest and
 *    surfaces the "delta since you last looked" recap (R12/R13).
 *
 * Carry-forward is **contentHash-primary** (Open Question #2, resolved): a stored
 * verdict carries forward ONLY when a chunk in the fresh manifest has a
 * byte-identical `contentHash` (raw post-change bytes — U4/`segment.ts`). The
 * stored chunk *id* (`path#line`) is NOT the match key, so an unrelated nearby
 * force-push that shifts line numbers (and thus ids) still carries the verdict
 * forward; a real content edit changes the hash, so the verdict is dropped and
 * the chunk is flagged for re-review — a changed chunk is never silently carried
 * as approved.
 *
 * `browser.*` (webextension-polyfill) is used for storage so the same code runs
 * unchanged on Firefox (KTD7). {@link reconcileReviewState} is pure (no storage,
 * no `browser`) so the content script can run it against the manifest it holds.
 */

import browser from 'webextension-polyfill';
import type {
  Chunk,
  NarrativeManifest,
  PullRequestRef,
  ReviewVerdict,
  ReviewVerdictKind,
} from '../manifest-model/schema.js';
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
 * Returns the raw stored record; the content script reconciles it against the
 * fresh manifest via {@link reconcileReviewState} on reopen.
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
 * only in SW memory (KTD5). Each verdict already carries its chunk content hash
 * (recorded by the verdict UI, U7), which is what {@link reconcileReviewState}
 * matches on at reopen.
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

// ---------------------------------------------------------------------------
// Reopen reconciliation (contentHash-primary carry-forward) — R12/R13
// ---------------------------------------------------------------------------

/**
 * A stored verdict whose reviewed content is NOT present unchanged in the
 * freshly-rebuilt manifest — the chunk's content changed or the chunk was
 * removed since the verdict was recorded. Its verdict is deliberately NOT
 * carried forward (a changed chunk is never silently carried as approved, KTD5);
 * the recap surfaces it so the reviewer takes another look (R13).
 */
export interface StaleVerdict {
  /** The chunk id the verdict was recorded against (`path#line` at record time). */
  chunkId: string;
  /** Repo-relative path derived from the stored chunk id, for the recap label. */
  path: string;
  /** The verdict kind that had been recorded (approve / request-changes / comment). */
  kind: ReviewVerdictKind;
}

/**
 * Outcome of reconciling stored review state against a freshly-built manifest.
 * `carried` seeds the manifest's verdicts (so the verdict UI shows them as
 * already-recorded); `stale` + `hadPriorState` drive the re-entry recap.
 */
export interface ReconcileResult {
  /**
   * Verdicts to carry forward, each re-anchored to the CURRENT chunk id and hash
   * for a chunk whose content is byte-identical to when the verdict was recorded.
   * Re-anchoring (not reusing the stored id) keeps them aligned with the fresh
   * manifest after line shifts moved a chunk's `path#line` id.
   */
  carried: ReviewVerdict[];
  /** Stored verdicts that did not carry (content changed, or chunk removed). */
  stale: StaleVerdict[];
  /** Whether any prior state existed at all — drives whether a recap is shown. */
  hadPriorState: boolean;
}

/**
 * Recover the repo-relative path from a chunk id. Segment ids are
 * `${path}#${startLine}` (U4/`segment.ts`); the path is everything before the
 * final `#`. Falls back to the whole id if there is no separator.
 */
function pathFromChunkId(chunkId: string): string {
  const sep = chunkId.lastIndexOf('#');
  return sep > 0 ? chunkId.slice(0, sep) : chunkId;
}

/**
 * Reconcile stored review state against a freshly-built manifest (R12/R13).
 *
 * Pure and storage-free so the content script can run it against the manifest it
 * already holds. Matching is **contentHash-primary**: a stored verdict carries
 * forward iff a fresh chunk has an identical `contentHash`. On a match the
 * verdict is re-anchored to that chunk's current id + hash; otherwise it is
 * reported stale (its reviewed content changed or vanished) and dropped.
 *
 * When several fresh chunks share a content hash (e.g. two byte-identical
 * files), matching is deterministic: prefer the chunk whose id equals the stored
 * id, else the first in manifest order, and never claim one fresh chunk for two
 * stored verdicts.
 */
export function reconcileReviewState(
  manifest: NarrativeManifest,
  stored: ReviewState | undefined,
): ReconcileResult {
  const storedVerdicts = stored?.verdicts ?? [];
  const hadPriorState = storedVerdicts.length > 0;

  // Index fresh chunks by contentHash, preserving manifest order within a hash.
  const byHash = new Map<string, Chunk[]>();
  for (const chunk of manifest.chunks) {
    const list = byHash.get(chunk.contentHash);
    if (list) list.push(chunk);
    else byHash.set(chunk.contentHash, [chunk]);
  }

  const usedChunkIds = new Set<string>();
  const carried: ReviewVerdict[] = [];
  const stale: StaleVerdict[] = [];

  for (const verdict of storedVerdicts) {
    const candidates = byHash.get(verdict.chunkContentHash);
    const match =
      candidates &&
      (candidates.find((c) => c.id === verdict.chunkId && !usedChunkIds.has(c.id)) ??
        candidates.find((c) => !usedChunkIds.has(c.id)));

    if (match) {
      usedChunkIds.add(match.id);
      const forwarded: ReviewVerdict = {
        chunkId: match.id,
        chunkContentHash: match.contentHash,
        kind: verdict.kind,
      };
      if (verdict.note !== undefined) forwarded.note = verdict.note;
      carried.push(forwarded);
    } else {
      stale.push({
        chunkId: verdict.chunkId,
        path: pathFromChunkId(verdict.chunkId),
        kind: verdict.kind,
      });
    }
  }

  return { carried, stale, hadPriorState };
}
