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
 * Per-file git-history stats (U5 HISTORY-TIER heuristics), derived by U3 from the
 * file's recent commit history on the default branch. Present only when the
 * opt-in history-signals setting is enabled (extra GitHub API calls); absent
 * otherwise and the corresponding ranking signals simply do not fire.
 *
 * Everything is a within-window count/ratio computed from commit metadata — no
 * build, no coverage, no instrumentation. Structurally identical to U3's
 * `RawFileHistory` (mirrored, not imported, to keep U4 independently buildable).
 */
export interface FileHistory {
  /** Repo-relative path these stats describe (matches a chunk's `path`). */
  path: string;
  /** Window in days the stats cover, for legible reasons. */
  windowDays: number;
  /**
   * Commits touching this path within the window — the CodeScene/Nagappan-Ball
   * change-frequency (hotspot) signal. A file that churns often is worth
   * reading before a rarely-touched one.
   */
  commitCount: number;
  /** Distinct commit authors within the window (diffusion-of-responsibility). */
  distinctAuthors: number;
  /**
   * Share of the window's commits by the single most active author, in [0, 1].
   * Near 1.0 with `distinctAuthors === 1` is a bus-factor-1 signal.
   */
  topAuthorShare: number;
  /**
   * True when the PR author has NO prior commit to this path in the window — a
   * "first time touching this file" risk flag (stronger on sensitive paths).
   * `undefined` when the PR author could not be resolved.
   */
  authorIsFirstTimeToucher?: boolean;
  /** Window commits whose message marks a revert (Meta RADAR revert-rate proxy). */
  revertCount: number;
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
  /**
   * Per-file git-history stats, when the opt-in history-signals setting is on.
   * Absent otherwise; U5's history-tier signals then simply do not fire.
   */
  history?: FileHistory[];
  /**
   * Raw contents of the committed `docs/intent/<branch-slug>.json` (Mode 2,
   * U3), if fetched. Parsed + validated in the offscreen pipeline before
   * merge (`runAnalysis`); a malformed or absent file is ignored (KTD-M4).
   */
  intent?: string;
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
  ctx: { commitOrder: string[]; commitMessages?: string[]; history?: FileHistory[] },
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
