/**
 * U8 storage tests (plan §U8 test scenarios):
 *  - verdict survives a simulated SW eviction (persisted, then rebuilt from
 *    storage) — the save/load round-trip;
 *  - after a rebase/force-push only content-changed chunks are flagged and prior
 *    verdicts carry forward (contentHash-primary reconciliation);
 *  - a pure line-shift does NOT reset a hash-stable chunk (id moved, hash same →
 *    carried, re-anchored to the new id);
 *  - a semantically-meaningful change is NOT treated as unchanged (hash differs →
 *    reported stale, verdict dropped — never silently carried as approved);
 *  - the recap knows where you were (stale entries carry a legible path + kind).
 *
 * `reconcileReviewState` is pure, so it is exercised directly against fixtures.
 * The persistence helpers use an in-memory fake `StateStorage` (no chrome/browser).
 */
import { describe, expect, it } from 'vitest';
// The real webextension-polyfill throws at import unless chrome.runtime.id is set;
// mock it. Every test here injects its own fake storage, so the mock is unused.
import { vi } from 'vitest';
vi.mock('webextension-polyfill', () => import('../_polyfill-mock.js'));
import {
  clearReviewState,
  loadReviewState,
  reconcileReviewState,
  reviewStateKey,
  saveReviewState,
  type StateStorage,
} from '../../src/storage/state.js';
import type {
  Chunk,
  NarrativeManifest,
  PullRequestRef,
  ReviewVerdict,
} from '../../src/manifest-model/schema.js';
import type { ReviewState } from '../../src/background/messages.js';

const PR: PullRequestRef = { owner: 'octocat', repo: 'hello-world', number: 42, headSha: 'a'.repeat(40) };

/** An in-memory StateStorage matching `chrome.storage.local`'s get/set/remove. */
function fakeStorage(): StateStorage & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(key: string) {
      return data.has(key) ? { [key]: data.get(key) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) data.set(k, v);
    },
    async remove(key: string) {
      data.delete(key);
    },
  };
}

/** Build a chunk with just the fields reconciliation reads. */
function chunk(id: string, contentHash: string, path = id.split('#')[0]!): Chunk {
  return { id, contentHash, path, title: `title ${id}`, signals: [], provenance: 'structural' };
}

/** A manifest wrapping the given chunks (order preserved for tie-breaks). */
function manifest(chunks: Chunk[]): NarrativeManifest {
  const ids = chunks.map((c) => c.id);
  return {
    schemaVersion: 1,
    pr: PR,
    chunks,
    sequence: { causalOrder: ids, commitOrder: ids },
    verdicts: [],
  };
}

/** A recorded verdict. */
function verdict(chunkId: string, chunkContentHash: string, over: Partial<ReviewVerdict> = {}): ReviewVerdict {
  return { chunkId, chunkContentHash, kind: over.kind ?? 'approve', ...(over.note !== undefined ? { note: over.note } : {}) };
}

describe('reviewStateKey', () => {
  it('is deterministic per PR', () => {
    expect(reviewStateKey(PR)).toBe('review-state/octocat/hello-world/42');
  });
});

describe('persistence round-trip (survives SW eviction)', () => {
  it('save → load returns the stored verdicts verbatim', async () => {
    const storage = fakeStorage();
    const state: ReviewState = { verdicts: [verdict('src/a.ts#0', 'sha256:aaa', { note: 'looks good' })] };
    await saveReviewState(PR, state, storage);
    // "SW eviction": nothing kept in memory — a fresh load reads from storage.
    const loaded = await loadReviewState(PR, storage);
    expect(loaded).toEqual(state);
  });

  it('load returns undefined when nothing is stored', async () => {
    expect(await loadReviewState(PR, fakeStorage())).toBeUndefined();
  });

  it('clear removes the persisted state', async () => {
    const storage = fakeStorage();
    await saveReviewState(PR, { verdicts: [verdict('x#0', 'h')] }, storage);
    await clearReviewState(PR, storage);
    expect(await loadReviewState(PR, storage)).toBeUndefined();
  });

  it('tolerates a malformed stored record (non-array verdicts → empty)', async () => {
    const storage = fakeStorage();
    storage.data.set(reviewStateKey(PR), { verdicts: 'nope' });
    const loaded = await loadReviewState(PR, storage);
    expect(loaded).toEqual({ verdicts: [] });
  });
});

