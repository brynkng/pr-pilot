/**
 * U2 — Content script: Turbo/SPA-aware overlay mount + SW plumbing.
 *
 * The content script is a THIN overlay (KTD1): it renders the manifest the
 * service worker produces and captures verdicts. It never fetches GitHub (CORS)
 * and never touches the token (KTD2) — it asks the SW for everything.
 *
 * Responsibilities (U2):
 *  - detect PR coordinates (owner/repo/number, and an advisory headSha) from the
 *    URL/DOM;
 *  - mount a shadow-DOM overlay ONCE per PR view, re-mounting across GitHub's
 *    Turbo/SPA navigation (`turbo:load` / `popstate` + a narrowly-scoped
 *    `MutationObserver`) while de-duping so it never double-injects;
 *  - message the SW to get the {@link NarrativeManifest};
 *  - hand the manifest to the {@link renderManifest} SEAM (U6 implements the real
 *    Reader UI; U2 ships a minimal placeholder that shows the chunk count).
 *
 * `browser.*` (webextension-polyfill) is used for messaging so the same code runs
 * on Firefox (KTD7).
 */

import browser from 'webextension-polyfill';
import {
  GET_MANIFEST,
  GET_REVIEW_STATE,
  isOpenOverlayRequest,
  type GetManifestRequest,
  type GetManifestResponse,
  type GetReviewStateRequest,
  type GetReviewStateResponse,
  type PrCoordinates,
} from '../background/messages.js';
import type { NarrativeManifest, PullRequestRef } from '../manifest-model/schema.js';
import type { IntentFile } from '../manifest-model/intent.js';
import { reconcileReviewState, type ReconcileResult } from '../storage/state.js';
import { createPageDriver } from './page-driver.js';
import {
  loadAutoOpenEnabled,
  loadSpotlightEnabled,
  SPOTLIGHT_ENABLED_STORAGE_KEY,
  type ClientIdStorage,
} from '../config.js';
import { makeButton, makeEl } from './ui/view.js';
import {
  mountReader,
  mountVerdicts,
  mountBudget,
  mountAuthorMode,
  makeVerdictMessenger,
  renderRecap,
  renderPrNote,
  ensureOverlayChrome,
  measureOverlayInsets,
  type ReaderHandle,
  type VerdictMessenger,
  type AuthorModeStorage as AuthorModeStorageArea,
} from './ui/index.js';

/** The id of the shadow-DOM host element the overlay mounts into. */
export const OVERLAY_HOST_ID = 'pr-pilot-root';

/** Data attribute recording which PR view the current overlay was mounted for. */
export const MOUNTED_PR_ATTR = 'data-prnr-pr';

// ---------------------------------------------------------------------------
// PR coordinate detection
// ---------------------------------------------------------------------------

/**
 * Parse `owner/repo/number` from a GitHub PR pathname, e.g.
 * `/octocat/hello-world/pull/42` (with or without a trailing `/files`, `/commits`
 * segment). Returns `undefined` when the path is not a PR page.
 */
export function parsePrPath(pathname: string): { owner: string; repo: string; number: number } | undefined {
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/.exec(pathname);
  if (!match) return undefined;
  const [, owner, repo, num] = match;
  if (!owner || !repo || !num) return undefined;
  return { owner, repo, number: Number(num) };
}

/**
 * Read the PR's HEAD sha from the page if GitHub exposes it (advisory only — the
 * SW re-derives the authoritative sha from the API). GitHub renders the head sha
 * in a few places; we read the most stable one and tolerate its absence.
 */
export function readHeadShaFromDom(doc: Document): string | undefined {
  const el = doc.querySelector<HTMLElement>('[data-hydro-view] .commit-ref, .head-ref [title]');
  const title = el?.getAttribute('title');
  if (title && /^[0-9a-f]{7,40}$/i.test(title)) return title;
  const clipboard = doc.querySelector<HTMLElement>('clipboard-copy[value]');
  const value = clipboard?.getAttribute('value');
  return value && /^[0-9a-f]{40}$/i.test(value) ? value : undefined;
}

/**
 * Read the PR's base sha from the page if GitHub exposes it (advisory only,
 * mirroring {@link readHeadShaFromDom}). Used ONLY by the author-mode export
 * (U11) to fill `IntentCapturedAgainst.baseSha` — never for anchoring or
 * anything security-relevant; the exported file is reviewed by the author
 * before they commit it.
 */
