/**
 * U3 — Review submission (STUB; completed in U7).
 *
 * This module owns the single batched `POST /repos/{o}/{r}/pulls/{n}/reviews`
 * that turns a reviewer's recorded verdicts into one GitHub review with inline
 * comments (KTD6, R14/R15). U3 defines only the typed seam; U7 fills in the
 * body: submit-time HEAD revalidation, verdict-preservation on a 422, and
 * surfacing the chosen anchor to the reviewer.
 *
 * NOTE (deliberately deferred to U7): hunk anchoring lives in
 * `src/background/diff/hunks.ts`. There is intentionally NO `parseHunks` here
 * and NO line/side computation — comments arrive already anchored (`line`/`side`
 * for hunk lines, or `subject_type: 'file'` for whole-file). Building the hunk
 * parser and the off-hunk fallback is U7's job, not U3's.
 */

import type { GithubClient } from './client.js';

/** The GitHub review event, mapped from a {@link ReviewVerdictKind} (U1). */
export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

/**
 * A single inline (or whole-file) review comment, pre-anchored by U7. Shaped to
 * the Reviews API `comments[]` entry: `line`/`side` for a diff-hunk line, or
 * `subject_type: 'file'` for a whole-file comment. U3 does not compute these —
 * it only carries them into the POST body.
 */
export interface ReviewComment {
  /** Repo-relative file path the comment attaches to. */
  path: string;
  /** Plain-text comment body. */
  body: string;
  /** 1-based line in the diff hunk (omit for a whole-file comment). */
  line?: number;
  /** Diff side for `line` (GitHub default is RIGHT). */
  side?: 'LEFT' | 'RIGHT';
  /** Set to `'file'` for a whole-file comment (no `line`). */
  subjectType?: 'file';
}

/** Input to {@link submitReview}: everything the single batched POST needs. */
export interface SubmitReviewInput {
  owner: string;
  repo: string;
  /** PR number. */
  number: number;
  /**
   * HEAD sha to pin the review to. U7 revalidates this at submit time so a
   * review never lands on a stale revision (Open Question: submit-time
   * revalidation).
   */
  commitId: string;
  /** The overall review verdict. */
  event: ReviewEvent;
  /** Optional top-level review body. */
  body?: string;
  /** Inline/whole-file comments, batched into this one POST (KTD6). */
  comments?: ReviewComment[];
}

/** Result of a review submission. */
export interface SubmitReviewResult {
  /** The created review's id. */
  id: number;
  /** The review's URL on GitHub. */
  htmlUrl: string;
}

/**
 * Submit ONE GitHub review batching `event` + all inline comments (KTD6).
 *
 * STUB: the signature and the single-POST contract are fixed here; U7 implements
 * submit-time HEAD revalidation, the 422 verdict-preservation/re-submit path,
 * and reviewer-facing anchor surfacing. The minimal body below performs the
 * batched POST so the seam is callable, but the resilience logic is U7's.
 *
 * @throws {GithubApiError} scrubbed, on a non-OK response (e.g. a 422 from an
 *   off-hunk anchor or stale `commitId` — U7 turns this into recovery).
 */
export async function submitReview(
  client: GithubClient,
  input: SubmitReviewInput,
): Promise<SubmitReviewResult> {
  // U7 will wrap this with revalidation + failure recovery. Kept minimal here.
  const payload: Record<string, unknown> = {
    commit_id: input.commitId,
    event: input.event,
  };
  if (input.body !== undefined) payload['body'] = input.body;
  if (input.comments && input.comments.length > 0) {
    payload['comments'] = input.comments.map((comment) => {
      const entry: Record<string, unknown> = { path: comment.path, body: comment.body };
      if (comment.subjectType === 'file') {
        entry['subject_type'] = 'file';
      } else if (comment.line !== undefined) {
        entry['line'] = comment.line;
        if (comment.side !== undefined) entry['side'] = comment.side;
      }
      return entry;
    });
  }

  const response = await client.requestJson<{ id: number; html_url: string }>(
    `/repos/${input.owner}/${input.repo}/pulls/${input.number}/reviews`,
    { method: 'POST', body: JSON.stringify(payload) },
  );
  return { id: response.id, htmlUrl: response.html_url };
}
