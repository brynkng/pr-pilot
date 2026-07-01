/**
 * U3 reviews STUB tests: the batched-POST contract is fixed in U3 (U7 adds the
 * resilience). Verifies:
 *  - a single POST to the reviews endpoint carries event + all comments;
 *  - hunk-anchored (line/side) vs whole-file (subject_type:file) mapping;
 *  - an approve with no comments omits the comments array;
 *  - a non-OK response surfaces (U7 turns this into 422 recovery).
 */
import { describe, expect, it, vi } from 'vitest';
import { GithubClient } from '../../../src/background/github/client.js';
import type { TokenProvider } from '../../../src/background/github/auth.js';
import { submitReview } from '../../../src/background/github/reviews.js';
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