export function readBaseShaFromDom(doc: Document): string | undefined {
  const el = doc.querySelector<HTMLElement>('.base-ref [title]');
  const title = el?.getAttribute('title');
  return title && /^[0-9a-f]{7,40}$/i.test(title) ? title : undefined;
}

/**
 * Read the PR's head branch name from the page if GitHub exposes it (advisory
 * only). GitHub renders `owner:branch` in the head-ref element's text/title;
 * we take the branch segment after the last `:`. Used only for author-mode
 * export (U11) — informational (`capturedAgainst.headBranch`), never for
 * anchoring.
 */
export function readHeadBranchFromDom(doc: Document): string | undefined {
  const el = doc.querySelector<HTMLElement>('.head-ref');
  const raw = el?.getAttribute('title') ?? el?.textContent ?? undefined;
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const branch = trimmed.includes(':') ? trimmed.slice(trimmed.lastIndexOf(':') + 1) : trimmed;
  return branch.length > 0 ? branch : undefined;
}

/** Derive full PR coordinates from the current location + DOM, if on a PR page. */
export function detectCoordinates(loc: Location, doc: Document): PrCoordinates | undefined {
  const base = parsePrPath(loc.pathname);
  if (!base) return undefined;
  const headSha = readHeadShaFromDom(doc);
  return headSha ? { ...base, headSha } : base;
}

/** Stable string key identifying a PR view, used to de-dupe re-mounts. */
export function prKey(coords: { owner: string; repo: string; number: number }): string {
  return `${coords.owner}/${coords.repo}/${coords.number}`;
}

// ---------------------------------------------------------------------------
// The U6 render seam
// ---------------------------------------------------------------------------

/** The navigation methods a {@link ReaderController} exposes that re-render it. */
const READER_NAV_METHODS = [
  'next',
  'prev',
  'skipToNextImportant',
  'selectChunk',
  'toggleOrder',
  'toggleCurrentReviewed',
] as const;

/**
 * ATTACH (no U6 restructure): augment a reader controller so that after each of
 * its navigation re-renders it also nudges the verdict panel to re-render for the
 * new current chunk. We wrap the controller's public navigation methods on the
 * instance — U6's source is untouched; the reader simply gains an "after render"
 * side-effect the U7 panel subscribes to.
 */
export function attachVerdictSync(reader: ReaderHandle, onRender: () => void): void {
  const instance = reader as unknown as Record<string, unknown>;
  for (const name of READER_NAV_METHODS) {
    const original = instance[name];
    if (typeof original !== 'function') continue;
    const bound = (original as (...args: unknown[]) => unknown).bind(reader);
    instance[name] = (...args: unknown[]): unknown => {
      const result = bound(...args);
      onRender();
      return result;
    };
  }
}

/**
 * SEAM for U6 + U7. Given the overlay's shadow-DOM container and a built
 * manifest, render the navigable Reader UI (linear walk + skip-to-important,
 * per-chunk why-panel, provenance badges, collapsed noise, causal/commit toggle —
 * keyboard-first, plan §U6) AND the U7 verdict-capture panel (approve /
 * request-changes / comment + note, batched submit).
 *
 * Layout: the reader and the verdict panel each own a CHILD container of the
 * shadow root, so the reader's `replaceChildren()` re-renders never wipe the
 * verdict panel (and vice-versa). The verdict panel attaches to the reader via
 * its `currentChunkId` and follows navigation through {@link attachVerdictSync} —
 * U6 is not restructured.
 *
 * SECURITY (enforced from U2): all PR-derived strings render via `textContent` /
 * safe DOM APIs — never `innerHTML` with unescaped PR content (KTD, U6/U7). The
 * `./ui/` modules uphold this; `renderManifest` merely mounts them.
 *
 * `existingIntent` (feat/author-mode-annotations, R6 two-writer reconcile): the
 * committed `docs/intent/<branch>.json` the SW fetched for this PR, when one
 * exists (carried on {@link GetManifestResponse.intentFile}). Threaded straight
 * into the author-mode controller's `resolveExistingIntent` so export unions
 * local edits against it by anchor identity instead of exporting local-edits-only.
 */
