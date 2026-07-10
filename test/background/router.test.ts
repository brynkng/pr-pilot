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
import {
  buildManifest,
  handleRequest,
  type DeviceFlowDeps,
  type SwDeps,
} from '../../src/background/index.js';
import {
  GET_MANIFEST,
  GET_PENDING_DEVICE_CODE,
  GET_REVIEW_STATE,
  SAVE_REVIEW_STATE,
  SUBMIT_REVIEW,
  type ContentToSwRequest,
  type GetPendingDeviceCodeResponse,
} from '../../src/background/messages.js';
import {
  clearPendingUserCode,
  setPendingUserCode,
  type PendingCodeStorage,
} from '../../src/background/github/pending-code.js';
import type { PatTokenProvider } from '../../src/background/github/auth.js';
import type { RawPrData } from '../../src/background/github/pulls.js';
import { GithubApiError, type GithubClient } from '../../src/background/github/client.js';
import type { SubmitVerdictReviewParams } from '../../src/background/github/reviews.js';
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
  deps: SwDeps;
  seen: { fetched: number; analyzed: AnalysisInput[] };
} {
  const seen = { fetched: 0, analyzed: [] as AnalysisInput[] };
  const deps: SwDeps = {
    fetchRawPrData: async () => {
      seen.fetched += 1;
      return rawPrData();
    },
    analyze: async (inputArg: AnalysisInput) => {
      seen.analyzed.push(inputArg);
      return manifestFor(inputArg.pr);
    },
    createClient: () => ({}) as unknown as GithubClient,
    // U7 submit is exercised by the reviews suite; the U2 router tests never
    // dispatch a submit-review, so a throwing stub asserts it is not called here.
    submitReview: async () => {
      throw new Error('submitReview not expected in this test');
    },
  };
  return { deps, seen };
}

