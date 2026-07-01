/**
 * U4 — Offscreen document entry.
 *
 * The offscreen document is the only extension context where WASM analysis is
 * allowed (github.com's page CSP blocks it in the main world; the service
 * worker's lifecycle is hostile to sustained compute — KTD1). It is reachable
 * only via `chrome.runtime` messaging (one per profile), so the service worker
 * forwards raw PR data in and receives the finished manifest back.
 *
 * Responsibilities (U4):
 *  1. Receive an `AnalysisInput` from the SW via `chrome.runtime`.
 *  2. Run segment → noise (this unit) then apply ranking via an injected
 *     `RankFn` (U5 — NOT imported here; wired in at composition time).
 *  3. Assemble a `NarrativeManifest` (schemaVersion, pr, chunks, sequence,
 *     empty verdicts; all provenance `structural`) and return it via
 *     `chrome.runtime`.
 *
 * Grammars are bundled and loaded from `chrome.runtime.getURL(...)` — MV3 bans
 * remote code, so no grammar `.wasm` is fetched from a URL at runtime.
 */

import {
  MANIFEST_SCHEMA_VERSION,
  type Chunk,
  type NarrativeManifest,
  type NarrativeSequence,
} from '../manifest-model/schema.js';
import { segment } from '../analysis/segment.js';
import { classifyFiles, parseGitAttributes } from '../analysis/noise.js';
import type {
  AnalysisFile,
  AnalysisInput,
  GrammarLoader,
  GrammarSource,
  RankFn,
  SupportedLanguage,
} from '../analysis/types.js';

// ---------------------------------------------------------------------------
// Message contract (SW <-> offscreen, over chrome.runtime)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Bundled grammar manifest (web_accessible_resources)
// ---------------------------------------------------------------------------

/**
 * The bounded v1 language set and the grammar `.wasm` bundled for each, relative
 * to `offscreen/grammars/`. `jsx` reuses the JavaScript grammar; `tsx` has its
 * own. These files are copied into the bundle by `build/build.mjs`.
 */
export const BUNDLED_GRAMMARS: ReadonlyArray<{
  language: SupportedLanguage;
  file: string;
}> = [
  { language: 'javascript', file: 'tree-sitter-javascript.wasm' },
  { language: 'typescript', file: 'tree-sitter-typescript.wasm' },
  { language: 'tsx', file: 'tree-sitter-tsx.wasm' },
  { language: 'json', file: 'tree-sitter-json.wasm' },
];

/**
 * Grammar loader for the offscreen document: resolves each bundled grammar to
 * its extension URL via `chrome.runtime.getURL`. MV3-safe (no remote fetch).
 */
export const chromeGrammarLoader: GrammarLoader = async () => {
  const runtime = (globalThis as { chrome?: typeof chrome }).chrome?.runtime;
  if (!runtime?.getURL) {
    throw new Error('chrome.runtime.getURL unavailable; offscreen grammars cannot be resolved.');
  }
  return BUNDLED_GRAMMARS.map<GrammarSource>(({ language, file }) => ({
    language,
    libraryPath: runtime.getURL(`offscreen/grammars/${file}`),
  }));
};

// ---------------------------------------------------------------------------
// Pipeline (pure; testable without chrome)
// ---------------------------------------------------------------------------

/** A default no-op sequence used before/without ranking. */
function identitySequence(chunks: readonly Chunk[], commitOrder: string[]): NarrativeSequence {
  const ids = chunks.map((c) => c.id);
  return { causalOrder: [...ids], commitOrder };
}

/**
 * Derive a commit-order over chunk ids. v1 has no per-commit file attribution
 * in `AnalysisInput`, so commit order falls back to the segmentation order
 * (stable, deterministic). The field exists so U5/UI can override it; the
 * `commits` list is still surfaced to the ranker via `ctx` for future use.
 */
function deriveCommitOrder(chunks: readonly Chunk[]): string[] {
  return chunks.map((c) => c.id);
}