export function renderManifest(
  container: ShadowRoot | HTMLElement,
  manifest: NarrativeManifest,
  messenger: VerdictMessenger = defaultVerdictMessenger(),
  recap?: ReconcileResult,
  existingIntent?: IntentFile,
): void {
  const doc = container.ownerDocument ?? document;
  // Mount inside the visible, draggable/dockable panel (not the bare host).
  const body = ensureOverlayChrome(container, doc);

  // Whole-PR author note banner (feat/author-mode-annotations U8, R11/R12):
  // rendered first (above the re-entry recap), distinct `part` from `recap`.
  // `renderPrNote` returns undefined when there is no note, so nothing mounts.
  const prNotePanel = renderPrNote(doc, manifest.note);
  if (prNotePanel) body.appendChild(prNotePanel);

  // Re-entry recap (U8/R13): a short "since your last look" summary above the
  // reader, shown only when prior verdicts existed. `renderRecap` returns
  // undefined on a first visit, so nothing is mounted then.
  if (recap) {
    const recapPanel = renderRecap(doc, recap);
    if (recapPanel) body.appendChild(recapPanel);
  }

  // Sibling sub-containers so each panel's re-renders don't clobber the others.
  const authorModeHost = doc.createElement('div');
  authorModeHost.setAttribute('part', 'author-mode-host');
  const budgetHost = doc.createElement('div');
  budgetHost.setAttribute('part', 'budget-host');
  const readerHost = doc.createElement('div');
  readerHost.setAttribute('part', 'reader-host');
  const verdictHost = doc.createElement('div');
  verdictHost.setAttribute('part', 'verdict-host');
  body.appendChild(authorModeHost);
  body.appendChild(budgetHost);
  body.appendChild(readerHost);
  body.appendChild(verdictHost);

  // `mountReader` paints the Reader and returns the controller (a ReaderHandle:
  // exposes currentChunkId + the per-chunk hook the verdict panel reads).
  const reader = mountReader(readerHost, manifest);
  const verdicts = mountVerdicts(verdictHost, manifest, reader, messenger);

  // Page driver (U11): as the reader navigates, scroll GitHub's diff to the
  // current chunk's file and highlight it. A one-line hint appears when the diff
  // view isn't open (nothing to point at). `chunkById` resolves the walk's
  // current id to its chunk (for the file path the driver hashes).
  const chunkById = new Map(manifest.chunks.map((c) => [c.id, c]));
  const pageWin = (doc as { defaultView?: Window }).defaultView ?? (globalThis as { window?: Window }).window;
  const driver = pageWin
    ? createPageDriver(pageWin, {
        // Reveal scrolls to a spot the overlay isn't covering, based on where the
        // user has docked/sized it right now.
        getInsets: () => measureOverlayInsets(container, pageWin as Window & typeof globalThis),
      })
    : undefined;
  const cta = makeFilesChangedCta(doc, body, manifest.pr, pageWin);
  const syncPage = (): void => {
    if (!driver) return;
    const chunk = reader.currentChunkId ? chunkById.get(reader.currentChunkId) : undefined;
    void driver
      .reveal(chunk)
      .then((status) => cta.setVisible(status === 'no-diff-view'))
      .catch(() => {
        /* a highlight failure must never break navigation */
      });
  };

  // Spotlight is a user preference (popup toggle). Load it, then keep it live via
  // storage change events so toggling the popup updates the page immediately.
  if (driver) {
    void loadSpotlightEnabled(browser.storage.local as unknown as ClientIdStorage)
      .then((enabled) => {
        driver.setSpotlightEnabled(enabled);
        syncPage();
      })
      .catch(() => {
        /* default (on) already applied */
      });
    browser.storage.onChanged.addListener((changes: Record<string, { newValue?: unknown }>) => {
      const change = changes[SPOTLIGHT_ENABLED_STORAGE_KEY];
      if (!change) return;
      driver.setSpotlightEnabled(change.newValue !== false);
      syncPage();
    });
  }

  // Keep the verdict panel + page in sync as the reader navigates (kbd + mouse).
  attachVerdictSync(reader, () => {
    verdicts.onReaderRender();
    syncPage();
  });

  // Attention budget & safe stop (U9): the control drives the Reader, which does
  // the actual collapse of below-the-line chunks. Re-sync the verdict panel too,
  // since a budget change can move the current chunk.
  mountBudget(budgetHost, manifest, {
    onChange: (budget) => {
      reader.setBudget(budget);
      verdicts.onReaderRender();
      syncPage();
    },
  });

  // Author mode (feat/author-mode-annotations U10/U11): an explicit, local-
  // until-export toggle. Edits preview live onto the SAME manifest the reader
  // paints, so re-syncing the reader/verdicts/page after each edit is exactly
  // the same pattern the budget control above uses.
  mountAuthorMode(
    authorModeHost,
    manifest,
    { get currentChunkId() { return reader.currentChunkId; }, render: () => reader.render() },
    browser.storage.local as unknown as AuthorModeStorageArea,
    {
      onChange: () => {
        verdicts.onReaderRender();
        syncPage();
      },
      // R6 two-writer reconcile: union local edits against the SAME committed
      // intent file the SW fetched for this PR (when one exists), by anchor
      // identity — never local-edits-only when a skill-authored file exists.
      resolveExistingIntent: () => existingIntent,
      resolveCapturedAgainst: () => {
        const headBranch = readHeadBranchFromDom(doc);
        return {
          owner: manifest.pr.owner,
          repo: manifest.pr.repo,
          // Best-effort DOM reads (advisory only — the author reviews the
          // exported JSON before committing it). Falls back to the head sha
          // when the base sha isn't found on the page, so export still
          // produces a schema-valid file rather than blocking on a DOM miss.
          baseSha: readBaseShaFromDom(doc) ?? manifest.pr.headSha,
          headSha: manifest.pr.headSha,
          ...(headBranch !== undefined ? { headBranch } : {}),
        };
      },
      onExport: (_file, text) => exportIntentFileText(doc, pageWin, text),
    },
  );

  // Point the page at the initially-selected chunk on mount.
  syncPage();
}

