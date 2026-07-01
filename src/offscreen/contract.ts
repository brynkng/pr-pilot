/**
 * SW ↔ offscreen message contract (U4-defined; extracted in U2).
 *
 * These are the message shapes the service worker and the offscreen document
 * exchange over `chrome.runtime`. They were introduced by U4 in
 * `offscreen/index.ts`; U2 extracted them into this dependency-light module so
 * the SERVICE-WORKER bundle can import the contract WITHOUT dragging in the WASM
 * analysis code (`@ast-grep/wasm`, tree-sitter) that `offscreen/index.ts` pulls
 * in transitively. `offscreen/index.ts` re-exports every symbol here verbatim,
 * so U4's public surface and the message contract are unchanged.
 */

import type { NarrativeManifest } from '../manifest-model/schema.js';
import type { AnalysisInput } from '../analysis/types.js';

/** Message type discriminator for the analysis request. */
export const ANALYZE_PR_MESSAGE = 'pr-narrative-reader/analyze-pr' as const;

/**
 * The request the service worker sends to the offscreen document. `target`
 * scopes the message to the offscreen document (the SW may broadcast).
 */
export interface AnalyzePrRequest {
  type: typeof ANALYZE_PR_MESSAGE;
  target: 'offscreen';
  input: AnalysisInput;
}

/** The response the offscreen document returns to the service worker. */
export type AnalyzePrResponse =
  | { ok: true; manifest: NarrativeManifest }
  | { ok: false; error: string };

/** Type guard for the analyze-PR request shape. */
export function isAnalyzePrRequest(value: unknown): value is AnalyzePrRequest {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v['type'] === ANALYZE_PR_MESSAGE &&
    v['target'] === 'offscreen' &&
    typeof v['input'] === 'object' &&
    v['input'] !== null
  );
}
