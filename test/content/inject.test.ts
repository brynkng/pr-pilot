/**
 * U2 content-script tests (plan §U2 test scenarios):
 *  - overlay mounts on a simulated PR page load;
 *  - re-mounts on a simulated `turbo:load` WITHOUT double-injecting (de-dupe);
 *  - PR coordinate detection from the URL;
 *  - content↔SW message round-trip resolves a manifest (messenger mocked);
 *  - the U6 `renderManifest` seam renders the chunk count via textContent.
 *
 * Uses a dependency-free DOM stub (`_dom.ts`) + a mocked SW messenger — the plan
 * calls for a chrome/browser mock, not a real DOM engine.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
// The real webextension-polyfill throws at import unless chrome.runtime.id is
// set; mock it (inject tests always inject their own messenger, so the mock's
// runtime.sendMessage is never exercised here).
vi.mock('webextension-polyfill', () => import('../_polyfill-mock.js'));
// R6 wiring test hook (feat/author-mode-annotations): wrap the REAL
// `mountAuthorMode` so the exact options `inject.ts` builds (in particular
// `resolveExistingIntent`/`resolveCapturedAgainst`) are captured for direct
// assertion, while every other export of `./ui/index.js` — including the
// mounting behavior of `mountAuthorMode` itself — is untouched (delegates to
// the real implementation). `vi.hoisted` is required because `vi.mock`
// factories are hoisted above imports.
const authorModeCapture = vi.hoisted(() => ({
  calls: [] as Array<Parameters<typeof import('../../src/content/ui/author-mode.js').mountAuthorMode>[4]>,
}));
vi.mock('../../src/content/ui/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/content/ui/index.js')>();
  return {
    ...actual,
    mountAuthorMode: (
      ...args: Parameters<typeof actual.mountAuthorMode>
    ): ReturnType<typeof actual.mountAuthorMode> => {
      authorModeCapture.calls.push(args[4]);
      return actual.mountAuthorMode(...args);
    },
  };
});
import {
  OVERLAY_HOST_ID,
  attachVerdictSync,
  detectCoordinates,
  ensureOverlayHost,
  installMountLifecycle,
  mountOverlay,
  parsePrPath,
  prKey,
  renderManifest,
  type ContentMessenger,
} from '../../src/content/inject.js';
import type { GetManifestResponse, GetReviewStateResponse } from '../../src/background/messages.js';
import type { NarrativeManifest } from '../../src/manifest-model/schema.js';
import { VERDICT_PANEL_PART, type VerdictMessenger } from '../../src/content/ui/verdicts.js';
import { buildIntentFileFromEdits, reconcileIntentFiles } from '../../src/content/ui/author-mode.js';
import type { IntentFile } from '../../src/manifest-model/intent.js';
import { AUTO_OPEN_ENABLED_STORAGE_KEY } from '../../src/config.js';
import { FakeStorageArea, installChromeStorage, uninstallChrome } from '../background/github/helpers.js';
import { FakeDocument, FakeWindow, type FakeElement, type FakeShadowRoot } from './_dom.js';
import { findByAttr } from './ui/_render.js';

/** A no-op verdict messenger for renderManifest mounting assertions. */
function noopVerdictMessenger(): VerdictMessenger {
  return {
    async saveState() {
      return { ok: true };
    },
    async submitReview() {
      return { ok: true, result: { status: 'submitted', review: { id: 1, htmlUrl: 'u' }, event: 'COMMENT', commitId: 'x', anchored: [] } };
    },
  };
}

/** A manifest the mocked SW returns. */
function manifest(): NarrativeManifest {
  return {
    schemaVersion: 1,
    pr: { owner: 'octocat', repo: 'hello-world', number: 42, headSha: 'a'.repeat(40) },
    chunks: [
      {
        id: 'c1',
        contentHash: 'h1',
        path: 'src/index.ts',
        title: 'Entry point',
        signals: [],
        provenance: 'structural',
      },
    ],
    sequence: { causalOrder: ['c1'], commitOrder: ['c1'] },
    verdicts: [],
  };
}

