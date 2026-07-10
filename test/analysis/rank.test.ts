/**
 * U5 test scenarios (plan §Implementation Units / U5; Covers AE1 ranking portion):
 *  - an auth-path change outranks an isolated leaf, with a correct reason string
 *  - every emitted signal carries a precise/heuristic label (KTD3 vocabulary)
 *  - ordering is deterministic across repeated runs
 *  - the code-search extension point defaults OFF and ranking still works;
 *    when enabled it emits a clearly-labeled imprecise heuristic
 *  - `rank` matches the exact RankFn seam; commitOrder passes through (R5)
 *  - edge paths: empty PR, single chunk, migration / public-API / generated,
 *    within-PR identifier reference counting
 */
import { describe, it, expect } from 'vitest';
import type { Chunk, NarrativeSequence } from '../../src/manifest-model/schema.js';
import {
  rank,
  rankWith,
  type RankFn,
  type CodeSearchRefCounter,
} from '../../src/analysis/rank.js';

/** Minimal structural chunk builder; overrides merge over sensible defaults. */
function makeChunk(over: Partial<Chunk> & Pick<Chunk, 'id' | 'path'>): Chunk {
  return {
    contentHash: `sha256:${over.id}`,
    title: over.title ?? over.path,
    signals: [],
    provenance: 'structural',
    ...over,
  };
}

/** A chunk enriched with U4-attached change stats (forward-compat fields). */
function withStats(
  chunk: Chunk,
  stats: {
    status?: string;
    additions?: number;
    deletions?: number;
    changedSymbols?: readonly string[];
    complexity?: number;
  },
): Chunk {
  return { ...chunk, ...stats } as Chunk;
}

/** All labels emitted across a manifest's chunks. */
function allSignalKinds(chunks: readonly Chunk[]): string[] {
  return chunks.flatMap((c) => c.signals.map((s) => s.kind));
}

describe('rank — RankFn seam', () => {
  it('matches the exact RankFn signature', () => {
    // Type-level assertion: `rank` is assignable to RankFn.
    const asFn: RankFn = rank;
    expect(typeof asFn).toBe('function');
  });

  it('passes commitOrder straight through to sequence.commitOrder (R5)', () => {
    const chunks = [makeChunk({ id: 'a', path: 'src/a.ts' }), makeChunk({ id: 'b', path: 'src/b.ts' })];
    const commitOrder = ['b', 'a'];
    const { sequence } = rank(chunks, { commitOrder });
    expect(sequence.commitOrder).toEqual(['b', 'a']);
    // Returned array is a copy, not the caller's reference.
    expect(sequence.commitOrder).not.toBe(commitOrder);
  });

  it('does not mutate the input chunks', () => {
    const input = makeChunk({ id: 'a', path: 'src/auth/session.ts' });
    const before = JSON.parse(JSON.stringify(input));
    rank([input], { commitOrder: ['a'] });
    expect(input).toEqual(before);
    expect(input.signals).toHaveLength(0);
    expect(input.score).toBeUndefined();
  });

  it('handles an empty PR', () => {
    const { chunks, sequence } = rank([], { commitOrder: [] });
    expect(chunks).toEqual([]);
    expect(sequence).toEqual<NarrativeSequence>({ causalOrder: [], commitOrder: [] });
  });

  it('handles a single-chunk PR (no within-PR references possible)', () => {
    const { chunks, sequence } = rank([makeChunk({ id: 'solo', path: 'src/solo.ts' })], {
      commitOrder: ['solo'],
    });
    expect(chunks).toHaveLength(1);
    expect(sequence.causalOrder).toEqual(['solo']);
    // No other chunks → no within-pr-refs signal emitted.
    expect(chunks[0]!.signals.some((s) => s.id === 'within-pr-refs')).toBe(false);
  });
});

