/**
 * U2 — Offscreen-document host (service-worker side).
 *
 * The service worker OWNS the single offscreen document (one per profile — KTD1)
 * where WASM analysis runs. github.com's page CSP blocks WASM in the main world
 * and the SW's own lifecycle is hostile to sustained compute, so raw PR data and
 * the finished manifest round-trip through the SW → offscreen → SW (the offscreen
 * document is reachable only via `chrome.runtime` messaging).
 *
 * This module:
 *  - lazily creates the offscreen document (idempotently: `hasDocument()` first),
 *  - sends it an {@link AnalyzePrRequest} and awaits the {@link AnalyzePrResponse},
 *  - is a no-op-with-clear-error where `chrome.offscreen` is unavailable (Firefox
 *    has no offscreen document; its analysis path is a later concern — KTD7).
 *
 * `chrome.offscreen` is intentionally used directly (not via `browser.*`): the
 * offscreen API is Chrome-only and the polyfill does not cover it. The lifecycle
 * is guarded so a non-Chrome runtime does not throw at import time.
 */

import {
  ANALYZE_PR_MESSAGE,
  type AnalyzePrRequest,
  type AnalyzePrResponse,
} from '../offscreen/contract.js';
import type { AnalysisInput } from '../analysis/types.js';
import type { NarrativeManifest } from '../manifest-model/schema.js';

/** Relative URL of the offscreen document page (emitted to `dist/` by the build). */
export const OFFSCREEN_URL = 'offscreen/index.html' as const;

/** User-facing justification for creating the offscreen document (shown by the UA). */
export const OFFSCREEN_JUSTIFICATION =
  'Runs tree-sitter (WASM) structural diff analysis off the page thread; github.com page CSP blocks WASM in the main world.';

/**
 * The messaging + offscreen surface the host needs, injectable for tests. In
 * production this is backed by `chrome.runtime` / `chrome.offscreen`.
 */
export interface OffscreenRuntime {
  /** Send a message and resolve the response (chrome.runtime.sendMessage). */
  sendMessage(message: AnalyzePrRequest): Promise<AnalyzePrResponse>;
  /** Whether an offscreen document already exists for this profile. */
  hasDocument(): Promise<boolean>;
  /** Create the offscreen document at {@link OFFSCREEN_URL}. */
  createDocument(): Promise<void>;
}

/** Resolve the production runtime from `chrome.*`, or `undefined` if unavailable. */
function chromeOffscreenRuntime(): OffscreenRuntime | undefined {
  const c = (globalThis as { chrome?: typeof chrome }).chrome;
  if (!c?.offscreen || !c.runtime?.sendMessage) return undefined;
  const offscreen = c.offscreen;
  const runtime = c.runtime;
  return {
    sendMessage: (message) =>
      runtime.sendMessage(message) as Promise<AnalyzePrResponse>,
    hasDocument: () => offscreen.hasDocument(),
    createDocument: () =>
      offscreen.createDocument({
        url: OFFSCREEN_URL,
        // WORKERS: web-tree-sitter may spawn a worker; DOM_PARSER covers the
        // document's DOM APIs the WASM runtime touches.
        reasons: [offscreen.Reason.WORKERS, offscreen.Reason.DOM_PARSER],
        justification: OFFSCREEN_JUSTIFICATION,
      }),
  };
}

/**
 * Ensure the offscreen document exists, creating it once if not. Idempotent:
 * concurrent callers race on `hasDocument()` but a duplicate `createDocument()`
 * rejects harmlessly (see {@link ensureOffscreenDocument}'s swallow).
 */
export async function ensureOffscreenDocument(runtime: OffscreenRuntime): Promise<void> {
  if (await runtime.hasDocument()) return;
  try {
    await runtime.createDocument();
  } catch (err) {
    // A parallel ensure may have created it between our check and create; only a
    // genuine "already exists" is safe to swallow — anything else propagates.
    if (await runtime.hasDocument()) return;
    throw err;
  }
}

/**
 * Ensure the offscreen document exists, then run analysis on `input` there and
 * return the built {@link NarrativeManifest}. Throws (scrubbed by the caller) on
 * a runtime-level failure or an offscreen-reported analysis error.
 *
 * @param input   Raw PR data (satisfies `AnalysisInput`; it is U3's `RawPrData`).
 * @param runtime Injectable messaging/offscreen surface. Defaults to `chrome.*`.
 */
export async function analyzeInOffscreen(
  input: AnalysisInput,
  runtime: OffscreenRuntime | undefined = chromeOffscreenRuntime(),
): Promise<NarrativeManifest> {
  if (!runtime) {
    throw new Error(
      'Offscreen documents are unavailable in this runtime; structural analysis cannot run.',
    );
  }
  await ensureOffscreenDocument(runtime);

  const request: AnalyzePrRequest = {
    type: ANALYZE_PR_MESSAGE,
    target: 'offscreen',
    input,
  };
  const response = await runtime.sendMessage(request);
  if (!response || response.ok !== true) {
    throw new Error(
      `Offscreen analysis failed: ${response && !response.ok ? response.error : 'no response'}`,
    );
  }
  return response.manifest;
}