/** A messenger that resolves a manifest and counts calls. */
function okMessenger(): ContentMessenger & { calls: number } {
  const m = {
    calls: 0,
    async sendMessage(): Promise<GetManifestResponse> {
      m.calls += 1;
      return { ok: true, manifest: manifest() };
    },
    async getReviewState(): Promise<GetReviewStateResponse> {
      return { ok: true, state: { verdicts: [] } };
    },
  };
  return m;
}

const PR_PATH = '/octocat/hello-world/pull/42';

describe('parsePrPath', () => {
  it('parses owner/repo/number from a PR URL (with and without a sub-tab)', () => {
    expect(parsePrPath(PR_PATH)).toEqual({ owner: 'octocat', repo: 'hello-world', number: 42 });
    expect(parsePrPath('/octocat/hello-world/pull/42/files')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('returns undefined off a PR page', () => {
    expect(parsePrPath('/octocat/hello-world')).toBeUndefined();
    expect(parsePrPath('/octocat/hello-world/issues/42')).toBeUndefined();
    expect(parsePrPath('/')).toBeUndefined();
  });
});

describe('detectCoordinates', () => {
  it('derives coordinates on a PR page and nothing elsewhere', () => {
    const doc = new FakeDocument() as unknown as Document;
    expect(
      detectCoordinates({ pathname: PR_PATH } as Location, doc),
    ).toEqual({ owner: 'octocat', repo: 'hello-world', number: 42 });
    expect(
      detectCoordinates({ pathname: '/octocat/hello-world' } as Location, doc),
    ).toBeUndefined();
  });
});

describe('ensureOverlayHost (shadow DOM + de-dupe)', () => {
  it('creates one host with a shadow root, then de-dupes for the same PR', () => {
    const doc = new FakeDocument();
    const key = prKey({ owner: 'octocat', repo: 'hello-world', number: 42 });

    const first = ensureOverlayHost(doc as unknown as Document, key);
    expect(first).toBeTruthy();
    expect(doc.getElementById(OVERLAY_HOST_ID)).toBeTruthy();

    // Second call for the SAME PR is a no-op (de-dupe → undefined).
    const second = ensureOverlayHost(doc as unknown as Document, key);
    expect(second).toBeUndefined();
    // Still exactly one host in the body.
    expect(doc.body.children.filter((c) => c.id === OVERLAY_HOST_ID)).toHaveLength(1);
  });

  it('re-keys and reuses the host when navigating to a DIFFERENT PR', () => {
    const doc = new FakeDocument();
    const rootA = ensureOverlayHost(doc as unknown as Document, 'octocat/hello-world/42');
    const rootB = ensureOverlayHost(doc as unknown as Document, 'octocat/hello-world/43');
    expect(rootA).toBeTruthy();
    expect(rootB).toBeTruthy(); // different PR → not de-duped
    expect(doc.body.children.filter((c) => c.id === OVERLAY_HOST_ID)).toHaveLength(1);
  });
});

describe('renderManifest (U6 Reader UI seam)', () => {
  it('mounts the Reader UI, rendering PR-derived strings as textContent (no innerHTML)', () => {
    const doc = new FakeDocument();
    const host = doc.createElement('div');
    const root = host.attachShadow({ mode: 'open' }) as unknown as FakeShadowRoot;

    renderManifest(root as unknown as ShadowRoot, manifest());
    const text = root.collectText();
    // U6 replaces the U2 placeholder: the Reader header + the single chunk's
    // title/path render via textContent. (Detailed behavior lives in the
    // test/content/ui/ suites; here we just prove the seam mounts the UI.)
    expect(text).toContain('PR Pilot');
    expect(text).toContain('octocat/hello-world #42');
    expect(text).toContain('Entry point'); // chunk title
    expect(text).toContain('src/index.ts'); // chunk path
  });

  it('also mounts the U7 verdict panel alongside the reader (both in the shadow root)', () => {
    const doc = new FakeDocument();
    const host = doc.createElement('div');
    const root = host.attachShadow({ mode: 'open' }) as unknown as FakeShadowRoot;

    renderManifest(root as unknown as ShadowRoot, manifest(), noopVerdictMessenger());
    // The verdict panel (U7) renders as its own part, for the current chunk.
    const parts = findByAttr(root as unknown as FakeElement, 'part', VERDICT_PANEL_PART);
    expect(parts.length).toBeGreaterThanOrEqual(1);
    // And the reader is still present (its header text renders).
    expect(root.collectText()).toContain('Your verdict for this chunk');
    expect(root.collectText()).toContain('PR Pilot');
  });

  it('mounts a hidden "Files changed" CTA with a navigate button', () => {
    const doc = new FakeDocument();
    const host = doc.createElement('div');
    const root = host.attachShadow({ mode: 'open' }) as unknown as FakeShadowRoot;

    renderManifest(root as unknown as ShadowRoot, manifest());
    // The CTA banner is present but hidden until the page-driver reports the
    // reviewer is off a diff view (the sync only runs with a real window/driver).
    const cta = findByAttr(root as unknown as FakeElement, 'part', 'files-cta');
    expect(cta).toHaveLength(1);
    expect(cta[0]!.getAttribute('hidden')).not.toBeNull();
    // It carries a button that navigates to the PR's Files changed view.
    const btn = findByAttr(root as unknown as FakeElement, 'data-action', 'goto-files');
    expect(btn).toHaveLength(1);
    expect(btn[0]!.collectText()).toContain('Files changed');
  });

  it('mounts the whole-PR author-note banner when manifest.note is present (U8)', () => {
    const doc = new FakeDocument();
    const host = doc.createElement('div');
    const root = host.attachShadow({ mode: 'open' }) as unknown as FakeShadowRoot;

    renderManifest(root as unknown as ShadowRoot, { ...manifest(), note: 'Ignore the test churn.' });
    const banner = findByAttr(root as unknown as FakeElement, 'part', 'pr-note');
    expect(banner).toHaveLength(1);
    expect(root.collectText()).toContain('Ignore the test churn.');
  });

  it('mounts no PR-note banner when manifest.note is absent', () => {
    const doc = new FakeDocument();
    const host = doc.createElement('div');
    const root = host.attachShadow({ mode: 'open' }) as unknown as FakeShadowRoot;

    renderManifest(root as unknown as ShadowRoot, manifest());
    expect(findByAttr(root as unknown as FakeElement, 'part', 'pr-note')).toHaveLength(0);
  });
});

describe('renderManifest — R6 two-writer reconcile wiring (feat/author-mode-annotations)', () => {
  /**
   * These exercise the ACTUAL closures `renderManifest` builds and hands to
   * `mountAuthorMode` (captured via the `../../src/content/ui/index.js` mock
   * above) — not a reimplementation — so the SW→content `intentFile` plumbing
   * is proven end-to-end: `resolveExistingIntent()` returns exactly the
   * `existingIntent` `renderManifest` was called with (which `mountOverlay`
   * threads from `response.intentFile`).
   */
  const CAPTURED_AGAINST = { owner: 'octocat', repo: 'hello-world', baseSha: 'base', headSha: 'a'.repeat(40) };

  function skillIntent(): IntentFile {
    return {
      schemaVersion: 1,
      capturedAgainst: CAPTURED_AGAINST,
      entries: [
        { anchor: { path: 'src/index.ts' }, decision: { chosen: 'skill-authored approach' } },
        { anchor: { path: 'src/other.ts' }, decision: { chosen: 'unrelated decision' } },
      ],
    };
  }

  it('resolveExistingIntent returns exactly the existingIntent renderManifest received', () => {
    authorModeCapture.calls.length = 0;
    const { root } = (() => {
      const doc = new FakeDocument();
      const host = doc.createElement('div');
      return { root: host.attachShadow({ mode: 'open' }) as unknown as FakeShadowRoot };
    })();
    const existing = skillIntent();

    renderManifest(root as unknown as ShadowRoot, manifest(), undefined, undefined, existing);

    expect(authorModeCapture.calls).toHaveLength(1);
    const options = authorModeCapture.calls[0]!;
    expect(options?.resolveExistingIntent?.()).toBe(existing);
  });

  it('Covers AE3 (through the wired path). a local edit on a skill-authored anchor exports a file that keeps the decision AND gains importance/note', () => {
    authorModeCapture.calls.length = 0;
    const { root } = (() => {
      const doc = new FakeDocument();
      const host = doc.createElement('div');
      return { root: host.attachShadow({ mode: 'open' }) as unknown as FakeShadowRoot };
    })();
    const m = manifest(); // single chunk: id 'c1', path 'src/index.ts'
    renderManifest(root as unknown as ShadowRoot, m, undefined, undefined, skillIntent());

    const options = authorModeCapture.calls[0]!;
    const existingIntent = options?.resolveExistingIntent?.();
    expect(existingIntent).toBeDefined();

    // Simulate the author's local author-mode edit on the SAME anchor the
    // skill already wrote a decision for, then export through the REAL
    // production functions using the wired `existingIntent`.
    const local = buildIntentFileFromEdits(
      m,
      { chunks: { c1: { important: true, note: 'This is the actual point of the PR.' } } },
      CAPTURED_AGAINST,
    );
    const exported = reconcileIntentFiles(existingIntent, local);

    const entry = exported.entries.find((e) => e.anchor.path === 'src/index.ts')!;
    expect(entry.decision?.chosen).toBe('skill-authored approach'); // kept
    expect(entry.important).toBe(true); // gained
    expect(entry.note).toBe('This is the actual point of the PR.'); // gained
  });

  it('Covers AE4 (through the wired path). export entry for a different path than the existing entry — both survive', () => {
    authorModeCapture.calls.length = 0;
    const { root } = (() => {
      const doc = new FakeDocument();
      const host = doc.createElement('div');
      return { root: host.attachShadow({ mode: 'open' }) as unknown as FakeShadowRoot };
    })();
    const m = manifest();
    renderManifest(root as unknown as ShadowRoot, m, undefined, undefined, skillIntent());

    const options = authorModeCapture.calls[0]!;
    const existingIntent = options?.resolveExistingIntent?.();

    const local = buildIntentFileFromEdits(m, { chunks: { c1: { important: true } } }, CAPTURED_AGAINST);
    const exported = reconcileIntentFiles(existingIntent, local);

    const paths = exported.entries.map((e) => e.anchor.path).sort();
    expect(paths).toEqual(['src/index.ts', 'src/other.ts']); // the untouched anchor survives
  });

  it('resolveExistingIntent returns undefined when renderManifest is called without an existingIntent (no committed file)', () => {
    authorModeCapture.calls.length = 0;
    const doc = new FakeDocument();
    const host = doc.createElement('div');
    const root = host.attachShadow({ mode: 'open' }) as unknown as FakeShadowRoot;

    renderManifest(root as unknown as ShadowRoot, manifest());
    const options = authorModeCapture.calls[0]!;
    expect(options?.resolveExistingIntent?.()).toBeUndefined();
  });
});

describe('attachVerdictSync (U6 attach — no restructure)', () => {
  it('wraps reader navigation so the verdict panel re-renders after each move', () => {
    let renders = 0;
    // A minimal reader-like object with a navigation method + currentChunkId.
    const reader = {
      currentChunkId: 'a' as string | undefined,
      next(): string {
        this.currentChunkId = 'b';
        return 'moved';
      },
    };
    attachVerdictSync(reader, () => {
      renders += 1;
    });
    const ret = reader.next(); // wrapped: runs original, then the onRender hook
    expect(ret).toBe('moved'); // original return value preserved
    expect(reader.currentChunkId).toBe('b'); // original side-effect preserved
    expect(renders).toBe(1); // the verdict panel was nudged to re-render
  });
});

describe('mountOverlay (content↔SW round-trip)', () => {
  it('mounts on a PR page and renders the SW-returned manifest', async () => {
    const doc = new FakeDocument();
    const messenger = okMessenger();

    const mounted = await mountOverlay(
      { location: { pathname: PR_PATH } as Location, document: doc as unknown as Document },
      messenger,
    );

    expect(mounted).toBe(true);
    expect(messenger.calls).toBe(1);
    const host = doc.getElementById(OVERLAY_HOST_ID);
    // The SW-returned manifest is handed to the U6 Reader UI, which renders the
    // chunk's title (textContent) into the shadow overlay.
    expect(host?.shadowRoot?.collectText()).toContain('Entry point');
  });

  it('threads response.intentFile through to the author-mode resolveExistingIntent (R6, feat/author-mode-annotations)', async () => {
    authorModeCapture.calls.length = 0;
    const doc = new FakeDocument();
    const intentFile: IntentFile = {
      schemaVersion: 1,
      capturedAgainst: { owner: 'octocat', repo: 'hello-world', baseSha: 'base', headSha: 'a'.repeat(40) },
      entries: [{ anchor: { path: 'src/index.ts' }, decision: { chosen: 'skill-authored approach' } }],
    };
    const messenger: ContentMessenger = {
      async sendMessage(): Promise<GetManifestResponse> {
        return { ok: true, manifest: manifest(), intentFile };
      },
      async getReviewState(): Promise<GetReviewStateResponse> {
        return { ok: true, state: { verdicts: [] } };
      },
    };

    const mounted = await mountOverlay(
      { location: { pathname: PR_PATH } as Location, document: doc as unknown as Document },
      messenger,
    );

    expect(mounted).toBe(true);
    expect(authorModeCapture.calls).toHaveLength(1);
    expect(authorModeCapture.calls[0]?.resolveExistingIntent?.()).toEqual(intentFile);
  });

  it('is a no-op off a PR page', async () => {
    const doc = new FakeDocument();
    const messenger = okMessenger();
    const mounted = await mountOverlay(
      { location: { pathname: '/octocat/hello-world' } as Location, document: doc as unknown as Document },
      messenger,
    );
    expect(mounted).toBe(false);
    expect(messenger.calls).toBe(0);
  });

  // U8 reopen reconciliation: on reopening a partly-reviewed PR, prior verdicts
  // carry forward onto unchanged chunks and a recap summarizes the delta.
  it('carries a matching prior verdict forward and renders no recap noise for a first visit', async () => {
    const doc = new FakeDocument();
    // No stored state (okMessenger returns empty) → fresh review, no recap panel.
    const mounted = await mountOverlay(
      { location: { pathname: PR_PATH } as Location, document: doc as unknown as Document },
      okMessenger(),
    );
    expect(mounted).toBe(true);
    const root = doc.getElementById(OVERLAY_HOST_ID)?.shadowRoot;
    expect(findByAttr(root as unknown as FakeElement, 'part', 'recap')).toHaveLength(0);
  });

  it('reconciles stored state on reopen: carries an unchanged chunk, recaps a changed one', async () => {
    const doc = new FakeDocument();
    // The manifest fixture has chunk c1 (path src/index.ts) at contentHash 'h1'.
    // Stored: an approve on c1 with the SAME hash (carries), plus a comment on a
    // now-changed chunk whose stored hash no longer exists (→ stale/recap).
    const messenger: ContentMessenger = {
      async sendMessage(): Promise<GetManifestResponse> {
        return { ok: true, manifest: manifest() };
      },
      async getReviewState(): Promise<GetReviewStateResponse> {
        return {
          ok: true,
          state: {
            verdicts: [
              { chunkId: 'c1', chunkContentHash: 'h1', kind: 'approve' },
              { chunkId: 'src/old.ts#2', chunkContentHash: 'stale-hash', kind: 'comment' },
            ],
          },
        };
      },
    };
    await mountOverlay(
      { location: { pathname: PR_PATH } as Location, document: doc as unknown as Document },
      messenger,
    );
    const rootEl = doc.getElementById(OVERLAY_HOST_ID)?.shadowRoot as unknown as FakeElement;
    // The recap panel is present and reports 1 carried + 1 stale (src/old.ts).
    expect(findByAttr(rootEl, 'part', 'recap')).toHaveLength(1);
    expect(findByAttr(rootEl, 'part', 'recap-carried')[0]!.getAttribute('data-carried-count')).toBe('1');
    const staleItems = findByAttr(rootEl, 'part', 'recap-stale-item');
    expect(staleItems).toHaveLength(1);
    expect(staleItems[0]!.collectText()).toContain('src/old.ts');
    // The carried approve seeded the manifest, so the verdict panel shows 1 recorded.
    expect(findByAttr(rootEl, 'part', 'verdict-count')[0]!.getAttribute('data-verdict-count')).toBe('1');
  });

  it('degrades to a fresh review when the review-state fetch fails (no throw)', async () => {
    const doc = new FakeDocument();
    const messenger: ContentMessenger = {
      async sendMessage(): Promise<GetManifestResponse> {
        return { ok: true, manifest: manifest() };
      },
      async getReviewState(): Promise<GetReviewStateResponse> {
        throw new Error('SW relay died');
      },
    };
    const mounted = await mountOverlay(
      { location: { pathname: PR_PATH } as Location, document: doc as unknown as Document },
      messenger,
    );
    expect(mounted).toBe(true);
    const rootEl = doc.getElementById(OVERLAY_HOST_ID)?.shadowRoot as unknown as FakeElement;
    // Reader still mounts; no recap; no verdicts seeded.
    expect(rootEl.collectText()).toContain('Entry point');
    expect(findByAttr(rootEl, 'part', 'recap')).toHaveLength(0);
    expect(findByAttr(rootEl, 'part', 'verdict-count')[0]!.getAttribute('data-verdict-count')).toBe('0');
  });

  it('surfaces an SW error into the overlay without throwing', async () => {
    const doc = new FakeDocument();
    const messenger: ContentMessenger = {
      async sendMessage(): Promise<GetManifestResponse> {
        return { ok: false, error: 'no token configured' };
      },
      async getReviewState(): Promise<GetReviewStateResponse> {
        return { ok: true, state: { verdicts: [] } };
      },
    };
    const mounted = await mountOverlay(
      { location: { pathname: PR_PATH } as Location, document: doc as unknown as Document },
      messenger,
    );
    expect(mounted).toBe(true);
    expect(doc.getElementById(OVERLAY_HOST_ID)?.shadowRoot?.collectText()).toContain(
      'no token configured',
    );
  });

  it('renders the install-gated state with a safe install link (U3.1)', async () => {
    const doc = new FakeDocument();
    const messenger: ContentMessenger = {
      async sendMessage(): Promise<GetManifestResponse> {
        return {
          ok: false,
          error: "The PR Pilot GitHub App isn't installed on this repository. Ask an org admin to install it.",
          appNotInstalled: true,
          installUrl: 'https://github.com/apps/pr-pilot/installations/new',
        };
      },
      async getReviewState(): Promise<GetReviewStateResponse> {
        return { ok: true, state: { verdicts: [] } };
      },
    };
    const mounted = await mountOverlay(
      { location: { pathname: PR_PATH } as Location, document: doc as unknown as Document },
      messenger,
    );
    expect(mounted).toBe(true);
    const root = doc.getElementById(OVERLAY_HOST_ID)?.shadowRoot;
    expect(root?.collectText()).toContain("isn't installed");
    // A safe anchor (built via setAttribute, not innerHTML) points at the install URL.
    const links = findByAttr(root as unknown as FakeElement, 'part', 'install-link');
    expect(links.length).toBe(1);
    expect(links[0]!.getAttribute('href')).toBe(
      'https://github.com/apps/pr-pilot/installations/new',
    );
  });

  it('renders the install-gated state without a link when no install URL is provided', async () => {
    const doc = new FakeDocument();
    const messenger: ContentMessenger = {
      async sendMessage(): Promise<GetManifestResponse> {
        return { ok: false, error: "The app isn't installed on this repository.", appNotInstalled: true };
      },
      async getReviewState(): Promise<GetReviewStateResponse> {
        return { ok: true, state: { verdicts: [] } };
      },
    };
    await mountOverlay(
      { location: { pathname: PR_PATH } as Location, document: doc as unknown as Document },
      messenger,
    );
    const root = doc.getElementById(OVERLAY_HOST_ID)?.shadowRoot;
    expect(root?.collectText()).toContain("isn't installed");
    expect(findByAttr(root as unknown as FakeElement, 'part', 'install-link').length).toBe(0);
  });
});

describe('mountOverlay (auto-open preference gating)', () => {
  afterEach(() => uninstallChrome());

  /** Install a chrome.storage.local with the auto-open pref set to `enabled`. */
  async function withAutoOpen(enabled: boolean): Promise<void> {
    const area = new FakeStorageArea();
    await area.set({ [AUTO_OPEN_ENABLED_STORAGE_KEY]: enabled });
    installChromeStorage(area);
  }

  it('does not auto-mount when auto-open is off (no host, no SW call)', async () => {
    await withAutoOpen(false);
    const doc = new FakeDocument();
    const messenger = okMessenger();
    const mounted = await mountOverlay(
      { location: { pathname: PR_PATH } as Location, document: doc as unknown as Document },
      messenger,
    );
    expect(mounted).toBe(false);
    expect(messenger.calls).toBe(0);
    expect(doc.getElementById(OVERLAY_HOST_ID)).toBeFalsy();
  });

  it('force-mounts despite auto-open being off (popup "Open on this PR")', async () => {
    await withAutoOpen(false);
    const doc = new FakeDocument();
    const messenger = okMessenger();
    const mounted = await mountOverlay(
      { location: { pathname: '/octocat/hello-world/pull/77' } as Location, document: doc as unknown as Document },
      messenger,
      undefined,
      { force: true },
    );
    expect(mounted).toBe(true);
    expect(messenger.calls).toBe(1);
    expect(doc.getElementById(OVERLAY_HOST_ID)).toBeTruthy();
  });

  it('remembers a force-opened PR so a later auto-trigger mounts even with auto-open off', async () => {
    await withAutoOpen(false);
    const loc = { pathname: '/octocat/hello-world/pull/88' } as Location;
    // Explicit force open (e.g. from the popup).
    await mountOverlay(
      { location: loc, document: new FakeDocument() as unknown as Document },
      okMessenger(),
      undefined,
      { force: true },
    );
    // A subsequent plain auto-trigger for the SAME PR (fresh document, e.g. after
    // a Turbo nav to Files changed) mounts because the PR was force-opened.
    const doc2 = new FakeDocument();
    const m2 = okMessenger();
    const mounted = await mountOverlay(
      { location: loc, document: doc2 as unknown as Document },
      m2,
    );
    expect(mounted).toBe(true);
    expect(m2.calls).toBe(1);
  });
});

describe('installMountLifecycle (Turbo/SPA re-mount, de-duped)', () => {
  it('mounts once initially and re-mounts on turbo:load WITHOUT double-injecting', async () => {
    const win = new FakeWindow(PR_PATH);
    const doc = new FakeDocument();
    const messenger = okMessenger();

    const dispose = installMountLifecycle(
      { window: win as unknown as Window, document: doc as unknown as Document },
      messenger,
    );

    // Let the initial async mount settle.
    await vi.waitFor(() => expect(messenger.calls).toBeGreaterThanOrEqual(1));
    expect(doc.body.children.filter((c) => c.id === OVERLAY_HOST_ID)).toHaveLength(1);

    // Simulate a Turbo navigation to the SAME PR: the overlay must NOT be
    // re-created (de-dupe), so still exactly one host.
    win.dispatch('turbo:load');
    await vi.waitFor(() => expect(doc.body.children.filter((c) => c.id === OVERLAY_HOST_ID)).toHaveLength(1));

    // A popstate to the same PR is likewise de-duped.
    win.dispatch('popstate');
    await Promise.resolve();
    expect(doc.body.children.filter((c) => c.id === OVERLAY_HOST_ID)).toHaveLength(1);

    // The MutationObserver fallback fires but also de-dupes.
    win.lastObserver?.trigger();
    await Promise.resolve();
    await Promise.resolve();
    expect(doc.body.children.filter((c) => c.id === OVERLAY_HOST_ID)).toHaveLength(1);

    // Disposer removes all listeners + disconnects the observer.
    dispose();
    expect(win.listenerCount('turbo:load')).toBe(0);
    expect(win.listenerCount('popstate')).toBe(0);
    expect(win.lastObserver?.observing).toBe(false);
  });

  it('re-mounts (new host reuse) when Turbo navigates to a DIFFERENT PR', async () => {
    const win = new FakeWindow(PR_PATH);
    const doc = new FakeDocument();
    const messenger = okMessenger();

    installMountLifecycle(
      { window: win as unknown as Window, document: doc as unknown as Document },
      messenger,
    );
    await vi.waitFor(() => expect(messenger.calls).toBe(1));

    // Navigate to a different PR, then fire turbo:load.
    win.location.pathname = '/octocat/hello-world/pull/99';
    win.dispatch('turbo:load');
    await vi.waitFor(() => expect(messenger.calls).toBe(2));

    // Still one host element (re-keyed + reused), now showing the new PR.
    expect(doc.body.children.filter((c) => c.id === OVERLAY_HOST_ID)).toHaveLength(1);
  });
});