describe('rank — explainable scoring', () => {
  it('ranks an auth-path change above an isolated leaf, with a correct reason', () => {
    const authChunk = makeChunk({
      id: 'auth',
      path: 'src/auth/session.ts',
      title: 'Tighten session validation',
    });
    const leafChunk = makeChunk({
      id: 'leaf',
      path: 'src/util/format-date.ts',
      title: 'Tweak date formatting',
    });

    const { chunks, sequence } = rank([leafChunk, authChunk], { commitOrder: ['leaf', 'auth'] });

    const auth = chunks.find((c) => c.id === 'auth')!;
    const leaf = chunks.find((c) => c.id === 'leaf')!;

    // Auth outscores the isolated leaf.
    expect(auth.score!).toBeGreaterThan(leaf.score!);

    // The auth signal exists, is precise, and its reason states WHY.
    const authSignal = auth.signals.find((s) => s.id === 'auth-path')!;
    expect(authSignal).toBeDefined();
    expect(authSignal.kind).toBe('precise');
    expect(authSignal.reason).toMatch(/authentication\/security path/i);
    expect(authSignal.reason).toContain('src/auth/session.ts');

    // The leaf carries no auth flag.
    expect(leaf.signals.some((s) => s.id === 'auth-path')).toBe(false);

    // Causal order leads with the higher-scored auth chunk.
    expect(sequence.causalOrder[0]).toBe('auth');
  });

  it('every emitted signal carries a precise or heuristic label', () => {
    const chunks = [
      withStats(makeChunk({ id: 'auth', path: 'src/auth/login.ts', title: 'login' }), {
        additions: 30,
        deletions: 5,
        changedSymbols: ['validateSession'],
      }),
      withStats(makeChunk({ id: 'consumer', path: 'src/app.ts', summary: 'calls validateSession on boot' }), {
        additions: 10,
        deletions: 2,
      }),
      makeChunk({ id: 'lock', path: 'package-lock.json', title: 'lockfile churn' }),
      withStats(makeChunk({ id: 'mig', path: 'db/migrations/0007_add_index.sql' }), { additions: 12 }),
      makeChunk({ id: 'api', path: 'src/api/index.ts', title: 'export surface' }),
    ];

    const { chunks: ranked } = rank(chunks, { commitOrder: chunks.map((c) => c.id) });

    const kinds = new Set(allSignalKinds(ranked));
    // Both families are present in this fixture.
    expect(kinds.has('precise')).toBe(true);
    expect(kinds.has('heuristic')).toBe(true);
    // Nothing else leaked in.
    for (const c of ranked) {
      for (const s of c.signals) {
        expect(s.kind === 'precise' || s.kind === 'heuristic').toBe(true);
        expect(s.provenance).toBe('structural');
        expect(typeof s.reason).toBe('string');
        expect(s.reason.length).toBeGreaterThan(0);
      }
    }
  });

  it('classifies migration, public-API, and generated paths with legible reasons', () => {
    const chunks = [
      makeChunk({ id: 'mig', path: 'migrations/0003_users.sql' }),
      makeChunk({ id: 'api', path: 'src/public/api.d.ts' }),
      makeChunk({ id: 'gen', path: 'dist/bundle.min.js' }),
    ];
    const { chunks: ranked } = rank(chunks, { commitOrder: ['mig', 'api', 'gen'] });

    const mig = ranked.find((c) => c.id === 'mig')!;
    const api = ranked.find((c) => c.id === 'api')!;
    const gen = ranked.find((c) => c.id === 'gen')!;

    expect(mig.signals.find((s) => s.id === 'migration-path')?.reason).toMatch(/migration\/schema/i);
    expect(api.signals.find((s) => s.id === 'public-api-surface')?.reason).toMatch(/public api surface/i);

    const genSignal = gen.signals.find((s) => s.id === 'generated')!;
    expect(genSignal.kind).toBe('precise');
    expect(genSignal.reason).toMatch(/generated\/vendored\/lockfile/i);
    // Generated is a negative signal → generated file sinks below substantive ones.
    expect(gen.score!).toBeLessThan(mig.score!);
    expect(gen.score!).toBeLessThan(api.score!);
  });

  it('counts within-PR identifier references as a labeled heuristic', () => {
    const hub = withStats(makeChunk({ id: 'hub', path: 'src/session.ts', title: 'session core' }), {
      changedSymbols: ['createSession'],
    });
    const c1 = makeChunk({ id: 'c1', path: 'src/a.ts', summary: 'imports createSession and wraps it' });
    const c2 = makeChunk({ id: 'c2', path: 'src/b.ts', summary: 'guards routes with createSession' });

    const { chunks } = rank([hub, c1, c2], { commitOrder: ['hub', 'c1', 'c2'] });
    const hubRanked = chunks.find((c) => c.id === 'hub')!;
    const refSignal = hubRanked.signals.find((s) => s.id === 'within-pr-refs')!;

    expect(refSignal).toBeDefined();
    expect(refSignal.kind).toBe('heuristic');
    expect(refSignal.reason).toMatch(/referenced by 2 other changed files/i);
    expect(refSignal.reason).toMatch(/not a call graph/i);
  });

  it('counts references found in another chunk\'s code, not only its summary', () => {
    const hub = withStats(makeChunk({ id: 'hub', path: 'src/session.ts', title: 'createSession' }), {
      changedSymbols: ['createSession'],
    });
    // The reference appears ONLY in the consumer's source — nothing in its
    // title/summary mentions it. Before code was added to the haystack this
    // scored zero references.
    const consumer = makeChunk({
      id: 'c1',
      path: 'src/routes.ts',
      title: 'guard',
      code: 'function guard() {\n  const s = createSession();\n  return s;\n}',
    });

    const { chunks } = rank([hub, consumer], { commitOrder: ['hub', 'c1'] });
    const refSignal = chunks.find((c) => c.id === 'hub')!.signals.find((s) => s.id === 'within-pr-refs');

    expect(refSignal).toBeDefined();
    expect(refSignal!.reason).toMatch(/referenced by 1 other changed file/i);
  });

  it('infers a renamed status from previousPath with a legible reason', () => {
    const renamed = makeChunk({ id: 'r', path: 'src/new-name.ts', previousPath: 'src/old-name.ts' });
    const { chunks } = rank([renamed], { commitOrder: ['r'] });
    const status = chunks[0]!.signals.find((s) => s.id === 'file-status')!;
    expect(status.kind).toBe('precise');
    expect(status.reason).toMatch(/renamed from src\/old-name\.ts to src\/new-name\.ts/i);
  });

  it('flags test↔source pairing as a precise signal on both files (even across dirs)', () => {
    const source = makeChunk({ id: 's', path: 'src/session.ts' });
    const test = makeChunk({ id: 't', path: '__tests__/session.test.ts' });
    const lonely = makeChunk({ id: 'l', path: 'src/orphan.ts' });

    const { chunks } = rank([source, test, lonely], { commitOrder: ['s', 't', 'l'] });
    const pairingOf = (id: string) =>
      chunks.find((c) => c.id === id)!.signals.find((sig) => sig.id === 'test-pairing');

    // Source and its test each get the pairing signal, naming the counterpart.
    expect(pairingOf('s')).toBeDefined();
    expect(pairingOf('s')!.kind).toBe('precise');
    expect(pairingOf('s')!.reason).toMatch(/alongside its test session\.test\.ts/i);
    expect(pairingOf('t')).toBeDefined();
    expect(pairingOf('t')!.reason).toMatch(/alongside the code it tests \(session\.ts\)/i);
    // A file with no counterpart in the PR gets no pairing signal.
    expect(pairingOf('l')).toBeUndefined();
  });

  it('boosts a chunk whose symbol is named in the commit messages (heuristic)', () => {
    const chunk = withStats(makeChunk({ id: 'a', path: 'src/auth-flow.ts', title: 'refreshToken' }), {
      changedSymbols: ['refreshToken'],
    });

    const withMsg = rank([chunk], {
      commitOrder: ['a'],
      commitMessages: ['fix(auth): make refreshToken retry on 401'],
    });
    const intent = withMsg.chunks[0]!.signals.find((s) => s.id === 'commit-intent');
    expect(intent).toBeDefined();
    expect(intent!.kind).toBe('heuristic');
    expect(intent!.reason).toMatch(/named in the pr's commit messages/i);
    expect(intent!.reason).toMatch(/heuristic name match/i);

    // No commit messages → no commit-intent signal.
    const withoutMsg = rank([chunk], { commitOrder: ['a'] });
    expect(withoutMsg.chunks[0]!.signals.some((s) => s.id === 'commit-intent')).toBe(false);
  });
});

describe('rank — determinism', () => {
  it('produces identical output across repeated runs', () => {
    const chunks = [
      withStats(makeChunk({ id: 'auth', path: 'src/auth/session.ts' }), { additions: 20, deletions: 4 }),
      withStats(makeChunk({ id: 'mig', path: 'db/migrations/0001.sql' }), { additions: 8 }),
      makeChunk({ id: 'leaf', path: 'src/util/x.ts' }),
      makeChunk({ id: 'lock', path: 'yarn.lock' }),
    ];
    const ctx = { commitOrder: ['lock', 'leaf', 'mig', 'auth'] };

    const run1 = rank(chunks.map((c) => ({ ...c })), { commitOrder: [...ctx.commitOrder] });
    const run2 = rank(chunks.map((c) => ({ ...c })), { commitOrder: [...ctx.commitOrder] });

    expect(run2.sequence).toEqual(run1.sequence);
    expect(JSON.stringify(run2.chunks)).toBe(JSON.stringify(run1.chunks));
  });

  it('breaks ties deterministically regardless of input order', () => {
    // Two structurally-identical leaves; order must be stable & id-sorted on ties.
    const x = makeChunk({ id: 'x', path: 'src/x.ts' });
    const y = makeChunk({ id: 'y', path: 'src/y.ts' });

    const forward = rank([x, y], { commitOrder: [] });
    const reversed = rank([y, x], { commitOrder: [] });

    // Same scores → tie broken by id asc → identical causal order either way.
    expect(forward.sequence.causalOrder).toEqual(['x', 'y']);
    expect(reversed.sequence.causalOrder).toEqual(['x', 'y']);
  });

  it('orders ties by commit index before falling back to id', () => {
    const x = makeChunk({ id: 'x', path: 'src/x.ts' });
    const y = makeChunk({ id: 'y', path: 'src/y.ts' });
    // Equal scores; y landed first in commit order → y leads.
    const { sequence } = rank([x, y], { commitOrder: ['y', 'x'] });
    expect(sequence.causalOrder).toEqual(['y', 'x']);
  });
});

describe('rank — code-search extension point (KTD3)', () => {
  it('defaults OFF: no code-search signal, ranking still works', () => {
    const chunks = [makeChunk({ id: 'a', path: 'src/auth/session.ts' }), makeChunk({ id: 'b', path: 'src/b.ts' })];
    const { chunks: ranked, sequence } = rank(chunks, { commitOrder: ['a', 'b'] });

    // No code-search heuristic emitted by default.
    expect(ranked.flatMap((c) => c.signals).some((s) => s.id === 'code-search-refs')).toBe(false);
    // Ranking still produced scores and a full ordering.
    expect(ranked.every((c) => typeof c.score === 'number')).toBe(true);
    expect(sequence.causalOrder).toHaveLength(2);
  });

  it('rankWith default (no options) equals rank (code search off)', () => {
    const chunks = [
      withStats(makeChunk({ id: 'a', path: 'src/auth/x.ts' }), { additions: 5, deletions: 1 }),
      makeChunk({ id: 'b', path: 'src/b.ts' }),
    ];
    const viaRank = rank(chunks.map((c) => ({ ...c })), { commitOrder: ['a', 'b'] });
    const viaRankWith = rankWith(chunks.map((c) => ({ ...c })), { commitOrder: ['a', 'b'] }, {});
    expect(JSON.stringify(viaRankWith)).toBe(JSON.stringify(viaRank));
  });

  it('when enabled, emits a clearly-labeled imprecise heuristic and lifts the score', () => {
    const chunk = withStats(makeChunk({ id: 'a', path: 'src/core.ts' }), {
      changedSymbols: ['coreThing'],
    });
    const ctx = { commitOrder: ['a'] };

    const off = rankWith([{ ...chunk }], ctx, {});
    const codeSearch: CodeSearchRefCounter = (symbol) => (symbol === 'corething' ? 12 : undefined);
    const on = rankWith([{ ...chunk }], ctx, { codeSearch });

    const onSignal = on.chunks[0]!.signals.find((s) => s.id === 'code-search-refs')!;
    expect(onSignal).toBeDefined();
    expect(onSignal.kind).toBe('heuristic');
    expect(onSignal.reason).toMatch(/imprecise/i);
    expect(onSignal.reason).toMatch(/code search/i);

    // Enabling code search adds weight, so the score rises.
    expect(on.chunks[0]!.score!).toBeGreaterThan(off.chunks[0]!.score!);
  });

  it('degrades gracefully when the code-search counter has no cached answer', () => {
    const chunk = withStats(makeChunk({ id: 'a', path: 'src/core.ts' }), { changedSymbols: ['coreThing'] });
    // Simulates a rate-limited / cache-miss counter: always undefined.
    const codeSearch: CodeSearchRefCounter = () => undefined;
    const { chunks } = rankWith([chunk], { commitOrder: ['a'] }, { codeSearch });
    expect(chunks[0]!.signals.some((s) => s.id === 'code-search-refs')).toBe(false);
    // Still produced a score from the remaining signals.
    expect(typeof chunks[0]!.score).toBe('number');
  });
});

describe('rank — cyclomatic complexity signal', () => {
  it('emits a precise complexity signal above the minimum, lifting the score', () => {
    const flat = withStats(makeChunk({ id: 'a', path: 'src/a.ts' }), { additions: 3 });
    const gnarly = withStats(makeChunk({ id: 'b', path: 'src/b.ts' }), { additions: 3, complexity: 12 });

    const { chunks } = rank([flat, gnarly], { commitOrder: ['a', 'b'] });
    const flatRanked = chunks.find((c) => c.id === 'a')!;
    const gnarlyRanked = chunks.find((c) => c.id === 'b')!;

    const sig = gnarlyRanked.signals.find((s) => s.id === 'complexity')!;
    expect(sig).toBeDefined();
    expect(sig.kind).toBe('precise');
    expect(sig.reason).toMatch(/complexity is 12/i);
    expect(sig.reason).toMatch(/11 decision points/i);
    // Same change size; the complex chunk outscores the flat one.
    expect(gnarlyRanked.score!).toBeGreaterThan(flatRanked.score!);
    // No signal emitted for the flat chunk.
    expect(flatRanked.signals.some((s) => s.id === 'complexity')).toBe(false);
  });

  it('stays silent below the minimum complexity threshold', () => {
    const chunk = withStats(makeChunk({ id: 'a', path: 'src/a.ts' }), { complexity: 4 });
    const { chunks } = rank([chunk], { commitOrder: ['a'] });
    expect(chunks[0]!.signals.some((s) => s.id === 'complexity')).toBe(false);
  });

  it('caps the complexity weight so one huge function does not dominate', () => {
    const huge = withStats(makeChunk({ id: 'a', path: 'src/a.ts' }), { complexity: 500 });
    const { chunks } = rank([huge], { commitOrder: ['a'] });
    const sig = chunks[0]!.signals.find((s) => s.id === 'complexity')!;
    expect(sig.weight).toBeLessThanOrEqual(6);
  });
});

describe('rank — HISTORY-TIER heuristics (opt-in via ctx.history)', () => {
  const ids = (chunk: Chunk): string[] => chunk.signals.map((s) => s.id);

  it('fires nothing when ctx.history is absent (default)', () => {
    const { chunks } = rank([makeChunk({ id: 'a', path: 'src/a.ts' })], { commitOrder: ['a'] });
    const hist = ['change-frequency', 'bus-factor', 'first-time-author', 'revert-history'];
    expect(ids(chunks[0]!).some((id) => hist.includes(id))).toBe(false);
  });

  it('emits a labeled hotspot heuristic for a frequently-changed file', () => {
    const { chunks } = rank([makeChunk({ id: 'a', path: 'src/hot.ts' })], {
      commitOrder: ['a'],
      history: [
        { path: 'src/hot.ts', windowDays: 90, commitCount: 12, distinctAuthors: 4, topAuthorShare: 0.4, revertCount: 0 },
      ],
    });
    const sig = chunks[0]!.signals.find((s) => s.id === 'change-frequency')!;
    expect(sig).toBeDefined();
    expect(sig.kind).toBe('heuristic');
    expect(sig.reason).toMatch(/12 commits in the last 90 days/i);
    expect(sig.weight!).toBeGreaterThan(0);
  });

  it('emits bus-factor, first-time-author, and revert signals', () => {
    const { chunks } = rank([makeChunk({ id: 'a', path: 'src/owned.ts' })], {
      commitOrder: ['a'],
      history: [
        {
          path: 'src/owned.ts',
          windowDays: 90,
          commitCount: 6,
          distinctAuthors: 1,
          topAuthorShare: 1,
          authorIsFirstTimeToucher: true,
          revertCount: 2,
        },
      ],
    });
    const got = ids(chunks[0]!);
    expect(got).toContain('bus-factor');
    expect(got).toContain('first-time-author');
    expect(got).toContain('revert-history');
    // Revert weight is capped.
    expect(chunks[0]!.signals.find((s) => s.id === 'revert-history')!.weight!).toBeLessThanOrEqual(6);
  });

  it('stays quiet below the hotspot threshold and only maps by path', () => {
    const { chunks } = rank(
      [makeChunk({ id: 'a', path: 'src/a.ts' }), makeChunk({ id: 'b', path: 'src/b.ts' })],
      {
        commitOrder: ['a', 'b'],
        history: [
          { path: 'src/a.ts', windowDays: 90, commitCount: 3, distinctAuthors: 1, topAuthorShare: 1, revertCount: 0 },
        ],
      },
    );
    // a: only 3 commits (< 5) and commitCount 3 with single owner still yields bus-factor,
    // but NOT change-frequency; b has no history entry → no history signals at all.
    const a = chunks.find((c) => c.id === 'a')!;
    const b = chunks.find((c) => c.id === 'b')!;
    expect(a.signals.some((s) => s.id === 'change-frequency')).toBe(false);
    expect(b.signals.some((s) => ['change-frequency', 'bus-factor', 'revert-history'].includes(s.id))).toBe(false);
  });
});
