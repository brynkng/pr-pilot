/**
 * U4 offscreen-pipeline tests (plan §U4):
 *  - segment → noise → (injected fake rank) → valid NarrativeManifest
 *  - manifest passes U1 validation; provenance structural; verdicts empty
 *  - noise annotations from classification land on the corresponding chunks
 *  - message-contract guard accepts well-formed / rejects malformed requests
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ANALYZE_PR_MESSAGE,
  BUNDLED_GRAMMARS,
  isAnalyzePrRequest,
  runAnalysis,
} from '../../src/offscreen/index.js';
import { __resetGrammarCacheForTests } from '../../src/analysis/segment.js';
import { __setAstGrepWasmBytesLoaderForTests } from '../../src/analysis/astgrep.js';
import { validateManifest } from '../../src/manifest-model/validate.js';
import type { Chunk, NarrativeSequence } from '../../src/manifest-model/schema.js';
import type { AnalysisInput, RankFn } from '../../src/analysis/types.js';
import { fsGrammarLoader, fsAstGrepWasmBytes } from '../analysis/_grammars.js';
import type { IntentFile } from '../../src/manifest-model/intent.js';

/** Build a unified-diff patch adding every line of `content`. */
function added(content: string): string {
  const lines = content.split('\n');
  return [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n');
}

/**
 * A fake ranker (stands in for U5). Assigns a descending score by input order,
 * marks each signal, and produces a causal order that puts substantive chunks
 * (no noise) before demoted ones. Exercises the injection seam only.
 */
const fakeRank: RankFn = (chunks: Chunk[], ctx) => {
  const scored = chunks.map((c, i) => ({
    ...c,
    score: chunks.length - i,
    signals: [
      {
        id: 'fake',
        kind: 'heuristic' as const,
        reason: 'fake ranker: order-based score',
        provenance: 'structural' as const,
      },
    ],
  }));
  const substantive = scored.filter((c) => !c.noise).map((c) => c.id);
  const demoted = scored.filter((c) => c.noise).map((c) => c.id);
  const sequence: NarrativeSequence = {
    causalOrder: [...substantive, ...demoted],
    commitOrder: ctx.commitOrder,
  };
  return { chunks: scored, sequence };
};

function sampleInput(): AnalysisInput {
  return {
    pr: { owner: 'chartbeat', repo: 'chartbeat', number: 42, headSha: 'abc123' },
    files: [
      {
        path: 'src/auth/session.ts',
        status: 'modified',
        additions: 20,
        deletions: 3,
        patch: added(
          [
            "import { verify } from './jwt';",
            'export function validate(token: string): boolean {',
            '  return verify(token);',
            '}',
          ].join('\n'),
        ),
      },
      {
        path: 'package-lock.json',
        status: 'modified',
        additions: 500,
        deletions: 480,
        patch: added('{\n  "lockfileVersion": 3\n}'),
      },
      {
        path: 'scripts/tool.py', // unsupported → text fallback
        status: 'added',
        additions: 2,
        deletions: 0,
        patch: added('def main():\n    pass'),
      },
    ],
    commits: [{ sha: 'abc123', message: 'Tighten session validation' }],
  };
}

describe('runAnalysis (segment → noise → inject rank → manifest)', () => {
  beforeEach(() => {
    __resetGrammarCacheForTests();
    __setAstGrepWasmBytesLoaderForTests(fsAstGrepWasmBytes);
  });

  it('assembles a manifest that passes U1 validation', async () => {
    const manifest = await runAnalysis(sampleInput(), fakeRank, fsGrammarLoader);

    const result = validateManifest(manifest);
    expect(result.valid).toBe(true);

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.pr.number).toBe(42);
    expect(manifest.verdicts).toEqual([]);
    // Sequence references only real chunk ids.
    const ids = new Set(manifest.chunks.map((c) => c.id));
    for (const id of manifest.sequence.causalOrder) expect(ids.has(id)).toBe(true);
    for (const id of manifest.sequence.commitOrder) expect(ids.has(id)).toBe(true);
    // Every chunk is structural.
    for (const c of manifest.chunks) expect(c.provenance).toBe('structural');
  });

  it('annotates the lockfile chunk as generated noise and leaves auth substantive', async () => {
    const manifest = await runAnalysis(sampleInput(), fakeRank, fsGrammarLoader);

    const lockChunks = manifest.chunks.filter((c) => c.path === 'package-lock.json');
    expect(lockChunks.length).toBeGreaterThan(0);
    for (const c of lockChunks) {
      expect(c.noise?.kind).toBe('generated');
      expect(c.noise?.reason.length).toBeGreaterThan(0);
    }

    const authChunks = manifest.chunks.filter((c) => c.path === 'src/auth/session.ts');
    expect(authChunks.length).toBeGreaterThan(0);
    for (const c of authChunks) expect(c.noise).toBeUndefined();

    // Causal order places substantive (un-demoted) chunks before demoted ones.
    const firstDemotedIdx = manifest.sequence.causalOrder.findIndex((id) =>
      manifest.chunks.find((c) => c.id === id)?.noise,
    );
    const lastSubstantiveIdx = manifest.sequence.causalOrder.reduce(
      (acc, id, i) => (manifest.chunks.find((c) => c.id === id)?.noise ? acc : i),
      -1,
    );
    expect(lastSubstantiveIdx).toBeLessThan(firstDemotedIdx);
  });

  it('demotes a function moved to another file as "moved" noise', async () => {
    const fn = [
      'export function computeTotal(items) {',
      '  let total = 0;',
      '  for (const item of items) {',
      '    total += item.price * item.quantity;',
      '  }',
      '  return total;',
      '}',
    ].join('\n');
    // Removal patch: the function leaves src/lib/pricing.ts (old side only).
    const removalPatch = [
      `@@ -1,${fn.split('\n').length} +0,0 @@`,
      ...fn.split('\n').map((l) => `-${l}`),
    ].join('\n');

    const input: AnalysisInput = {
      pr: { owner: 'chartbeat', repo: 'chartbeat', number: 7, headSha: 'sha' },
      files: [
        { path: 'src/lib/pricing.ts', status: 'modified', additions: 0, deletions: 7, patch: removalPatch },
        { path: 'src/lib/totals.ts', status: 'added', additions: 7, deletions: 0, patch: added(fn), content: fn },
      ],
      commits: [{ sha: 'sha', message: 'Move computeTotal into totals.ts' }],
    };

    const manifest = await runAnalysis(input, fakeRank, fsGrammarLoader);
    const moved = manifest.chunks.find((c) => c.path === 'src/lib/totals.ts' && c.noise?.kind === 'moved');
    expect(moved).toBeDefined();
    expect(moved!.noise!.reason).toMatch(/moved unchanged from src\/lib\/pricing\.ts/i);
  });

  it('injected ranker actually shapes scores + sequence', async () => {
    const manifest = await runAnalysis(sampleInput(), fakeRank, fsGrammarLoader);
    // fakeRank assigns a score to every chunk and a non-empty signal.
    for (const c of manifest.chunks) {
      expect(typeof c.score).toBe('number');
      expect(c.signals[0]?.id).toBe('fake');
    }
  });

  it('degrades cleanly when the grammar loader throws (text chunks, still valid)', async () => {
    const throwingLoader = async () => {
      throw new Error('no grammars in this context');
    };
    const manifest = await runAnalysis(sampleInput(), fakeRank, throwingLoader);
    expect(validateManifest(manifest).valid).toBe(true);
    // Each file collapses to a single whole-file chunk.
    expect(manifest.chunks.filter((c) => c.path === 'src/auth/session.ts')).toHaveLength(1);
  });
});

