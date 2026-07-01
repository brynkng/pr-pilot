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
  type GetManifestRequest,
  type GetManifestResponse,
  type PrCoordinates,
} from '../background/messages.js';
import type { NarrativeManifest } from '../manifest-model/schema.js';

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

/**
 * SEAM for U6. Given the overlay's shadow-DOM container and a built manifest,
 * render the navigable Reader UI. U2 ships the minimal placeholder below (chunk
 * count only); U6 replaces the BODY of this function with walk / skip /
 * why-panel / provenance UI. The SIGNATURE is the contract U6 must keep.
 *
 * SECURITY (enforced from U2): all PR-derived strings render via `textContent` /
 * safe DOM APIs — never `innerHTML` with unescaped PR content (KTD, U6).
 */
export function renderManifest(container: ShadowRoot | HTMLElement, manifest: NarrativeManifest): void {
  // Clear any prior render (idempotent).
  container.replaceChildren();

  const doc = container.ownerDocument ?? document;
  const panel = doc.createElement('section');
  panel.setAttribute('part', 'panel');

  const heading = doc.createElement('h2');
  heading.textContent = 'PR Narrative Reader';
  panel.appendChild(heading);

  const summary = doc.createElement('p');
  // textContent only — never innerHTML with PR-derived data.
  summary.textContent = `${manifest.chunks.length} chunk${
    manifest.chunks.length === 1 ? '' : 's'
  } for ${manifest.pr.owner}/${manifest.pr.repo}#${manifest.pr.number}. (Reader UI: U6.)`;
  panel.appendChild(summary);

  container.appendChild(panel);
}

/** Render a lightweight status line (loading / error) into the container. */
export function renderStatus(container: ShadowRoot | HTMLElement, message: string): void {
  const doc = container.ownerDocument ?? document;
  container.replaceChildren();
  const p = doc.createElement('p');
  p.setAttribute('part', 'status');
  p.textContent = message; // textContent — safe even for error text
  container.appendChild(p);
}

// ---------------------------------------------------------------------------
// Overlay mount (shadow DOM) + de-dupe
// ---------------------------------------------------------------------------

/** The messaging surface the content script needs (injectable for tests). */
export interface ContentMessenger {
  sendMessage(message: GetManifestRequest): Promise<GetManifestResponse>;
}

/** Default messenger backed by `browser.runtime.sendMessage`. */
function defaultMessenger(): ContentMessenger {
  return {
    sendMessage: (message) =>
      browser.runtime.sendMessage(message) as Promise<GetManifestResponse>,
  };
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
      renderManifest(root, response.manifest);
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
