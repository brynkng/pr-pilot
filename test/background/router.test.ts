/**
 * U2 service-worker router tests (plan §U2):
 *  - a content→SW get-manifest request round-trips through the orchestration
 *    (github fetch + offscreen analyze mocked) and resolves a manifest;
 *  - the RawPrData→AnalysisInput handoff is exercised (fetch result flows to
 *    analyze unchanged);
 *  - errors from the pipeline are returned as a scrubbed { ok:false } response,
 *    never thrown out of the handler;
 *  - review-state get/save requests round-trip through storage.
 */
import { describe, expect, it, vi } from 'vitest';
// The real webextension-polyfill throws at import unless chrome.runtime.id is
// set; mock it with a lazy delegate to whatever chrome the test installs.
vi.mock('webextension-polyfill', () => import('../_polyfill-mock.js'));
import { buildManifest, handleRequest } from '../../src/background/index.js';
import {
  GET_MANIFEST,
  GET_REVIEW_STATE,
  SAVE_REVIEW_STATE,
  type ContentToSwRequest,
} from '../../src/background/messages.js';
import type { RawPrData } from '../../src/background/github/pulls.js';
import type { GithubClient } from '../../src/background/github/client.js';
import type { NarrativeManifest, PullRequestRef } from '../../src/manifest-model/schema.js';
import type { AnalysisInput } from '../../src/analysis/types.js';
import { FakeStorageArea, installChromeStorage, uninstallChrome } from './github/helpers.js';
import { afterEach } from 'vitest';

const PR: PullRequestRef = { owner: 'octocat', repo: 'hello-world', number: 42, headSha: 'c'.repeat(40) };

function rawPrData(): RawPrData {
  return {
    pr: PR,
    files: [{ path: 'src/index.ts', status: 'modified', additions: 3, deletions: 1 }],
    commits: [{ sha: 'c'.repeat(40), message: 'change' }],
  };
}

function manifestFor(pr: PullRequestRef): NarrativeManifest {
  return {
    schemaVersion: 1,
    pr,
    chunks: [
      { id: 'c1', contentHash: 'h', path: 'src/index.ts', title: 'x', signals: [], provenance: 'structural' },
    ],
    sequence: { causalOrder: ['c1'], commitOrder: ['c1'] },
    verdicts: [],
  };
}

/** Deps wiring a fake github fetch + a fake offscreen analyze. */
function fakeDeps(): {
  deps: Parameters<typeof buildManifest>[1];
  seen: { fetched: number; analyzed: AnalysisInput[] };
} {
  const seen = { fetched: 0, analyzed: [] as AnalysisInput[] };
  const deps: Parameters<typeof buildManifest>[1] = {
    fetchRawPrData: async () => {
      seen.fetched += 1;
      return rawPrData();
    },
    analyze: async (inputArg: AnalysisInput) => {
      seen.analyzed.push(inputArg);
      return manifestFor(inputArg.pr);
    },
    createClient: () => ({}) as unknown as GithubClient,
  };
  return { deps, seen };
}

describe('buildManifest (RawPrData → AnalysisInput handoff)', () => {
  it('fetches raw PR data then forwards it verbatim to offscreen analysis', async () => {
    const { deps, seen } = fakeDeps();
    const manifest = await buildManifest(
      { owner: PR.owner, repo: PR.repo, number: PR.number },
      deps,
    );
    expect(seen.fetched).toBe(1);
    // The exact RawPrData object flows into analyze() as AnalysisInput.
    expect(seen.analyzed).toHaveLength(1);
    expect(seen.analyzed[0]?.pr.number).toBe(42);
    expect(seen.analyzed[0]?.files[0]?.path).toBe('src/index.ts');
    expect(manifest.pr.number).toBe(42);
  });
});

describe('handleRequest (content↔SW round-trip)', () => {
  afterEach(() => uninstallChrome());

  it('resolves a manifest for a get-manifest request', async () => {
    const { deps } = fakeDeps();
    const request: ContentToSwRequest = {
      type: GET_MANIFEST,
      target: 'sw',
      coordinates: { owner: PR.owner, repo: PR.repo, number: PR.number },
    };
    const response = await handleRequest(request, deps);
    expect(response.ok).toBe(true);
    if (response.ok && 'manifest' in response) {
      expect(response.manifest.pr.number).toBe(42);
      expect(response.manifest.chunks).toHaveLength(1);
    }
  });

  it('returns { ok:false } (never throws) when the pipeline fails', async () => {
    const deps: Parameters<typeof buildManifest>[1] = {
      fetchRawPrData: async () => {
        throw new Error('403 rate limited');
      },
      analyze: async () => manifestFor(PR),
      createClient: () => ({}) as unknown as GithubClient,
    };
    const response = await handleRequest(
      { type: GET_MANIFEST, target: 'sw', coordinates: { owner: 'o', repo: 'r', number: 1 } },
      deps,
    );
    expect(response.ok).toBe(false);
    if (!response.ok) expect(response.error).toMatch(/rate limited/);
  });

  it('round-trips review state through storage (save then get)', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    // storage/state.ts uses browser.storage.local; the polyfill maps it to
    // chrome.storage.local, which our fake backs.
    const { deps } = fakeDeps();

    const verdicts = [
      { chunkId: 'c1', chunkContentHash: 'h', kind: 'approve' as const },
    ];
    const saveResp = await handleRequest(
      { type: SAVE_REVIEW_STATE, target: 'sw', pr: PR, verdicts },
      deps,
    );
    expect(saveResp.ok).toBe(true);

    const getResp = await handleRequest({ type: GET_REVIEW_STATE, target: 'sw', pr: PR }, deps);
    expect(getResp.ok).toBe(true);
    if (getResp.ok && 'state' in getResp) {
      expect(getResp.state.verdicts).toHaveLength(1);
      expect(getResp.state.verdicts[0]?.chunkId).toBe('c1');
    }
  });
});
