/**
 * U7 verdict-UI tests (plan §U7 acceptance, content-script side).
 *
 * The verdict panel attaches to a reader handle (currentChunkId) and records
 * ReviewVerdict[] keyed by chunkId + chunkContentHash, persisting via a SW relay
 * and submitting via a batched-review SW message. Verifies:
 *  - selecting a kind records a verdict with the chunk's content hash + persists;
 *  - re-selecting the same kind toggles it off (undo);
 *  - a note is captured onto the verdict and re-persisted;
 *  - the panel renders for the reader's CURRENT chunk and follows navigation;
 *  - submit sends the recorded verdicts + chunk→path map to the SW;
 *  - a `submitted` result surfaces the review URL; `head-moved` warns (verdicts
 *    kept); a `failed` result keeps verdicts and surfaces a re-submit-able error.
 *
 * Uses the U2 dependency-free DOM stub (via `_render.ts`). The stub has no
 * addEventListener, so we drive the controller's public methods directly (the
 * same methods the on-screen buttons call) and assert on recorded state, the
 * produced DOM, and the messenger payloads.
 */
import { describe, expect, it } from 'vitest';
import {
  mountVerdicts,
  VERDICT_CHUNK_ATTR,
  VERDICT_KIND_ATTR,
  type VerdictMessenger,
  type ReaderHandle,
} from '../../../src/content/ui/verdicts.js';
import type {
  PullRequestRef,
  ReviewVerdict,
} from '../../../src/manifest-model/schema.js';
import type {
  SaveReviewStateResponse,
  SubmitReviewResponse,
} from '../../../src/background/messages.js';
import type { SubmitVerdictReviewResult } from '../../../src/background/github/reviews.js';
import { chunk, findOneByAttr, makeContainer, manifest } from './_render.js';
import type { FakeElement } from '../_dom.js';

/** A mutable reader handle whose current chunk the test controls. */
class FakeReader implements ReaderHandle {
  currentChunkId: string | undefined;
  constructor(id: string | undefined) {
    this.currentChunkId = id;
  }
}

/** A messenger recording save/submit calls; submit returns a scripted result. */
function fakeMessenger(result?: SubmitVerdictReviewResult): VerdictMessenger & {
  saved: { pr: PullRequestRef; verdicts: ReviewVerdict[] }[];
  submitted: { pr: PullRequestRef; verdicts: ReviewVerdict[]; chunkPaths: Record<string, string> }[];
} {
  const saved: { pr: PullRequestRef; verdicts: ReviewVerdict[] }[] = [];
  const submitted: {
    pr: PullRequestRef;
    verdicts: ReviewVerdict[];
    chunkPaths: Record<string, string>;
  }[] = [];
  return {
    saved,
    submitted,
    async saveState(pr, verdicts): Promise<SaveReviewStateResponse> {
      saved.push({ pr, verdicts });
      return { ok: true };
    },
    async submitReview(pr, verdicts, chunkPaths): Promise<SubmitReviewResponse> {
      submitted.push({ pr, verdicts, chunkPaths });
      return { ok: true, result: result ?? { status: 'submitted', review: { id: 1, htmlUrl: 'https://gh/r/1' }, event: 'COMMENT', commitId: 'x', anchored: [] } };
    },
  };
}

describe('verdict recording', () => {
  it('records a verdict with the chunk content hash and persists it', async () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', contentHash: 'hash-a', path: 'src/a.ts' })]);
    const reader = new FakeReader('a');
    const messenger = fakeMessenger();
    const vc = mountVerdicts(root as unknown as ShadowRoot, m, reader, messenger);

    vc.setVerdict('a', 'approve');

    expect(vc.verdictFor('a')).toEqual({ chunkId: 'a', chunkContentHash: 'hash-a', kind: 'approve' });
    // Persisted to the SW relay (→ chrome.storage.local).
    await Promise.resolve();
    expect(messenger.saved.at(-1)?.verdicts).toEqual([
      { chunkId: 'a', chunkContentHash: 'hash-a', kind: 'approve' },
    ]);
    // The panel reflects the selected kind on its container attribute.
    const panel = findOneByAttr(root as unknown as FakeElement, VERDICT_CHUNK_ATTR, 'a');
    expect(panel?.getAttribute(VERDICT_KIND_ATTR)).toBe('approve');
  });

  it('re-selecting the same kind toggles the verdict off (undo)', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a' })]);
    const vc = mountVerdicts(root as unknown as ShadowRoot, m, new FakeReader('a'), fakeMessenger());

    vc.setVerdict('a', 'request-changes');
    expect(vc.verdictFor('a')?.kind).toBe('request-changes');
    vc.setVerdict('a', 'request-changes'); // same kind again → off
    expect(vc.verdictFor('a')).toBeUndefined();
  });

  it('captures a note onto the verdict and re-persists', async () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', contentHash: 'hash-a' })]);
    const messenger = fakeMessenger();
    const vc = mountVerdicts(root as unknown as ShadowRoot, m, new FakeReader('a'), messenger);

    vc.setNote('a', 'please rename this');
    vc.setVerdict('a', 'comment');
    expect(vc.verdictFor('a')).toEqual({
      chunkId: 'a',
      chunkContentHash: 'hash-a',
      kind: 'comment',
      note: 'please rename this',
    });

    // Updating the note after the verdict exists re-persists it with the new note.
    vc.setNote('a', 'updated note');
    await Promise.resolve();
    expect(vc.verdictFor('a')?.note).toBe('updated note');
    expect(messenger.saved.at(-1)?.verdicts[0]?.note).toBe('updated note');
  });

  it('seeds recorded verdicts from the manifest', () => {
    const { root } = makeContainer();
    const seeded: ReviewVerdict[] = [{ chunkId: 'a', chunkContentHash: 'hash-a', kind: 'approve' }];
    const m = manifest([chunk({ id: 'a' }), chunk({ id: 'b' })], { verdicts: seeded });
    const vc = mountVerdicts(root as unknown as ShadowRoot, m, new FakeReader('a'), fakeMessenger());
    expect(vc.verdictFor('a')?.kind).toBe('approve');
    expect(vc.verdicts).toHaveLength(1);
  });
});

