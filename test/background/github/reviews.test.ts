/**
 * U3 reviews STUB tests + U7 orchestration tests.
 *
 * U3 (submitReview): the batched-POST contract —
 *  - a single POST to the reviews endpoint carries event + all comments;
 *  - hunk-anchored (line/side) vs whole-file (subject_type:file) mapping;
 *  - an approve with no comments omits the comments array;
 *  - a non-OK response surfaces (U7 turns this into 422 recovery).
 *
 * U7 (submitVerdictReview + deriveReviewEvent): verdicts → anchored batched review
 *  - event derivation precedence (request-changes > approve > comment);
 *  - approve with no comments submits (event APPROVE, no comments[]);
 *  - a request-changes note anchors to a hunk line (correct line/side);
 *  - a whole-file / no-hunk chunk anchors subject_type:file (no 422);
 *  - multiple comments batch into ONE POST;
 *  - a moved HEAD is surfaced (head-moved) and NOTHING is submitted;
 *  - a simulated 422 preserves verdicts + allows re-submit.
 */
import { describe, expect, it, vi } from 'vitest';
import { GithubClient } from '../../../src/background/github/client.js';
import type { TokenProvider } from '../../../src/background/github/auth.js';
import {
  submitReview,
  submitVerdictReview,
  deriveReviewEvent,
  anchorVerdicts,
  type FilePatch,
  type SubmitVerdictReviewParams,
} from '../../../src/background/github/reviews.js';
import type { PullRequestRef, ReviewVerdict } from '../../../src/manifest-model/schema.js';
import { jsonResponse } from './helpers.js';

const tokens: TokenProvider = { getToken: async () => 'ghp_test' };
const clientWith = (fetchImpl: typeof fetch): GithubClient =>
  new GithubClient(tokens, { fetchImpl, maxRetries: 0 });

