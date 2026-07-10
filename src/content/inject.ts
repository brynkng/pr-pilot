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
  type GetManifestRequest,
  type GetManifestResponse,
  type GetReviewStateRequest,
  type GetReviewStateResponse,
  type PrCoordinates,
} from '../background/messages.js';
import type { NarrativeManifest } from '../manifest-model/schema.js';
import { reconcileReviewState, type ReconcileResult } from '../storage/state.js';
import { createPageDriver } from './page-driver.js';
import {
  loadSpotlightEnabled,
  SPOTLIGHT_ENABLED_STORAGE_KEY,
  type ClientIdStorage,
} from '../config.js';
import {
  mountReader,
  mountVerdicts,
  mountBudget,
  makeVerdictMessenger,
  renderRecap,
  ensureOverlayChrome,
  measureOverlayInsets,
  type ReaderHandle,
  type VerdictMessenger,
} from './ui/index.js';

/** The id of the shadow-DOM host element the overlay mounts into. */
export const OVERLAY_HOST_ID = 'pr-narrative-reader-root';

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
 */
export function renderManifest(
  container: ShadowRoot | HTMLElement,
  manifest: NarrativeManifest,
  messenger: VerdictMessenger = defaultVerdictMessenger(),
  recap?: ReconcileResult,
): void {
  const doc = container.ownerDocument ?? document;
  // Mount inside the visible, draggable/dockable panel (not the bare host).
  const body = ensureOverlayChrome(container, doc);

  // Re-entry recap (U8/R13): a short "since your last look" summary above the
  // reader, shown only when prior verdicts existed. `renderRecap` returns
  // undefined on a first visit, so nothing is mounted then.
  if (recap) {
    const recapPanel = renderRecap(doc, recap);
    if (recapPanel) body.appendChild(recapPanel);
  }

  // Sibling sub-containers so each panel's re-renders don't clobber the others.
  const budgetHost = doc.createElement('div');
  budgetHost.setAttribute('part', 'budget-host');
  const readerHost = doc.createElement('div');
  readerHost.setAttribute('part', 'reader-host');
  const verdictHost = doc.createElement('div');
  verdictHost.setAttribute('part', 'verdict-host');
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
  const hint = makePageHint(doc, body);
  const syncPage = (): void => {
    if (!driver) return;
    const chunk = reader.currentChunkId ? chunkById.get(reader.currentChunkId) : undefined;
    void driver
      .reveal(chunk)
      .then((status) => hint.setVisible(status === 'no-diff-view'))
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

  // Point the page at the initially-selected chunk on mount.
  syncPage();
}

/**
 * A dismissable one-line hint shown inside the panel when the reviewer isn't on
 * a diff view (so the page can't be driven). Static text — no PR content. Lives
 * at the top of the panel body and is toggled by the page-driver sync.
 */
function makePageHint(
  doc: Document,
  body: HTMLElement,
): { setVisible(visible: boolean): void } {
  const el = doc.createElement('p');
  el.setAttribute('part', 'page-hint');
  el.setAttribute('class', 'prnr-page-hint');
  el.textContent = 'Open the “Files changed” tab to follow each chunk on the page.';
  el.setAttribute('hidden', '');
  // Insert as the first child of the body so it reads as a banner.
  if (body.firstChild) body.insertBefore(el, body.firstChild);
  else body.appendChild(el);
  return {
    setVisible(visible: boolean): void {
      if (visible) el.removeAttribute('hidden');
      else el.setAttribute('hidden', '');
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
    anchor.textContent = 'Install the PR Narrative Reader GitHub App';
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
 * Mount the overlay for the current page if it is a PR view and not already
 * mounted for that PR. Fetches the manifest from the SW and hands it to
 * {@link renderManifest}. Returns `true` if a (re)mount happened, `false` if it
 * was a no-op (not a PR page, or already mounted for this PR — de-dupe).
 */
export async function mountOverlay(
  ctx: { location: Location; document: Document } = { location, document },
  messenger: ContentMessenger = defaultMessenger(),
  verdictMessenger: VerdictMessenger = defaultVerdictMessenger(),
): Promise<boolean> {
  const coords = detectCoordinates(ctx.location, ctx.document);
  if (!coords) return false;

  const root = ensureOverlayHost(ctx.document, prKey(coords));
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
      renderManifest(root, response.manifest, verdictMessenger, recap);
    } else if (response.appNotInstalled) {
      // Install-gating (U3.1): show an actionable prompt (+ install link if any).
      renderInstallGate(root, response.error, response.installUrl);
    } else {
      renderStatus(root, `PR Narrative Reader could not analyze this PR: ${response.error}`);
    }
  } catch (err) {
    renderStatus(root, `PR Narrative Reader error: ${err instanceof Error ? err.message : String(err)}`);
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

// Bootstrap when running as a real content script (no-op under Node/tests).
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  installMountLifecycle();
}