describe('panel tracks the reader current chunk', () => {
  it('renders the panel for the current chunk and re-renders on navigation', () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a' }), chunk({ id: 'b' })]);
    const reader = new FakeReader('a');
    const vc = mountVerdicts(root as unknown as ShadowRoot, m, reader, fakeMessenger());

    expect(findOneByAttr(root as unknown as FakeElement, VERDICT_CHUNK_ATTR, 'a')).toBeTruthy();

    // Simulate the reader navigating to 'b'; the attach shim calls onReaderRender.
    reader.currentChunkId = 'b';
    vc.onReaderRender();
    expect(findOneByAttr(root as unknown as FakeElement, VERDICT_CHUNK_ATTR, 'b')).toBeTruthy();
    expect(findOneByAttr(root as unknown as FakeElement, VERDICT_CHUNK_ATTR, 'a')).toBeUndefined();
  });
});

describe('submit', () => {
  it('sends recorded verdicts + the chunk→path map to the SW and surfaces the URL', async () => {
    const { root } = makeContainer();
    const m = manifest([
      chunk({ id: 'a', contentHash: 'hash-a', path: 'src/a.ts' }),
      chunk({ id: 'b', contentHash: 'hash-b', path: 'src/b.ts' }),
    ]);
    const messenger = fakeMessenger({
      status: 'submitted',
      review: { id: 5, htmlUrl: 'https://github.com/o/r/pull/42#pullrequestreview-5' },
      event: 'REQUEST_CHANGES',
      commitId: 'a'.repeat(40),
      anchored: [],
    });
    const vc = mountVerdicts(root as unknown as ShadowRoot, m, new FakeReader('a'), messenger);

    vc.setNote('a', 'fix this');
    vc.setVerdict('a', 'request-changes');
    await vc.submit();

    expect(messenger.submitted).toHaveLength(1);
    const call = messenger.submitted[0]!;
    expect(call.pr.number).toBe(42);
    expect(call.verdicts).toEqual([
      { chunkId: 'a', chunkContentHash: 'hash-a', kind: 'request-changes', note: 'fix this' },
    ]);
    // The chunk→path map covers every chunk (so the SW can anchor by file).
    expect(call.chunkPaths).toEqual({ a: 'src/a.ts', b: 'src/b.ts' });
    // The success (with the review URL) is surfaced in the panel.
    expect((root as unknown as FakeElement).collectText()).toContain(
      'https://github.com/o/r/pull/42#pullrequestreview-5',
    );
  });

  it('warns (verdicts kept) when the SW reports a moved HEAD', async () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a' })]);
    const messenger = fakeMessenger({
      status: 'head-moved',
      expectedHeadSha: 'a'.repeat(40),
      currentHeadSha: 'b'.repeat(40),
      verdicts: [{ chunkId: 'a', chunkContentHash: 'hash-a', kind: 'approve' }],
    });
    const vc = mountVerdicts(root as unknown as ShadowRoot, m, new FakeReader('a'), messenger);

    vc.setVerdict('a', 'approve');
    await vc.submit();

    // Verdict is still recorded (nothing lost); a warning is surfaced.
    expect(vc.verdictFor('a')?.kind).toBe('approve');
    const status = findOneByAttr(root as unknown as FakeElement, 'data-status', 'warn');
    expect(status).toBeTruthy();
    expect((root as unknown as FakeElement).collectText()).toContain('re-submit');
  });

  it('keeps verdicts and surfaces a re-submit-able error on a failed submit', async () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', contentHash: 'hash-a' })]);
    const verdicts: ReviewVerdict[] = [
      { chunkId: 'a', chunkContentHash: 'hash-a', kind: 'comment', note: 'n' },
    ];
    const messenger = fakeMessenger({
      status: 'failed',
      httpStatus: 422,
      error: 'Unprocessable Entity',
      event: 'COMMENT',
      verdicts,
      anchored: [],
    });
    const vc = mountVerdicts(root as unknown as ShadowRoot, m, new FakeReader('a'), messenger);

    vc.setNote('a', 'n');
    vc.setVerdict('a', 'comment');
    await vc.submit();

    // Verdict preserved for a one-click re-submit.
    expect(vc.verdictFor('a')).toEqual(verdicts[0]);
    const status = findOneByAttr(root as unknown as FakeElement, 'data-status', 'error');
    expect(status).toBeTruthy();
    const text = (root as unknown as FakeElement).collectText();
    expect(text).toContain('HTTP 422');
    expect(text).toContain('re-submit');
  });

  it('surfaces an { ok:false } transport error without losing verdicts', async () => {
    const { root } = makeContainer();
    const m = manifest([chunk({ id: 'a', contentHash: 'hash-a' })]);
    const failing: VerdictMessenger = {
      async saveState(): Promise<SaveReviewStateResponse> {
        return { ok: true };
      },
      async submitReview(): Promise<SubmitReviewResponse> {
        return { ok: false, error: 'no token configured' };
      },
    };
    const vc = mountVerdicts(root as unknown as ShadowRoot, m, new FakeReader('a'), failing);

    vc.setVerdict('a', 'approve');
    await vc.submit();

    expect(vc.verdictFor('a')?.kind).toBe('approve'); // not lost
    expect((root as unknown as FakeElement).collectText()).toContain('no token configured');
  });
});