describe('reconcileReviewState — contentHash-primary carry-forward', () => {
  it('reports no prior state when nothing was stored', () => {
    const result = reconcileReviewState(manifest([chunk('src/a.ts#0', 'H')]), undefined);
    expect(result).toEqual({ carried: [], stale: [], hadPriorState: false });
  });

  it('carries a verdict forward when the chunk content is byte-identical', () => {
    const m = manifest([chunk('src/a.ts#0', 'H')]);
    const stored: ReviewState = { verdicts: [verdict('src/a.ts#0', 'H', { note: 'ok' })] };
    const result = reconcileReviewState(m, stored);
    expect(result.hadPriorState).toBe(true);
    expect(result.stale).toEqual([]);
    expect(result.carried).toEqual([{ chunkId: 'src/a.ts#0', chunkContentHash: 'H', kind: 'approve', note: 'ok' }]);
  });

  it('a pure line-shift (id changed, hash unchanged) still carries forward, re-anchored to the new id', () => {
    // Unrelated churn above `src/a.ts` moved the reviewed declaration from line 0
    // to line 12; its OWN bytes (hash H) are unchanged. Match by hash, not id.
    const m = manifest([chunk('src/a.ts#12', 'H')]);
    const stored: ReviewState = { verdicts: [verdict('src/a.ts#0', 'H')] };
    const result = reconcileReviewState(m, stored);
    expect(result.stale).toEqual([]);
    expect(result.carried).toEqual([{ chunkId: 'src/a.ts#12', chunkContentHash: 'H', kind: 'approve' }]);
  });

  it('a content change (hash differs) is NOT carried — the chunk is flagged stale', () => {
    // Same declaration, edited: fresh hash H2 ≠ recorded hash H. Never carry a
    // changed chunk as approved.
    const m = manifest([chunk('src/a.ts#0', 'H2')]);
    const stored: ReviewState = { verdicts: [verdict('src/a.ts#0', 'H', { kind: 'approve' })] };
    const result = reconcileReviewState(m, stored);
    expect(result.carried).toEqual([]);
    expect(result.stale).toEqual([{ chunkId: 'src/a.ts#0', path: 'src/a.ts', kind: 'approve' }]);
  });

  it('a removed chunk is reported stale (its path recoverable for the recap)', () => {
    const m = manifest([chunk('src/b.ts#0', 'HB')]);
    const stored: ReviewState = { verdicts: [verdict('src/gone.ts#3', 'HGONE', { kind: 'request-changes' })] };
    const result = reconcileReviewState(m, stored);
    expect(result.carried).toEqual([]);
    expect(result.stale).toEqual([{ chunkId: 'src/gone.ts#3', path: 'src/gone.ts', kind: 'request-changes' }]);
  });

  it('mixes carry-forward and stale across a force-push (only changed chunks flagged)', () => {
    const m = manifest([
      chunk('src/a.ts#0', 'HA'), // unchanged
      chunk('src/b.ts#7', 'HB2'), // changed (was HB)
      chunk('src/c.ts#0', 'HC'), // unchanged, shifted id (was #0 → still #0 here)
    ]);
    const stored: ReviewState = {
      verdicts: [
        verdict('src/a.ts#0', 'HA', { kind: 'approve' }),
        verdict('src/b.ts#3', 'HB', { kind: 'comment', note: 'recheck' }),
        verdict('src/c.ts#0', 'HC', { kind: 'approve' }),
      ],
    };
    const result = reconcileReviewState(m, stored);
    expect(result.carried).toEqual([
      { chunkId: 'src/a.ts#0', chunkContentHash: 'HA', kind: 'approve' },
      { chunkId: 'src/c.ts#0', chunkContentHash: 'HC', kind: 'approve' },
    ]);
    expect(result.stale).toEqual([{ chunkId: 'src/b.ts#3', path: 'src/b.ts', kind: 'comment' }]);
  });

  it('resolves duplicate content hashes deterministically (prefer id match, then order; no double-claim)', () => {
    // Two byte-identical chunks share hash DUP. Two stored verdicts also share it.
    const m = manifest([chunk('src/x.ts#0', 'DUP'), chunk('src/y.ts#0', 'DUP')]);
    const stored: ReviewState = {
      verdicts: [
        verdict('src/y.ts#0', 'DUP', { kind: 'approve' }), // exact id match → y
        verdict('src/z.ts#0', 'DUP', { kind: 'comment' }), // no id match → first free (x)
      ],
    };
    const result = reconcileReviewState(m, stored);
    // Each fresh chunk is claimed once; the id-matching verdict wins its chunk.
    expect(result.carried).toEqual([
      { chunkId: 'src/y.ts#0', chunkContentHash: 'DUP', kind: 'approve' },
      { chunkId: 'src/x.ts#0', chunkContentHash: 'DUP', kind: 'comment' },
    ]);
    expect(result.stale).toEqual([]);
  });
});
