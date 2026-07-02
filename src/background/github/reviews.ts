/**
 * U7 — Review submission (verdicts → ONE batched GitHub review).
 *
 * This module owns the single batched `POST /repos/{o}/{r}/pulls/{n}/reviews`
 * that turns a reviewer's recorded verdicts (U1 {@link ReviewVerdict}) into one
 * GitHub review with inline comments (KTD6, R14/R15). Two layers:
 *
 *  1. {@link submitReview} — the low-level batched POST. Comments arrive already
 *     anchored (`line`/`side` for a hunk line, or `subject_type: file`); it maps
 *     them to the Reviews API body and issues the single POST (U3 seam, kept).
 *  2. {@link submitVerdictReview} — the U7 orchestration. Given the recorded
 *     verdicts + the PR's fetched files' patches, it: derives the review `event`;
 *     anchors each commenting verdict to a diff-hunk line of its file via the
 *     hunk parser (falling back to whole-file when the file has no anchorable
 *     line); revalidates the PR HEAD at submit time; and returns a TYPED result
 *     that never loses the reviewer's verdicts on failure (KTD6 Open Questions).
 *
 * Failure/staleness contract (KTD6, U7 Open Questions):
 *  - **Submit-time HEAD revalidation.** The review is pinned to the PR's *live*
 *    HEAD sha (re-fetched here, never trusting the page or a stale manifest). If
 *    that sha differs from the manifest's `pr.headSha`, we do NOT silently submit
 *    against a stale revision — we return `{ status: 'head-moved' }` carrying the
 *    new sha so the caller can warn and re-submit against it.
 *  - **Verdict preservation on 422 / any failure.** One off-hunk anchor or a
 *    stale `commit_id` 422s the *entire* batched review. On any failure we return
 *    `{ status: 'failed' }` carrying the original verdicts (and the anchored
 *    comments) so the caller keeps them in storage and can re-submit without
 *    redoing the walk.
 */

import type { GithubClient } from './client.js';
import { GithubApiError } from './client.js';
import { fetchPullRef } from './pulls.js';
import { firstAnchorForFile } from '../diff/hunks.js';
import type {
  PullRequestRef,
  ReviewVerdict,
  ReviewVerdictKind,
} from '../../manifest-model/schema.js';

/** The GitHub review event, mapped from a {@link ReviewVerdictKind} (U1). */
export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

/**
 * A single inline (or whole-file) review comment, pre-anchored by U7. Shaped to
 * the Reviews API `comments[]` entry: `line`/`side` for a diff-hunk line, or
 * `subject_type: 'file'` for a whole-file comment. {@link submitReview} does not
 * compute these — it only carries them into the POST body.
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
   * HEAD sha to pin the review to. {@link submitVerdictReview} revalidates this
   * at submit time so a review never lands on a stale revision (Open Question:
   * submit-time revalidation).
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
 * The single-POST contract lives here; {@link submitVerdictReview} wraps it with
 * anchoring, event derivation, HEAD revalidation, and failure recovery.
 *
 * @throws {GithubApiError} scrubbed, on a non-OK response (e.g. a 422 from an
 *   off-hunk anchor or stale `commitId`).
 */