/**
 * U11 export I/O: copy the intent-file JSON to the clipboard AND offer it as a
 * download the author saves to `docs/intent/<branch>.json` and commits — no
 * GitHub/token access, the content script only ever produces text (KTD1/KTD2).
 * Both browser APIs are feature-detected so this degrades gracefully (and the
 * dependency-free test DOM stub, which has neither, simply no-ops both paths).
 */
function exportIntentFileText(doc: Document, win: Window | undefined, text: string): void {
  const nav = (win as { navigator?: { clipboard?: { writeText?: (s: string) => Promise<void> } } } | undefined)
    ?.navigator;
  if (nav?.clipboard?.writeText) {
    void nav.clipboard.writeText(text).catch(() => {
      /* clipboard permission denied — the download path below still offers the file */
    });
  }

  const BlobCtor = (win as unknown as { Blob?: typeof Blob } | undefined)?.Blob;
  const urlApi = (win as unknown as { URL?: typeof URL } | undefined)?.URL;
  if (!BlobCtor || !urlApi?.createObjectURL) return; // stub/test environment — nothing more to do
  const blob = new BlobCtor([text], { type: 'application/json' });
  const url = urlApi.createObjectURL(blob);
  const anchor = doc.createElement('a');
  anchor.setAttribute('href', url);
  anchor.setAttribute('download', 'intent.json');
  const withClick = anchor as unknown as { click?: () => void };
  if (typeof withClick.click === 'function') withClick.click();
  urlApi.revokeObjectURL?.(url);
}

/**
 * The "Files changed" call-to-action shown inside the panel when the reviewer
 * isn't on a diff view (e.g. the PR overview / Conversation tab), so PR Pilot
 * can't point at the code. It states what's needed and offers a button that
 * navigates to the PR's `/files` view — we NEVER redirect automatically; the
 * reviewer stays where they are until they click. Lives at the top of the panel
 * body as a banner and is toggled by the page-driver sync.
 *
 * The `/files` URL is built from the PR ref (owner/repo/number) against the
 * current page origin, not from PR content, so nothing attacker-controlled
 * reaches the navigation. Rendered via the safe `makeEl`/`makeButton` helpers.
 */
