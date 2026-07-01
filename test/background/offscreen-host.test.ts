/**
 * U2 offscreen-host tests (plan §U2):
 *  - the SW creates the offscreen document exactly once (idempotent), then
 *    round-trips an AnalyzePrRequest → AnalyzePrResponse to get a manifest;
 *  - an existing document is not re-created;
 *  - an offscreen-reported analysis error surfaces as a throw;
 *  - a runtime without chrome.offscreen throws a clear error (Firefox path).
 */
import { describe, expect, it } from 'vitest';
import {
  OFFSCREEN_URL,
  analyzeInOffscreen,
  ensureOffscreenDocument,
  type OffscreenRuntime,
} from '../../src/background/offscreen-host.js';
import { ANALYZE_PR_MESSAGE, type AnalyzePrRequest, type AnalyzePrResponse } from '../../src/offscreen/contract.js';
import type { AnalysisInput } from '../../src/analysis/types.js';
import type { NarrativeManifest } from '../../src/manifest-model/schema.js';

function input(): AnalysisInput {
  return {
    pr: { owner: 'octocat', repo: 'hello-world', number: 7, headSha: 'b'.repeat(40) },
    files: [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 0 }],
    commits: [{ sha: 'b'.repeat(40), message: 'x' }],
  };
}

function manifest(): NarrativeManifest {
  return {
    schemaVersion: 1,
    pr: input().pr,
    chunks: [],
    sequence: { causalOrder: [], commitOrder: [] },
    verdicts: [],
  };
}

/** A fake offscreen runtime recording creation + the messages it received. */
function fakeRuntime(
  opts: { existing?: boolean; respond?: (req: AnalyzePrRequest) => AnalyzePrResponse } = {},
): OffscreenRuntime & { created: number; sent: AnalyzePrRequest[]; exists: boolean } {
  const state = {
    created: 0,
    sent: [] as AnalyzePrRequest[],
    exists: opts.existing ?? false,
    async hasDocument() {
      return state.exists;
    },
    async createDocument() {
      state.created += 1;
      state.exists = true;
    },
    async sendMessage(message: AnalyzePrRequest): Promise<AnalyzePrResponse> {
      state.sent.push(message);
      return opts.respond ? opts.respond(message) : { ok: true, manifest: manifest() };
    },
  };
  return state;
}

describe('ensureOffscreenDocument', () => {
  it('creates the document when none exists', async () => {
    const rt = fakeRuntime({ existing: false });
    await ensureOffscreenDocument(rt);
    expect(rt.created).toBe(1);
  });

  it('does not re-create an existing document', async () => {
    const rt = fakeRuntime({ existing: true });
    await ensureOffscreenDocument(rt);
    expect(rt.created).toBe(0);
  });

  it('exposes the offscreen page URL the build emits', () => {
    expect(OFFSCREEN_URL).toBe('offscreen/index.html');
  });
});

describe('analyzeInOffscreen (create doc + round-trip)', () => {
  it('ensures the doc then round-trips an AnalyzePrRequest→AnalyzePrResponse', async () => {
    const rt = fakeRuntime();
    const result = await analyzeInOffscreen(input(), rt);

    // Created once.
    expect(rt.created).toBe(1);
    // Sent exactly one correctly-shaped request.
    expect(rt.sent).toHaveLength(1);
    expect(rt.sent[0]?.type).toBe(ANALYZE_PR_MESSAGE);
    expect(rt.sent[0]?.target).toBe('offscreen');
    expect(rt.sent[0]?.input.pr.number).toBe(7);
    // Got the manifest back.
    expect(result.pr.number).toBe(7);
    expect(result.schemaVersion).toBe(1);
  });

  it('reuses an already-created document (no duplicate create)', async () => {
    const rt = fakeRuntime({ existing: true });
    await analyzeInOffscreen(input(), rt);
    expect(rt.created).toBe(0);
    expect(rt.sent).toHaveLength(1);
  });

  it('throws when the offscreen document reports an analysis error', async () => {
    const rt = fakeRuntime({ respond: () => ({ ok: false, error: 'grammar load failed' }) });
    await expect(analyzeInOffscreen(input(), rt)).rejects.toThrow(/grammar load failed/);
  });

  it('throws a clear error when the runtime has no offscreen support (Firefox)', async () => {
    await expect(analyzeInOffscreen(input(), undefined)).rejects.toThrow(
      /offscreen documents are unavailable/i,
    );
  });
});
