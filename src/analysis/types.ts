/**
 * U4 — Local analysis contracts (offscreen structural analysis + noise).
 *
 * These types are the INPUT/seam shapes consumed by the offscreen analysis
 * pipeline. They are defined locally on purpose:
 *  - `AnalysisInput` is the raw-PR shape the service worker (U3) forwards to the
 *    offscreen document. U3 produces a structurally-identical `RawPrData`; we do
 *    NOT import from U3 to keep U4 independently buildable.
 *  - `RankFn` is the ranking seam. Ranking is a SEPARATE unit (U5); the offscreen
 *    pipeline takes it as an injected dependency rather than importing it, so U4
 *    and U5 can be built in parallel without a hard import edge.
 *
 * The manifest contract itself (Chunk, NoiseClassification, NarrativeManifest,
 * …) is owned by U1 and imported from `../manifest-model/schema.js`.
 */

import type {
  Chunk,
  NarrativeSequence,
  PullRequestRef,
} from '../manifest-model/schema.js';

/**
 * The per-file change status GitHub reports on the "list pull request files"
 * endpoint. `renamed`/`copied` carry a `previousPath`.
 */
export type FileStatus =
  | 'added'
  | 'removed'
  | 'modified'
  | 'renamed'
  | 'copied'
  | 'changed'
  | 'unchanged';

/** A single changed file in the PR, as forwarded from the service worker (U3). */
export interface AnalysisFile {
  /** Repo-relative path of the file at HEAD. */
  path: string;
  /** Prior path when renamed/copied (GitHub `previous_filename`). */
  previousPath?: string;
  /** GitHub change status. */
  status: FileStatus;
  /**
   * Unified-diff patch hunk text for this file, as returned by GitHub. May be
   * omitted for very large files or binaries — segmentation degrades to a
   * whole-file chunk when absent (never crashes).
   */
  patch?: string;
  /** Lines added, per GitHub. */
  additions: number;
  /** Lines removed, per GitHub. */
  deletions: number;
  /**
   * Full post-change file text at the PR head SHA, when U3 could fetch it.
   * Segmentation parses THIS (not the diff fragment) so chunks are real
   * declarations (whole functions/classes) rather than orphaned statements,
   * then keeps only the declarations the diff actually touched. Omitted for
   * removed files, binaries, unsupported languages, oversized files, or a
   * failed fetch — segmentation degrades to a whole-file chunk when absent.
   */
  content?: string;
}

/** A single commit in the PR (subset used for commit-order sequencing). */
export interface AnalysisCommit {
  sha: string;
  message: string;
}

/**
 * The raw PR data the offscreen pipeline analyzes. Structurally identical to
 * U3's `RawPrData`; consumed here without importing U3.
 */
export interface AnalysisInput {
  pr: PullRequestRef;
  files: AnalysisFile[];
  commits: AnalysisCommit[];
  /** Contents of `.gitattributes` (head ref), if fetched. Used for generated-file overrides. */
  gitattributes?: string;
}

/**
 * The ranking seam (U5). The offscreen pipeline injects an implementation with
 * EXACTLY this signature; U4 never imports or implements ranking itself.
 *
 * Given the segmented+noise-classified chunks and the PR's commit order, a
 * ranker returns scored/ordered chunks and the narrative sequence.
 */
export type RankFn = (
  chunks: Chunk[],
  ctx: { commitOrder: string[]; commitMessages?: string[] },
) => { chunks: Chunk[]; sequence: NarrativeSequence };

/**
 * One registrable tree-sitter grammar: the ast-grep/web-tree-sitter language
 * name plus the location of its `.wasm` parser.
 *
 * `libraryPath` is passed straight to `registerDynamicLanguage`:
 *  - In the offscreen document it is `chrome.runtime.getURL('offscreen/grammars/<file>.wasm')`
 *    (MV3 bans remote code — grammars are bundled as web_accessible_resources).
 *  - In tests/Node it is a filesystem path.
 */
export interface GrammarSource {
  /** ast-grep language id, e.g. `javascript`, `typescript`, `tsx`, `json`. */
  language: SupportedLanguage;
  /** Absolute path or extension URL of the grammar `.wasm`. */
  libraryPath: string;
  /** Optional expando char for languages where `$` is a valid identifier. */
  expandoChar?: string;
}

/**
 * Provides the set of grammars to register with ast-grep. Async so a browser
 * loader can resolve `chrome.runtime.getURL` (sync) or a Node loader can stat
 * the filesystem, uniformly.
 */
export type GrammarLoader = () => Promise<GrammarSource[]>;

/**
 * The bounded language set U4 parses structurally. Everything else degrades to
 * text-based chunking (no crash). `jsx` is parsed by the `javascript` grammar
 * (tree-sitter-javascript handles JSX); `tsx` has its own grammar.
 */
export type SupportedLanguage = 'javascript' | 'typescript' | 'tsx' | 'json';