function makeFilesChangedCta(
  doc: Document,
  body: HTMLElement,
  pr: PullRequestRef,
  win: Window | undefined,
): { setVisible(visible: boolean): void } {
  const banner = makeEl(doc, 'div', {
    className: 'prnr-page-cta',
    attrs: { part: 'files-cta', hidden: '' },
  });
  banner.appendChild(
    makeEl(doc, 'p', {
      className: 'prnr-page-cta-text',
      text: 'PR Pilot follows the code on the “Files changed” view. Open it to walk each chunk on the page.',
    }),
  );

  const origin = win?.location?.origin ?? 'https://github.com';
  const filesUrl = `${origin}/${pr.owner}/${pr.repo}/pull/${pr.number}/files`;
  banner.appendChild(
    makeButton(doc, {
      text: 'Go to Files changed →',
      action: 'goto-files',
      className: 'prnr-btn prnr-btn-goto-files',
      onClick: () => {
        // Remember this PR so the overlay re-mounts on the Files view even when
        // auto-open is off (GitHub navigates Conversation → Files via Turbo).
        forcedPrs.add(prKey(pr));
        // A real navigation (not a redirect on load): only fires on click.
        win?.location?.assign?.(filesUrl);
      },
    }),
  );

  // Insert as the first child of the body so it reads as a banner.
  if (body.firstChild) body.insertBefore(banner, body.firstChild);
  else body.appendChild(banner);
  return {
    setVisible(visible: boolean): void {
      if (visible) banner.removeAttribute('hidden');
      else banner.setAttribute('hidden', '');
    },
  };
}

/** Render a lightweight status line (loading / error) into the container. */
export function renderStatus(container: ShadowRoot | HTMLElement, message: string): void {
  const doc = container.ownerDocument ?? document;
  const body = ensureOverlayChrome(container, doc);
  const p = doc.createElement('p');
  p.setAttribute('part', 'status');
  p.textContent = message; // textContent — safe even for error text
  body.appendChild(p);
}

/**
 * Render the install-gated state (U3.1): the GitHub App is not installed on this
 * repo. Shows the actionable message and, when an install URL is provided, a
 * SAFE anchor to it (href + textContent only — no innerHTML, matching view.ts).
 * The `installUrl` originates from the SW's baked/overridden app slug, not from
 * PR content, so it is not attacker-controlled; we still build the DOM safely.
 */
export function renderInstallGate(
  container: ShadowRoot | HTMLElement,
  message: string,
  installUrl?: string,
): void {
  const doc = container.ownerDocument ?? document;
  const body = ensureOverlayChrome(container, doc);

  const p = doc.createElement('p');
  p.setAttribute('part', 'status');
  p.textContent = message; // textContent — safe
  body.appendChild(p);

  if (installUrl) {
    const linkP = doc.createElement('p');
    const anchor = doc.createElement('a');
    anchor.setAttribute('href', installUrl); // setAttribute — not parsed as markup
    anchor.setAttribute('target', '_blank');
    anchor.setAttribute('rel', 'noopener noreferrer');
    anchor.setAttribute('part', 'install-link');
    anchor.textContent = 'Install the PR Pilot GitHub App';
    linkP.appendChild(anchor);
    body.appendChild(linkP);
  }
}

// ---------------------------------------------------------------------------
// Overlay mount (shadow DOM) + de-dupe
// ---------------------------------------------------------------------------

/** The messaging surface the content script needs (injectable for tests). */
export interface ContentMessenger {
  sendMessage(message: GetManifestRequest): Promise<GetManifestResponse>;
  /** Fetch persisted review state for the PR (U8 reopen reconciliation). */
  getReviewState(message: GetReviewStateRequest): Promise<GetReviewStateResponse>;
}

/** Default messenger backed by `browser.runtime.sendMessage`. */
function defaultMessenger(): ContentMessenger {
  return {
    sendMessage: (message) =>
      browser.runtime.sendMessage(message) as Promise<GetManifestResponse>,
    getReviewState: (message) =>
      browser.runtime.sendMessage(message) as Promise<GetReviewStateResponse>,
  };
}

/**
 * Default U7 verdict messenger — save-state + submit-review relayed to the SW via
 * `browser.runtime.sendMessage` (KTD1/KTD2: the content script never touches
 * GitHub or the token). Built from the same transport `defaultMessenger` uses.
 */
function defaultVerdictMessenger(): VerdictMessenger {
  return makeVerdictMessenger((message) => browser.runtime.sendMessage(message));
}