describe('buildManifest (RawPrData → AnalysisInput handoff)', () => {
  it('fetches raw PR data then forwards it verbatim to offscreen analysis', async () => {
    const { deps, seen } = fakeDeps();
    const { manifest, intentFile } = await buildManifest(
      { owner: PR.owner, repo: PR.repo, number: PR.number },
      deps,
    );
    expect(seen.fetched).toBe(1);
    // The exact RawPrData object flows into analyze() as AnalysisInput.
    expect(seen.analyzed).toHaveLength(1);
    expect(seen.analyzed[0]?.pr.number).toBe(42);
    expect(seen.analyzed[0]?.files[0]?.path).toBe('src/index.ts');
    expect(manifest.pr.number).toBe(42);
    // No docs/intent/<branch>.json in this fixture's RawPrData → omitted.
    expect(intentFile).toBeUndefined();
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
    expect('ok' in response && response.ok).toBe(true);
    if ('ok' in response && response.ok && 'manifest' in response) {
      expect(response.manifest.pr.number).toBe(42);
      expect(response.manifest.chunks).toHaveLength(1);
    }
  });

  it('carries the committed intent file (feat/author-mode-annotations R6) when RawPrData.intent is present and valid', async () => {
    const intentJson = JSON.stringify({
      schemaVersion: 1,
      capturedAgainst: { owner: PR.owner, repo: PR.repo, baseSha: 'base', headSha: PR.headSha },
      entries: [
        { anchor: { path: 'src/index.ts' }, decision: { chosen: 'skill-authored approach' } },
      ],
    });
    const deps: SwDeps = {
      fetchRawPrData: async () => ({ ...rawPrData(), intent: intentJson }),
      analyze: async (inputArg) => manifestFor(inputArg.pr),
      createClient: () => ({}) as unknown as GithubClient,
      submitReview: async () => {
        throw new Error('submitReview not expected in this test');
      },
    };
    const request: ContentToSwRequest = {
      type: GET_MANIFEST,
      target: 'sw',
      coordinates: { owner: PR.owner, repo: PR.repo, number: PR.number },
    };
    const response = await handleRequest(request, deps);
    expect('ok' in response && response.ok).toBe(true);
    if ('ok' in response && response.ok && 'manifest' in response) {
      expect(response.intentFile?.entries[0]?.decision?.chosen).toBe('skill-authored approach');
    }
  });

  it('omits intentFile (never throws) when RawPrData.intent is malformed', async () => {
    const deps: SwDeps = {
      fetchRawPrData: async () => ({ ...rawPrData(), intent: '{ not valid json' }),
      analyze: async (inputArg) => manifestFor(inputArg.pr),
      createClient: () => ({}) as unknown as GithubClient,
      submitReview: async () => {
        throw new Error('submitReview not expected in this test');
      },
    };
    const request: ContentToSwRequest = {
      type: GET_MANIFEST,
      target: 'sw',
      coordinates: { owner: PR.owner, repo: PR.repo, number: PR.number },
    };
    const response = await handleRequest(request, deps);
    expect('ok' in response && response.ok).toBe(true);
    if ('ok' in response && response.ok && 'manifest' in response) {
      expect(response.intentFile).toBeUndefined();
      expect(response.manifest.pr.number).toBe(42); // structural manifest unaffected
    }
  });

  it('returns { ok:false } (never throws) when the pipeline fails', async () => {
    const deps: SwDeps = {
      fetchRawPrData: async () => {
        throw new Error('403 rate limited');
      },
      analyze: async () => manifestFor(PR),
      createClient: () => ({}) as unknown as GithubClient,
      submitReview: async () => {
        throw new Error('submitReview not expected in this test');
      },
    };
    const response = await handleRequest(
      { type: GET_MANIFEST, target: 'sw', coordinates: { owner: 'o', repo: 'r', number: 1 } },
      deps,
    );
    expect('ok' in response && response.ok).toBe(false);
    if ('ok' in response && !response.ok) expect(response.error).toMatch(/rate limited/);
  });

  it('maps a 404 on the PR fetch to the install-gating state (App lacks repo access)', async () => {
    // A GitHub App user-to-server token gets 404 (not 403) for a repo its
    // installation does not cover — GitHub hides existence. Surface the
    // actionable install prompt, not a bare "Not Found".
    const deps: SwDeps = {
      fetchRawPrData: async () => {
        throw new GithubApiError(404, 'GitHub API 404 Not Found', '{"message":"Not Found"}');
      },
      analyze: async () => manifestFor(PR),
      createClient: () => ({}) as unknown as GithubClient,
      submitReview: async () => {
        throw new Error('submitReview not expected in this test');
      },
    };
    const response = await handleRequest(
      { type: GET_MANIFEST, target: 'sw', coordinates: { owner: 'o', repo: 'r', number: 1 } },
      deps,
    );
    expect('ok' in response && response.ok).toBe(false);
    if ('ok' in response && !response.ok && 'appNotInstalled' in response) {
      expect(response.appNotInstalled).toBe(true);
      expect(response.error).toMatch(/isn't installed/i);
    } else {
      throw new Error('expected an appNotInstalled get-manifest response');
    }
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
    expect('ok' in saveResp && saveResp.ok).toBe(true);

    const getResp = await handleRequest({ type: GET_REVIEW_STATE, target: 'sw', pr: PR }, deps);
    expect('ok' in getResp && getResp.ok).toBe(true);
    if ('ok' in getResp && getResp.ok && 'state' in getResp) {
      expect(getResp.state.verdicts).toHaveLength(1);
      expect(getResp.state.verdicts[0]?.chunkId).toBe('c1');
    }
  });

  it('routes a submit-review request: fetches file patches + resolves chunk paths (U7)', async () => {
    const seenParams: SubmitVerdictReviewParams[] = [];
    const deps: SwDeps = {
      fetchRawPrData: async () => rawPrData(), // provides files (with patches) for anchoring
      analyze: async () => manifestFor(PR),
      createClient: () => ({}) as unknown as GithubClient,
      submitReview: async (_client, params) => {
        seenParams.push(params);
        return { status: 'submitted', review: { id: 7, htmlUrl: 'u' }, event: 'COMMENT', commitId: PR.headSha, anchored: [] };
      },
    };

    const response = await handleRequest(
      {
        type: SUBMIT_REVIEW,
        target: 'sw',
        pr: PR,
        verdicts: [{ chunkId: 'c1', chunkContentHash: 'h', kind: 'comment', note: 'n' }],
        chunkPaths: { c1: 'src/index.ts' },
      },
      deps,
    );

    expect('ok' in response && response.ok).toBe(true);
    if ('ok' in response && response.ok && 'result' in response)
      expect(response.result.status).toBe('submitted');
    // The SW forwarded the fetched files (for hunk anchoring) and a working
    // chunkId→path resolver built from the request's chunkPaths.
    expect(seenParams).toHaveLength(1);
    expect(seenParams[0]?.files[0]?.path).toBe('src/index.ts');
    expect(
      seenParams[0]?.chunkPath?.({ chunkId: 'c1', chunkContentHash: 'h', kind: 'comment' }),
    ).toBe('src/index.ts');
  });

  it('returns { ok:false } (never throws) when submit fetch fails', async () => {
    const deps: SwDeps = {
      fetchRawPrData: async () => {
        throw new Error('network down');
      },
      analyze: async () => manifestFor(PR),
      createClient: () => ({}) as unknown as GithubClient,
      submitReview: async () => {
        throw new Error('should not reach submit');
      },
    };
    const response = await handleRequest(
      { type: SUBMIT_REVIEW, target: 'sw', pr: PR, verdicts: [], chunkPaths: {} },
      deps,
    );
    expect('ok' in response && response.ok).toBe(false);
    if ('ok' in response && !response.ok) expect(response.error).toMatch(/network down/);
  });
});

// ---------------------------------------------------------------------------
// GET_PENDING_DEVICE_CODE — the SW brokers the pending display code to the
// content script (Bug 1: content scripts can't read the trusted storage.local).
// ---------------------------------------------------------------------------

describe('handleRequest — GET_PENDING_DEVICE_CODE', () => {
  afterEach(() => uninstallChrome());

  /** Deps whose device-flow slice wires a controllable pendingCodeStorage. */
  function depsWithPendingStorage(storage: PendingCodeStorage): SwDeps {
    const deviceFlow: DeviceFlowDeps = {
      resolveClientId: async () => 'Iv1.client',
      requestDeviceCode: async () => {
        throw new Error('not used');
      },
      pollForAccessToken: async () => {
        throw new Error('not used');
      },
      tokenProvider: { getToken: async () => undefined } as unknown as Pick<
        PatTokenProvider,
        'getToken'
      >,
      pendingCodeStorage: storage,
    };
    return {
      fetchRawPrData: async () => {
        throw new Error('not used');
      },
      analyze: async () => {
        throw new Error('not used');
      },
      createClient: () => ({}) as unknown as GithubClient,
      submitReview: async () => {
        throw new Error('not used');
      },
      deviceFlow,
    };
  }

  it('returns the pending display code when one is set (never the secret device_code)', async () => {
    const area = new FakeStorageArea();
    const storage = area as unknown as PendingCodeStorage;
    await setPendingUserCode('WDJB-MJHT', storage);

    const response = (await handleRequest(
      { type: GET_PENDING_DEVICE_CODE, target: 'sw' },
      depsWithPendingStorage(storage),
    )) as GetPendingDeviceCodeResponse;

    expect(response).toEqual({ code: 'WDJB-MJHT' });
    // Only the short display code round-trips; the response carries nothing else
    // (no device_code / token field could leak through this shape).
    expect(Object.keys(response)).toEqual(['code']);
  });

  it('returns { code: null } when no code is pending', async () => {
    const area = new FakeStorageArea();
    const storage = area as unknown as PendingCodeStorage;

    const response = (await handleRequest(
      { type: GET_PENDING_DEVICE_CODE, target: 'sw' },
      depsWithPendingStorage(storage),
    )) as GetPendingDeviceCodeResponse;

    expect(response).toEqual({ code: null });
  });

  it('returns { code: null } for a cleared code', async () => {
    const area = new FakeStorageArea();
    const storage = area as unknown as PendingCodeStorage;
    await setPendingUserCode('WDJB-MJHT', storage);
    await clearPendingUserCode(storage);

    const response = (await handleRequest(
      { type: GET_PENDING_DEVICE_CODE, target: 'sw' },
      depsWithPendingStorage(storage),
    )) as GetPendingDeviceCodeResponse;

    expect(response).toEqual({ code: null });
  });

  it('returns { code: null } for a stale (>TTL) code', async () => {
    // Write a code far in the past so readPendingUserCode treats it as absent.
    const area = new FakeStorageArea();
    const storage = area as unknown as PendingCodeStorage;
    await setPendingUserCode('OLDCODE0', storage, () => 0);

    const response = (await handleRequest(
      { type: GET_PENDING_DEVICE_CODE, target: 'sw' },
      depsWithPendingStorage(storage),
    )) as GetPendingDeviceCodeResponse;

    // Date.now() is "now" (far past the epoch-0 createdAt + 15min TTL).
    expect(response).toEqual({ code: null });
  });
});