/**
 * Run the full offscreen analysis pipeline: segment → noise → inject ranking →
 * assemble manifest. Pure with respect to `chrome`: the grammar loader and
 * ranker are injected, so this composes and tests in Node.
 *
 * @param input   Raw PR data forwarded from the service worker.
 * @param rank    The ranking seam (U5), injected. Receives noise-annotated
 *                chunks + commit order; returns scored chunks + sequence.
 * @param loader  Grammar loader (chrome URL loader in production; fs in tests).
 */
export async function runAnalysis(
  input: AnalysisInput,
  rank: RankFn,
  loader: GrammarLoader,
): Promise<NarrativeManifest> {
  // 1. Segment into chunks (structural provenance, no scores).
  const chunks = await segment(input.files, { grammarLoader: loader });

  // 2. Classify noise per file and annotate the corresponding chunks.
  const available = await grammarLanguages(loader);
  const gitattributes =
    input.gitattributes !== undefined ? parseGitAttributes(input.gitattributes) : undefined;
  const noiseByPath = classifyFiles(input.files, {
    ...(gitattributes ? { gitattributes } : {}),
    availableLanguages: available,
  });
  const annotated: Chunk[] = chunks.map((chunk) => {
    const classification = noiseByPath.get(chunk.path);
    return classification ? { ...chunk, noise: classification } : chunk;
  });

  // 3. Apply ranking via the injected seam (U5). It owns scores + sequence.
  const commitOrder = deriveCommitOrder(annotated);
  const ranked = rank(annotated, { commitOrder });

  // 4. Assemble the manifest. Empty verdicts on a freshly-built manifest.
  const sequence: NarrativeSequence = ranked.sequence ?? identitySequence(ranked.chunks, commitOrder);
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    pr: input.pr,
    chunks: ranked.chunks,
    sequence,
    verdicts: [],
  };
}

/** Resolve the set of language ids the loader can provide (for noise AST checks). */
async function grammarLanguages(loader: GrammarLoader): Promise<ReadonlySet<string>> {
  try {
    const sources = await loader();
    return new Set(sources.map((s) => s.language));
  } catch {
    return new Set<string>();
  }
}

// ---------------------------------------------------------------------------
// Messaging wiring (side-effecting; skipped outside a chrome context)
// ---------------------------------------------------------------------------

/**
 * The ranker the offscreen document uses in production. U5 owns the real
 * implementation; until it is wired in at build/composition time this identity
 * ranker leaves chunks unscored and orders the narrative by segmentation order.
 * Replacing it is the single integration point with U5.
 */
export const defaultRank: RankFn = (chunks, ctx) => ({
  chunks,
  sequence: identitySequence(chunks, ctx.commitOrder),
});

/**
 * Register the `chrome.runtime.onMessage` listener that drives analysis. Call
 * once at top level in the offscreen document. Returns `true` if a listener was
 * registered (i.e. a chrome messaging context is present), else `false`.
 *
 * `rank` defaults to {@link defaultRank}; the build swaps in U5's ranker.
 */
export function registerOffscreenListener(rank: RankFn = defaultRank): boolean {
  const runtime = (globalThis as { chrome?: typeof chrome }).chrome?.runtime;
  if (!runtime?.onMessage) return false;

  runtime.onMessage.addListener(
    (message: unknown, _sender: unknown, sendResponse: (r: AnalyzePrResponse) => void) => {
      if (!isAnalyzePrRequest(message)) return false;
      runAnalysis(message.input, rank, chromeGrammarLoader)
        .then((manifest) => sendResponse({ ok: true, manifest }))
        .catch((err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
        );
      // Returning true keeps the message channel open for the async response.
      return true;
    },
  );
  return true;
}

// Auto-register when loaded as the offscreen document (no-op under tests/Node).
registerOffscreenListener();

export type { AnalysisInput, AnalysisFile, RankFn };