/**
 * Fetch any persisted review state for this PR and reconcile it against the
 * freshly-built manifest (U8/R12/R13). On success the manifest's `verdicts` are
 * seeded IN PLACE with the carried-forward set (so the verdict UI shows them as
 * already recorded) and the {@link ReconcileResult} is returned for the recap.
 *
 * Resilient by construction: any failure (SW relay error, no stored state) leaves
 * the manifest's verdicts untouched and returns `undefined` — the reviewer simply
 * gets a fresh review rather than a broken overlay. Nothing here can throw.
 */
async function reconcileOnReopen(
  manifest: NarrativeManifest,
  messenger: ContentMessenger,
): Promise<ReconcileResult | undefined> {
  try {
    const stateResponse = await messenger.getReviewState({
      type: GET_REVIEW_STATE,
      target: 'sw',
      pr: manifest.pr,
    });
    if (!stateResponse.ok) return undefined;
    const result = reconcileReviewState(manifest, stateResponse.state);
    // Seed the manifest with the carried verdicts so the verdict controller picks
    // them up (it reads `manifest.verdicts` on construction).
    manifest.verdicts = result.carried;
    return result;
  } catch {
    return undefined;
  }
}

/**
 * Ensure the shadow-DOM host exists for the given PR view and return its
 * `ShadowRoot`. De-dupes: if a host already exists AND it is mounted for the
 * same PR, returns `undefined` (nothing to do — no double-injection). If it
 * exists for a DIFFERENT PR (Turbo navigated to another PR), it is re-keyed and
 * re-used. The host is appended to `doc.body`.
 */
export function ensureOverlayHost(doc: Document, key: string): ShadowRoot | undefined {
  const existing = doc.getElementById(OVERLAY_HOST_ID);
  if (existing) {
    if (existing.getAttribute(MOUNTED_PR_ATTR) === key) return undefined; // already mounted for this PR
    existing.setAttribute(MOUNTED_PR_ATTR, key);
    // Reuse the existing shadow root (a host can only attach one).
    return (existing as HTMLElement & { shadowRoot: ShadowRoot | null }).shadowRoot ?? attachShadow(existing);
  }

  const host = doc.createElement('div');
  host.id = OVERLAY_HOST_ID;
  host.setAttribute(MOUNTED_PR_ATTR, key);
  const root = attachShadow(host);
  doc.body.appendChild(host);
  return root;
}

/** Attach (or reuse) a closed-over open shadow root on a host element. */
function attachShadow(host: Element): ShadowRoot {
  const withShadow = host as Element & { shadowRoot: ShadowRoot | null };
  return withShadow.shadowRoot ?? host.attachShadow({ mode: 'open' });
}

/**
 * PRs the reviewer has explicitly opened this session (via the popup's "Open on
 * this pull request", or by clicking through PR Pilot's own "Files changed"
 * button). Membership makes subsequent auto-triggers for that PR mount even when
 * the auto-open preference is off, so a manual open survives GitHub's in-page
 * Turbo navigations (Conversation ↔ Files changed) without re-clicking. Reset on
 * a full page reload — exactly the boundary where auto-open should govern again.
 */
const forcedPrs = new Set<string>();

/**
 * Mount the overlay for the current page if it is a PR view and not already
 * mounted for that PR. Fetches the manifest from the SW and hands it to
 * {@link renderManifest}. Returns `true` if a (re)mount happened, `false` if it
 * was a no-op (not a PR page, already mounted for this PR — de-dupe, or the
 * auto-open preference is off and this mount wasn't forced).
 *
 * `opts.force` bypasses the auto-open preference (the popup's manual open); a PR
 * opened that way is remembered in {@link forcedPrs} so its later auto-triggers
 * also mount.
 */