describe('submitReview (stub)', () => {
  it('batches event + comments into ONE POST with correct anchoring', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ id: 555, html_url: 'https://github.com/o/r/pull/1#review-555' }));

    const result = await submitReview(clientWith(fetchImpl), {
      owner: 'o',
      repo: 'r',
      number: 1,
      commitId: 'headsha',
      event: 'REQUEST_CHANGES',
      body: 'overall note',
      comments: [
        { path: 'src/a.ts', body: 'inline', line: 12, side: 'RIGHT' },
        { path: 'src/b.ts', body: 'whole file', subjectType: 'file' },
      ],
    });

    expect(result).toEqual({ id: 555, htmlUrl: 'https://github.com/o/r/pull/1#review-555' });
    expect(fetchImpl).toHaveBeenCalledTimes(1); // single batched POST (KTD6)

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toContain('/repos/o/r/pulls/1/reviews');
    expect((init as RequestInit).method).toBe('POST');
    const payload = JSON.parse((init as RequestInit).body as string);
    expect(payload).toMatchObject({ commit_id: 'headsha', event: 'REQUEST_CHANGES', body: 'overall note' });
    expect(payload.comments).toEqual([
      { path: 'src/a.ts', body: 'inline', line: 12, side: 'RIGHT' },
      { path: 'src/b.ts', body: 'whole file', subject_type: 'file' },
    ]);
  });

  it('omits comments for an approve with none', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ id: 1, html_url: 'u' }));
    await submitReview(clientWith(fetchImpl), {
      owner: 'o',
      repo: 'r',
      number: 2,
      commitId: 'sha',
      event: 'APPROVE',
    });
    const payload = JSON.parse((fetchImpl.mock.calls[0]![1] as RequestInit).body as string);
    expect(payload).toEqual({ commit_id: 'sha', event: 'APPROVE' });
    expect('comments' in payload).toBe(false);
  });

  it('surfaces a non-OK response (U7 will add 422 recovery)', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{"message":"Unprocessable"}', { status: 422 }));
    await expect(
      submitReview(clientWith(fetchImpl), {
        owner: 'o',
        repo: 'r',
        number: 3,
        commitId: 'sha',
        event: 'COMMENT',
        comments: [{ path: 'x', body: 'off-hunk', line: 999 }],
      }),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// U7 — event derivation
// ---------------------------------------------------------------------------

describe('deriveReviewEvent (precedence)', () => {
  it('ANY request-changes wins → REQUEST_CHANGES', () => {
    expect(deriveReviewEvent(['approve', 'comment', 'request-changes'])).toBe('REQUEST_CHANGES');
    expect(deriveReviewEvent(['request-changes'])).toBe('REQUEST_CHANGES');
  });

  it('an approve with no request-changes → APPROVE', () => {
    expect(deriveReviewEvent(['approve', 'comment'])).toBe('APPROVE');
    expect(deriveReviewEvent(['approve'])).toBe('APPROVE');
  });

  it('only comments (or no verdicts) → COMMENT', () => {
    expect(deriveReviewEvent(['comment', 'comment'])).toBe('COMMENT');
    expect(deriveReviewEvent([])).toBe('COMMENT');
  });
});

// ---------------------------------------------------------------------------
// U7 — submitVerdictReview (anchoring + HEAD revalidation + recovery)
// ---------------------------------------------------------------------------

const HEAD = 'a'.repeat(40);
const PR: PullRequestRef = { owner: 'o', repo: 'r', number: 7, headSha: HEAD };

/** A modification patch with an anchorable RIGHT line at new-line 10. */
const FILE_A: FilePatch = {
  path: 'src/a.ts',
  patch: ['@@ -10,2 +10,3 @@', ' const a = 1;', '+const b = 2;', ' return a;'].join('\n'),
};
/** A file with NO patch (binary/oversized) → file-level fallback. */
const FILE_BINARY: FilePatch = { path: 'assets/logo.png' };

/** A pull-ref GET response carrying `headSha`. */
const pullRefResponse = (sha: string): Response =>
  jsonResponse({ number: PR.number, head: { sha } });

/** Build submit params mapping each chunk id → a file path. */
function params(
  verdicts: ReviewVerdict[],
  files: FilePatch[],
  chunkPaths: Record<string, string>,
): SubmitVerdictReviewParams {
  return { pr: PR, verdicts, files, chunkPath: (v) => chunkPaths[v.chunkId] };
}

describe('anchorVerdicts (preview; pure)', () => {
  it('anchors a noted verdict to the file first hunk line; file-level when no hunk', () => {
    const anchored = anchorVerdicts(
      params(
        [
          { chunkId: 'c1', chunkContentHash: 'h1', kind: 'comment', note: 'here' },
          { chunkId: 'c2', chunkContentHash: 'h2', kind: 'comment', note: 'binary' },
          { chunkId: 'c3', chunkContentHash: 'h3', kind: 'approve' }, // no note → no comment
        ],
        [FILE_A, FILE_BINARY],
        { c1: FILE_A.path, c2: FILE_BINARY.path, c3: FILE_A.path },
      ),
    );
    expect(anchored[0]?.anchorMode).toBe('hunk-line');
    expect(anchored[0]?.comment).toEqual({ path: 'src/a.ts', body: 'here', line: 10, side: 'RIGHT' });
    expect(anchored[1]?.anchorMode).toBe('file-level');
    expect(anchored[1]?.comment).toEqual({ path: 'assets/logo.png', body: 'binary', subjectType: 'file' });
    expect(anchored[2]?.comment).toBeUndefined(); // approve with no note → no inline comment
  });
});

describe('submitVerdictReview', () => {
  it('approve with no comments submits (event APPROVE, no comments[])', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(pullRefResponse(HEAD)) // HEAD revalidation
      .mockResolvedValueOnce(jsonResponse({ id: 1, html_url: 'u' })); // POST reviews

    const result = await submitVerdictReview(
      clientWith(fetchImpl),
      params([{ chunkId: 'c1', chunkContentHash: 'h1', kind: 'approve' }], [FILE_A], { c1: FILE_A.path }),
    );

    expect(result.status).toBe('submitted');
    if (result.status === 'submitted') {
      expect(result.event).toBe('APPROVE');
      expect(result.commitId).toBe(HEAD);
    }
    // Two calls: the HEAD GET + the single review POST.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const postBody = JSON.parse((fetchImpl.mock.calls[1]![1] as RequestInit).body as string);
    expect(postBody).toEqual({ commit_id: HEAD, event: 'APPROVE' });
    expect('comments' in postBody).toBe(false);
  });

  it('request-changes with a note anchors to a hunk line (line/side) in ONE POST', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(pullRefResponse(HEAD))
      .mockResolvedValueOnce(jsonResponse({ id: 2, html_url: 'https://gh/review/2' }));

    const result = await submitVerdictReview(
      clientWith(fetchImpl),
      params(
        [{ chunkId: 'c1', chunkContentHash: 'h1', kind: 'request-changes', note: 'please fix' }],
        [FILE_A],
        { c1: FILE_A.path },
      ),
    );

    expect(result.status).toBe('submitted');
    if (result.status === 'submitted') expect(result.event).toBe('REQUEST_CHANGES');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const postUrl = String(fetchImpl.mock.calls[1]![0]);
    expect(postUrl).toContain('/repos/o/r/pulls/7/reviews');
    const postBody = JSON.parse((fetchImpl.mock.calls[1]![1] as RequestInit).body as string);
    expect(postBody.event).toBe('REQUEST_CHANGES');
    expect(postBody.comments).toEqual([
      { path: 'src/a.ts', body: 'please fix', line: 10, side: 'RIGHT' },
    ]);
  });

  it('a whole-file / no-hunk chunk anchors subject_type:file (no 422)', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(pullRefResponse(HEAD))
      .mockResolvedValueOnce(jsonResponse({ id: 3, html_url: 'u' }));

    const result = await submitVerdictReview(
      clientWith(fetchImpl),
      params(
        [{ chunkId: 'c1', chunkContentHash: 'h1', kind: 'comment', note: 'whole file note' }],
        [FILE_BINARY],
        { c1: FILE_BINARY.path },
      ),
    );

    expect(result.status).toBe('submitted');
    const postBody = JSON.parse((fetchImpl.mock.calls[1]![1] as RequestInit).body as string);
    expect(postBody.comments).toEqual([
      { path: 'assets/logo.png', body: 'whole file note', subject_type: 'file' },
    ]);
  });

  it('batches MULTIPLE comments into a single POST', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(pullRefResponse(HEAD))
      .mockResolvedValueOnce(jsonResponse({ id: 4, html_url: 'u' }));

    await submitVerdictReview(
      clientWith(fetchImpl),
      params(
        [
          { chunkId: 'c1', chunkContentHash: 'h1', kind: 'comment', note: 'one' },
          { chunkId: 'c2', chunkContentHash: 'h2', kind: 'request-changes', note: 'two' },
        ],
        [FILE_A, FILE_BINARY],
        { c1: FILE_A.path, c2: FILE_BINARY.path },
      ),
    );

    // Exactly ONE review POST (plus the one HEAD GET) — KTD6 batching.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const postBody = JSON.parse((fetchImpl.mock.calls[1]![1] as RequestInit).body as string);
    expect(postBody.comments).toHaveLength(2);
    expect(postBody.event).toBe('REQUEST_CHANGES'); // request-changes wins
  });

  it('surfaces a moved HEAD and submits NOTHING (verdicts preserved)', async () => {
    const MOVED = 'b'.repeat(40);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(pullRefResponse(MOVED));

    const verdicts: ReviewVerdict[] = [
      { chunkId: 'c1', chunkContentHash: 'h1', kind: 'request-changes', note: 'x' },
    ];
    const result = await submitVerdictReview(
      clientWith(fetchImpl),
      params(verdicts, [FILE_A], { c1: FILE_A.path }),
    );

    expect(result.status).toBe('head-moved');
    if (result.status === 'head-moved') {
      expect(result.expectedHeadSha).toBe(HEAD);
      expect(result.currentHeadSha).toBe(MOVED);
      expect(result.verdicts).toEqual(verdicts); // preserved, unmodified
    }
    // Only the HEAD GET happened — NO review POST against the stale revision.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('preserves verdicts on a 422 and allows a re-submit', async () => {
    const verdicts: ReviewVerdict[] = [
      { chunkId: 'c1', chunkContentHash: 'h1', kind: 'comment', note: 'note' },
    ];
    const p = params(verdicts, [FILE_A], { c1: FILE_A.path });

    // First attempt: HEAD ok, then the review POST 422s.
    const failing = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(pullRefResponse(HEAD))
      .mockResolvedValueOnce(new Response('{"message":"Unprocessable"}', { status: 422 }));

    const failed = await submitVerdictReview(clientWith(failing), p);
    expect(failed.status).toBe('failed');
    if (failed.status === 'failed') {
      expect(failed.httpStatus).toBe(422);
      expect(failed.verdicts).toEqual(verdicts); // NOT lost
      expect(failed.event).toBe('COMMENT');
    }

    // Re-submit with the SAME preserved verdicts now succeeds.
    const succeeding = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(pullRefResponse(HEAD))
      .mockResolvedValueOnce(jsonResponse({ id: 9, html_url: 'https://gh/review/9' }));
    const resubmitted = await submitVerdictReview(
      clientWith(succeeding),
      params(failed.status === 'failed' ? failed.verdicts : verdicts, [FILE_A], { c1: FILE_A.path }),
    );
    expect(resubmitted.status).toBe('submitted');
    if (resubmitted.status === 'submitted') {
      expect(resubmitted.review).toEqual({ id: 9, htmlUrl: 'https://gh/review/9' });
    }
  });
});