describe('runAnalysis — carrying the PR-whole note onto the manifest (U4)', () => {
  beforeEach(() => {
    __resetGrammarCacheForTests();
    __setAstGrepWasmBytesLoaderForTests(fsAstGrepWasmBytes);
  });

  function intentWithNote(note: string): string {
    const intent: IntentFile = {
      schemaVersion: 1,
      capturedAgainst: { owner: 'chartbeat', repo: 'chartbeat', baseSha: 'base', headSha: 'abc123' },
      entries: [],
      note,
    };
    return JSON.stringify(intent);
  }

  it('sets manifest.note from the intent file root note when present', async () => {
    const input = { ...sampleInput(), intent: intentWithNote('Ignore the test churn.') };
    const manifest = await runAnalysis(input, fakeRank, fsGrammarLoader);
    expect(manifest.note).toBe('Ignore the test churn.');
  });

  it('leaves manifest.note undefined when no intent input is provided', async () => {
    const manifest = await runAnalysis(sampleInput(), fakeRank, fsGrammarLoader);
    expect(manifest.note).toBeUndefined();
  });

  it('leaves manifest.note undefined (and chunks unchanged) on invalid intent JSON, without throwing', async () => {
    const input = { ...sampleInput(), intent: '{ not valid json' };
    const manifest = await runAnalysis(input, fakeRank, fsGrammarLoader);
    expect(manifest.note).toBeUndefined();
    expect(validateManifest(manifest).valid).toBe(true);
  });
});

describe('offscreen message contract', () => {
  it('accepts a well-formed analyze-PR request', () => {
    const req = { type: ANALYZE_PR_MESSAGE, target: 'offscreen', input: sampleInput() };
    expect(isAnalyzePrRequest(req)).toBe(true);
  });

  it('rejects malformed messages', () => {
    expect(isAnalyzePrRequest(null)).toBe(false);
    expect(isAnalyzePrRequest({})).toBe(false);
    expect(isAnalyzePrRequest({ type: ANALYZE_PR_MESSAGE })).toBe(false);
    expect(isAnalyzePrRequest({ type: 'other', target: 'offscreen', input: {} })).toBe(false);
    expect(isAnalyzePrRequest({ type: ANALYZE_PR_MESSAGE, target: 'sw', input: {} })).toBe(false);
  });

  it('exposes the bounded bundled grammar set', () => {
    const langs = BUNDLED_GRAMMARS.map((g) => g.language).sort();
    expect(langs).toEqual(['javascript', 'json', 'tsx', 'typescript']);
    for (const g of BUNDLED_GRAMMARS) expect(g.file.endsWith('.wasm')).toBe(true);
  });
});