export async function mountOverlay(
  ctx: { location: Location; document: Document } = { location, document },
  messenger: ContentMessenger = defaultMessenger(),
  verdictMessenger: VerdictMessenger = defaultVerdictMessenger(),
  opts: { force?: boolean } = {},
): Promise<boolean> {
  const coords = detectCoordinates(ctx.location, ctx.document);
  if (!coords) return false;

  const key = prKey(coords);
  const forced = opts.force === true || forcedPrs.has(key);
  if (!forced) {
    // Auto-trigger (page load / Turbo nav): honor the auto-open preference. When
    // it's off, stay dormant until the user opens the overlay from the popup.
    const autoOpen = await loadAutoOpenEnabled(browser.storage.local as unknown as ClientIdStorage);
    if (!autoOpen) return false;
  } else if (opts.force) {
    forcedPrs.add(key); // remember an explicit open so later auto-triggers mount
  }

  const root = ensureOverlayHost(ctx.document, key);
  if (!root) return false; // de-duped: already mounted for this PR

  renderStatus(root, 'Analyzing this pull request…');

  try {
    const request: GetManifestRequest = { type: GET_MANIFEST, target: 'sw', coordinates: coords };
    const response = await messenger.sendMessage(request);
    if (response.ok) {
      // Reopen reconciliation (U8/R12/R13): carry prior verdicts forward onto
      // unchanged chunks (contentHash-primary) and recap what changed. A failed
      // state fetch must not block the Reader — degrade to a fresh review.
      const recap = await reconcileOnReopen(response.manifest, messenger);
      renderManifest(root, response.manifest, verdictMessenger, recap, response.intentFile);
    } else if (response.appNotInstalled) {
      // Install-gating (U3.1): show an actionable prompt (+ install link if any).
      renderInstallGate(root, response.error, response.installUrl);
    } else {
      renderStatus(root, `PR Pilot could not analyze this PR: ${response.error}`);
    }
  } catch (err) {
    renderStatus(root, `PR Pilot error: ${err instanceof Error ? err.message : String(err)}`);
  }
  return true;
}

/**
 * Install the SPA-aware mount lifecycle: mount now, and re-mount across GitHub's
 * Turbo/history navigation. De-duping in {@link mountOverlay} guarantees a single
 * overlay per PR view even though several triggers may fire for one navigation.
 *
 * Triggers:
 *  - `turbo:load` — GitHub's primary in-app navigation event;
 *  - `popstate` — back/forward within the SPA;
 *  - a narrowly-scoped `MutationObserver` on `<body>` childList as a fallback for
 *    navigations that do not emit `turbo:load` (throttled to one mount attempt
 *    per animation frame / microtask so it never hot-loops).
 *
 * Returns a disposer that removes every listener/observer (used by tests).
 */
export function installMountLifecycle(
  ctx: { window: Window; document: Document } = { window, document },
  messenger: ContentMessenger = defaultMessenger(),
): () => void {
  const remount = (): void => {
    void mountOverlay({ location: ctx.window.location, document: ctx.document }, messenger);
  };

  ctx.window.addEventListener('turbo:load', remount);
  ctx.window.addEventListener('popstate', remount);

  // Fallback observer, throttled so a burst of DOM mutations yields one attempt.
  // `MutationObserver` is read off the context window (falling back to the
  // global) so tests can inject a stub; it is typed as the global constructor.
  const ObserverCtor =
    (ctx.window as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver ??
    (globalThis as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver;
  let scheduled = false;
  const observer =
    typeof ObserverCtor === 'function'
      ? new ObserverCtor(() => {
          if (scheduled) return;
          scheduled = true;
          queueMicrotask(() => {
            scheduled = false;
            remount();
          });
        })
      : undefined;
  if (observer && ctx.document.body) {
    observer.observe(ctx.document.body, { childList: true });
  }

  // Initial mount.
  remount();

  return () => {
    ctx.window.removeEventListener('turbo:load', remount);
    ctx.window.removeEventListener('popstate', remount);
    observer?.disconnect();
  };
}

/**
 * Listen for the popup's "Open on this pull request" command (delivered to this
 * tab via `chrome.tabs.sendMessage`) and force-mount the overlay, bypassing the
 * auto-open preference. Registered once at content-script startup. Returns a
 * disposer (used by tests); the real content script never disposes it.
 */
export function installOpenOverlayListener(): () => void {
  const listener = (message: unknown): void => {
    if (!isOpenOverlayRequest(message)) return;
    void mountOverlay(undefined, undefined, undefined, { force: true });
  };
  browser.runtime.onMessage.addListener(listener);
  return () => browser.runtime.onMessage.removeListener(listener);
}

// Bootstrap when running as a real content script (no-op under Node/tests).
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  installMountLifecycle();
  installOpenOverlayListener();
}