export async function submitReview(
  client: GithubClient,
  input: SubmitReviewInput,
): Promise<SubmitReviewResult> {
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

// ---------------------------------------------------------------------------
// U7 orchestration: verdicts → anchored, batched review with recovery
// ---------------------------------------------------------------------------

/** Reviews API event mapping precedence rank (higher wins). */
const EVENT_RANK: Readonly<Record<ReviewEvent, number>> = {
  COMMENT: 0,
  APPROVE: 1,
  REQUEST_CHANGES: 2,
};

/**
 * Derive the single review `event` from the set of recorded verdict kinds
 * (KTD6, U7): ANY `request-changes` → `REQUEST_CHANGES`; else an explicit
 * `approve` with no `request-changes` → `APPROVE`; else (only comments, or no
 * verdicts) → `COMMENT`. A whole review can carry only one event, so the most
 * blocking verdict wins.
 */
export function deriveReviewEvent(kinds: Iterable<ReviewVerdictKind>): ReviewEvent {
  let event: ReviewEvent = 'COMMENT';
  for (const kind of kinds) {
    const candidate: ReviewEvent =
      kind === 'request-changes' ? 'REQUEST_CHANGES' : kind === 'approve' ? 'APPROVE' : 'COMMENT';
    if (EVENT_RANK[candidate] > EVENT_RANK[event]) event = candidate;
  }
  return event;
}

/**
 * The minimal per-file diff view {@link submitVerdictReview} needs to anchor a
 * chunk's comment: a repo-relative path and its unified-diff `patch` (omitted
 * for binary/oversized files, as on {@link RawPrFile}). Structural so a caller
 * can pass `RawPrData.files` directly.
 */
export interface FilePatch {
  path: string;
  patch?: string;
}

/** How a verdict's comment was anchored, surfaced to the reviewer before submit. */
export type AnchorMode = 'hunk-line' | 'file-level';

/**
 * A verdict paired with its resolved anchor — the reviewer-facing record of
 * WHERE each comment will land (KTD6: "the chosen anchor is surfaced to the
 * reviewer before submit").
 */
export interface AnchoredVerdict {
  /** The originating verdict (chunk id + content hash + kind + note). */
  verdict: ReviewVerdict;
  /** The comment as it will appear in the batched POST (undefined = no comment). */
  comment?: ReviewComment;
  /** Whether the comment anchored to a hunk line or fell back to file-level. */
  anchorMode?: AnchorMode;
}

/** Everything {@link submitVerdictReview} needs to build the batched review. */
export interface SubmitVerdictReviewParams {
  /** PR identity + the HEAD sha the manifest (and thus the verdicts) was built against. */
  pr: PullRequestRef;
  /** The recorded verdicts to submit. */
  verdicts: ReviewVerdict[];
  /** The PR's changed files, carrying each file's `patch` (for hunk anchoring). */
  files: FilePatch[];
  /** Optional chunk-id → file-path resolver (defaults to `verdict.chunkId` matched to a file path). */
  chunkPath?: (verdict: ReviewVerdict) => string | undefined;
  /** Optional top-level review body. */
  body?: string;
}

/**
 * Typed outcome of {@link submitVerdictReview}. A discriminated union so the
 * caller handles each case explicitly and NEVER loses verdicts on a bad path:
 *  - `submitted` — the batched review posted; carries the review id/url + the
 *    anchored verdicts (so the UI can show what landed where);
 *  - `head-moved` — the PR HEAD advanced since the manifest was built; NOTHING
 *    was submitted. Carries the fresh sha so the caller can warn + re-submit;
 *  - `failed` — the POST failed (a 422 from an off-hunk anchor, a stale
 *    `commit_id`, or any network/API error). Carries the original verdicts and
 *    the anchored comments so they are preserved for a one-click re-submit.
 */
export type SubmitVerdictReviewResult =
  | {
      status: 'submitted';
      review: SubmitReviewResult;
      event: ReviewEvent;
      commitId: string;
      anchored: AnchoredVerdict[];
    }
  | {
      status: 'head-moved';
      /** The HEAD sha the manifest/verdicts were built against. */
      expectedHeadSha: string;
      /** The PR's current HEAD sha (what a re-submit should pin to). */
      currentHeadSha: string;
      /** Verdicts, preserved unmodified for re-submit against `currentHeadSha`. */
      verdicts: ReviewVerdict[];
    }
  | {
      status: 'failed';
      /** HTTP status when the failure was an API error (e.g. 422); else omitted. */
      httpStatus?: number;
      /** Scrubbed, human-readable error message. */
      error: string;
      /** The event that would have been submitted. */
      event: ReviewEvent;
      /** Verdicts, preserved unmodified so the caller keeps them + can re-submit. */
      verdicts: ReviewVerdict[];
      /** The anchored comments that were attempted (for surfacing/diagnostics). */
      anchored: AnchoredVerdict[];
    };

/**
 * Anchor a single verdict to a diff-hunk line of its file, or fall back to a
 * whole-file comment. Verdicts with no note and a non-blocking kind (a bare
 * `approve`/`comment` with nothing to say) produce NO comment — an approve with
 * no comments is a valid empty-comment review (U7 acceptance).
 *
 * v1 anchoring is deliberately coarse (see the report note): the U1 `Chunk`
 * carries no line range, so a verdict anchors to its FILE's first hunk line —
 * multiple chunks in the same file may therefore share that line. Precise
 * per-chunk anchoring needs `Chunk` to carry a line range (a small follow-up to
 * U4 segmentation, tied to the plan's anchoring Open Question).
 */
export function anchorVerdict(
  verdict: ReviewVerdict,
  path: string | undefined,
  filesByPath: ReadonlyMap<string, FilePatch>,
): AnchoredVerdict {
  const note = verdict.note?.trim();
  // No note and nothing blocking to record → no inline comment for this verdict.
  if (!note) return { verdict };
  if (path === undefined) {
    // We could not resolve a file for this chunk — attach nothing rather than risk a 422.
    return { verdict };
  }

  const body = note;
  const file = filesByPath.get(path);
  const anchor = firstAnchorForFile(file?.patch);
  if (anchor) {
    return {
      verdict,
      comment: { path, body, line: anchor.line, side: anchor.side },
      anchorMode: 'hunk-line',
    };
  }
  // No anchorable hunk line (binary/oversized/omitted patch) → whole-file comment.
  return {
    verdict,
    comment: { path, body, subjectType: 'file' },
    anchorMode: 'file-level',
  };
}

/**
 * Anchor every verdict against the PR's files (pure; no I/O). Exposed so the UI
 * can PREVIEW the chosen anchors (hunk-line vs file-level) before the reviewer
 * submits, per KTD6 ("the chosen anchor is surfaced to the reviewer").
 */
export function anchorVerdicts(params: SubmitVerdictReviewParams): AnchoredVerdict[] {
  const filesByPath = new Map<string, FilePatch>(params.files.map((f) => [f.path, f]));
  const resolvePath =
    params.chunkPath ??
    ((v: ReviewVerdict): string | undefined =>
      // Default: the chunk id is not a path, so without a resolver we cannot map
      // it to a file. Callers (the SW) pass a resolver derived from the manifest.
      filesByPath.has(v.chunkId) ? v.chunkId : undefined);
  return params.verdicts.map((verdict) => anchorVerdict(verdict, resolvePath(verdict), filesByPath));
}

/**
 * U7 entry point: submit the recorded verdicts as ONE batched GitHub review,
 * with submit-time HEAD revalidation and verdict-preserving failure recovery.
 *
 * Flow:
 *  1. Re-fetch the PR's live HEAD sha ({@link fetchPullRef}). If it differs from
 *     `params.pr.headSha`, return `head-moved` (submit NOTHING) so the caller can
 *     warn and re-submit against the fresh sha.
 *  2. Anchor every commenting verdict to a hunk line of its file (else file-level).
 *  3. Derive the single review `event` from the verdict kinds.
 *  4. Issue ONE batched POST. On success return `submitted`; on ANY failure
 *     return `failed` carrying the verdicts (preserved) + the anchored comments.
 *
 * Never throws for an expected failure — the whole point is to preserve verdicts
 * and let the caller re-submit (KTD6 Open Question).
 */
export async function submitVerdictReview(
  client: GithubClient,
  params: SubmitVerdictReviewParams,
): Promise<SubmitVerdictReviewResult> {
  const { pr, verdicts } = params;

  // 1. Submit-time HEAD revalidation — never submit against a stale revision.
  let currentHeadSha: string;
  try {
    const live = await fetchPullRef(client, pr.owner, pr.repo, pr.number);
    currentHeadSha = live.headSha;
  } catch (err) {
    // Could not confirm HEAD → preserve verdicts and surface the failure.
    return {
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
      event: deriveReviewEvent(verdicts.map((v) => v.kind)),
      verdicts,
      anchored: anchorVerdicts(params),
    };
  }
  if (currentHeadSha !== pr.headSha) {
    return {
      status: 'head-moved',
      expectedHeadSha: pr.headSha,
      currentHeadSha,
      verdicts,
    };
  }

  // 2. Anchor verdicts → comments (hunk-line or file-level fallback).
  const anchored = anchorVerdicts(params);
  const comments = anchored
    .map((a) => a.comment)
    .filter((c): c is ReviewComment => c !== undefined);

  // 3. Derive the single review event from the verdict kinds.
  const event = deriveReviewEvent(verdicts.map((v) => v.kind));

  // 4. ONE batched POST, pinned to the (revalidated) live HEAD sha.
  const input: SubmitReviewInput = {
    owner: pr.owner,
    repo: pr.repo,
    number: pr.number,
    commitId: currentHeadSha,
    event,
  };
  if (params.body !== undefined) input.body = params.body;
  if (comments.length > 0) input.comments = comments;

  try {
    const review = await submitReview(client, input);
    return { status: 'submitted', review, event, commitId: currentHeadSha, anchored };
  } catch (err) {
    // 422 (off-hunk anchor / stale commit) or any error → PRESERVE verdicts.
    const result: Extract<SubmitVerdictReviewResult, { status: 'failed' }> = {
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
      event,
      verdicts,
      anchored,
    };
    if (err instanceof GithubApiError) result.httpStatus = err.status;
    return result;
  }
}
