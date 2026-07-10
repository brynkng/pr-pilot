/**
 * U5 — Explainable ranking & narrative sequencing (plan §U5; Requirements R4, R5, R7; KTD3).
 *
 * Scores each chunk's importance from PRECISE + HEURISTIC signals, adopting
 * Sourcegraph's "precise vs. search-based" vocabulary (KTD3). Every signal
 * carries a `kind` label and a plain-text `reason` stating WHY it fired, so the
 * Reader (U6) never presents a heuristic as a precise fact.
 *
 * Signal families (KTD3 — deliberately NO call-graph, NO coverage-delta; those
 * require a materialized/built repo and are deferred to a backend-tier phase):
 *
 *   PRECISE (`kind:'precise'`, computable facts):
 *     - file status               (added / removed / renamed — from `previousPath`
 *                                  or U4-attached `status`)
 *     - change size               (additions + deletions on the chunk/path)
 *     - cyclomatic complexity     (decision points + 1, from U4's AST — a
 *                                  build-free CodeScene-style density signal;
 *                                  SonarSource cognitive complexity is a noted
 *                                  future refinement)
 *     - path-pattern classification flags for auth / migration /
 *       public-API-surface / generated paths
 *     - test↔source pairing        (the file's test/implementation counterpart
 *                                  was changed in the same PR — a verified change)
 *
 *   HEURISTIC (`kind:'heuristic'`, clearly labeled inferences):
 *     - within-PR identifier reference counting — how many OTHER chunks in this
 *       PR reference a symbol changed in this chunk. Purely intra-PR; no network.
 *     - commit intent — how often a symbol changed in this chunk is named in the
 *       PR's commit messages (the author called the change out). No network.
 *     - (extension point, DEFAULT OFF) a coarse, heavily-cached GitHub
 *       code-search count. NOT called in v1: the API is 10 req/min,
 *       default-branch-only, and imprecise (KTD3). Left as a typed seam.
 *
 *   HISTORY-TIER (`kind:'heuristic'`, OPT-IN — fire only when `ctx.history` is
 *   supplied; U3 populates it from the file's recent default-branch commits when
 *   the history-signals setting is enabled, since it costs extra GitHub API
 *   calls). Each is a labeled heuristic with a plain-text reason, exactly like
 *   the within-PR/code-search signals — this transform stays pure, consuming the
 *   already-fetched stats rather than making network calls itself:
 *     - change frequency / hotspot   (commits-to-this-file over a window —
 *                                     Nagappan-Ball relative churn, CodeScene
 *                                     complexity × change-frequency).
 *     - code-ownership signals        (bus-factor-1 concentration; first-time-
 *                                     author-touching-this-file).
 *     - historical revert rate        (Meta RADAR: paths whose changes are often
 *                                     reverted are higher-risk to review).
 *
 * All emitted signals are `provenance:'structural'` (the only rung v1 emits).
 *
 * The exported `rank` matches the shared U4↔U5 seam exactly:
 *   type RankFn = (chunks: Chunk[], ctx: { commitOrder: string[] })
 *     => { chunks: Chunk[]; sequence: NarrativeSequence };
 *
 * Determinism (plan §U5 Verification — "order is stable across runs"): scoring
 * is a pure function of the inputs, and every ordering breaks ties on a stable
 * key (input index, then chunk id), so repeated runs produce identical output.
 */
import type {
  Chunk,
  NarrativeSequence,
  RankingSignal,
} from '../manifest-model/schema.js';
import type { FileHistory } from './types.js';

/**
 * The shared seam U4's offscreen pipeline injects. `rank` implements it exactly.
 * `ctx.commitOrder` is the order the PR's commits landed (chunk ids); it is
 * passed straight through to `sequence.commitOrder` (R5). `ctx.commitMessages`
 * (optional) are the PR's commit messages, used by the commit-intent heuristic
 * to boost chunks the author explicitly named. `ctx.history` (optional) carries
 * per-file git-history stats when the opt-in history-signals setting is on; the
 * HISTORY-TIER heuristics fire only when it is present.
 */
export type RankFn = (
  chunks: Chunk[],
  ctx: { commitOrder: string[]; commitMessages?: string[]; history?: FileHistory[] },
) => { chunks: Chunk[]; sequence: NarrativeSequence };

/**
 * A coarse, heavily-cached code-search lookup (KTD3 extension point).
 *
 * DEFAULT OFF. When supplied, it is expected to be a cache-backed accessor that
 * NEVER exceeds the code-search API budget (10 req/min, default-branch-only) and
 * whose result is treated as an imprecise HEURISTIC, never a precise fact. It is
 * synchronous by contract so ranking stays a pure, deterministic transform; the
 * caller is responsible for pre-warming the cache. Returns an out-of-PR
 * reference count for a symbol, or `undefined` when unknown/uncached.
 */
export type CodeSearchRefCounter = (symbol: string) => number | undefined;

/** Options for {@link rank}. All optional; sensible v1 defaults. */
export interface RankOptions {
  /**
   * Coarse code-search reference counter (KTD3). Omitted / `undefined` by
   * default → the code-search heuristic is disabled and ranking works purely on
   * precise signals + the within-PR reference heuristic.
   */
  codeSearch?: CodeSearchRefCounter;
}

/**
 * Optional per-chunk structural change stats U4 may attach to a `Chunk`.
 *
 * These are NOT part of the U1 base `Chunk` shape, but the manifest model
 * tolerates unknown enrichment fields (KTD8 forward-compat), so U4's segmenter
 * can attach them and U5 reads them defensively. Everything is optional; when
 * absent the corresponding signal degrades gracefully (size → 0, status →
 * inferred from `previousPath`, symbols → derived from title/path tokens).
 */
export interface ChunkChangeStats {
  /** GitHub file status for the chunk's path, if U4 attached it. */
  readonly status?: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed';
  /** Lines added on this chunk/path. */
  readonly additions?: number;
  /** Lines deleted on this chunk/path. */
  readonly deletions?: number;
  /** Symbols this chunk defines/changes (for within-PR reference counting). */
  readonly changedSymbols?: readonly string[];
  /** Cyclomatic complexity of the chunk's code (decision points + 1), from U4's AST. */
  readonly complexity?: number;
}

/** Weights for the precise/heuristic signal families. Tuned so a single */
/** high-signal precise flag (auth/migration/public-API) dominates isolated leaves. */
const WEIGHTS = {
  /** Base weight for a change-size signal per ~50 changed lines (capped). */
  sizeBase: 1,
  sizeCap: 8,
  /**
   * Precise: cyclomatic complexity of the chunk's code (CodeScene-style
   * complexity signal). Weight per ~10 units of complexity, capped so a single
   * gnarly function informs — but does not dominate — the score.
   */
  complexityBase: 2,
  complexityCap: 6,
  /** Minimum complexity before the signal fires (skip trivial, flat code). */
  complexityMin: 5,
  /** Per-status precise weights. */
  statusAdded: 3,
  statusRemoved: 2,
  statusRenamed: 1,
  statusModified: 1,
  /** Path-pattern precise flags. */
  auth: 12,
  migration: 10,
  publicApi: 8,
  /** `generated` is a strong *negative* precise signal (mechanical churn, R9). */
  generated: -12,
  /**
   * Precise: the changed file has its test/implementation counterpart changed in
   * the SAME PR (a verified, well-formed change — worth reading as a unit).
   */
  testPairing: 4,
  /** Heuristic: per within-PR reference to a symbol changed in this chunk. */
  withinPrRef: 1.5,
  /** Heuristic: per mention of a changed symbol in the PR's commit messages. */
  commitIntent: 1,
  commitIntentCap: 3,
  /** Heuristic: per (imprecise) out-of-PR code-search reference, capped low. */
  codeSearchRef: 0.25,
  codeSearchCap: 4,
  /** HISTORY-TIER heuristics (opt-in; fire only when ctx.history is present). */
  /** Per commit touching this file in the window (hotspot), capped. */
  changeFrequency: 0.4,
  changeFrequencyCap: 5,
  /** Bus-factor-1 concentration: a single author owns nearly all of the history. */
  busFactorOne: 3,
  /** The PR author has no prior commit to this file (first-time toucher). */
  firstTimeAuthor: 2,
  /** Per historical revert of this file's changes (RADAR risk), capped. */
  revert: 2,
  revertCap: 6,
} as const;

/** Stable signal ids (mirror the U1 fixtures / KTD3 vocabulary). */
const SIGNAL_ID = {
  status: 'file-status',
  size: 'change-size',
  complexity: 'complexity',
  auth: 'auth-path',
  migration: 'migration-path',
  publicApi: 'public-api-surface',
  generated: 'generated',
  testPairing: 'test-pairing',
  withinPrRefs: 'within-pr-refs',
  commitIntent: 'commit-intent',
  codeSearchRefs: 'code-search-refs',
  changeFrequency: 'change-frequency',
  busFactor: 'bus-factor',
  firstTimeAuthor: 'first-time-author',
  revertHistory: 'revert-history',
} as const;

/**
 * Path-pattern classifiers (precise: a path either matches the rule or it does
 * not). Deliberately conservative and repo-agnostic. Reasons name the matched
 * rule so the "why" is legible and defensible (plan §U5 Verification).
 */
const PATH_PATTERNS = {
  /** Authentication / authorization / credential surfaces. */
  auth: /(^|\/)(auth|authn|authz|oauth|login|logout|session|password|credential|token|permission|acl|rbac|iam|security)(s)?([/._-]|$)/i,
  /** Schema/DB migrations. */
  migration: /(^|\/)(migrations?|migrate|schema|alembic|flyway|liquibase)([/._-]|$)|\.(sql)$/i,
  /**
   * Public API surface: exported/entry/contract files whose change ripples to
   * consumers. Barrels (`index`), package entry points, OpenAPI/proto/GraphQL
   * contracts, `.d.ts` declarations, and conventional `api/` / `public/` dirs.
   */
  publicApi:
    /(^|\/)(api|public|contracts?)([/._-]|$)|(^|\/)index\.[cm]?[jt]sx?$|\.d\.ts$|\.(proto|graphql|gql)$|(^|\/)openapi([/._-]|$)/i,
  /**
   * Generated / vendored / lockfiles / build output — mechanical churn that
   * should sink below substantive changes (R9; portable subset of Linguist
   * `generated.rb` rules — the rules are portable, its engine is not, KTD3).
   */
  generated:
    /(^|\/)(dist|build|out|coverage|vendor|node_modules|__generated__|generated|\.next|\.nuxt)([/]|$)|(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|Cargo\.lock|Gemfile\.lock|go\.sum|poetry\.lock)$|\.min\.(js|css)$|\.(pb\.go|generated\.[cm]?[jt]sx?)$/i,
} as const;

/** Reads U4-attached change stats off a chunk without widening the base type. */
function readChangeStats(chunk: Chunk): ChunkChangeStats {
  // Forward-compat (KTD8): U4 may attach these enrichment fields. Read via an
  // `unknown` view so we never assume the base `Chunk` carries them.
  const bag = chunk as unknown as Record<string, unknown>;
  // Mutable builder whose optional keys do NOT admit `undefined` as a value
  // (exactOptionalPropertyTypes): we only ever assign concrete values below.
  const stats: { -readonly [K in keyof ChunkChangeStats]?: NonNullable<ChunkChangeStats[K]> } = {};
  const status = bag['status'];
  if (typeof status === 'string') stats.status = status as NonNullable<ChunkChangeStats['status']>;
  const additions = bag['additions'];
  if (typeof additions === 'number' && Number.isFinite(additions)) stats.additions = additions;
  const deletions = bag['deletions'];
  if (typeof deletions === 'number' && Number.isFinite(deletions)) stats.deletions = deletions;
  const changedSymbols = bag['changedSymbols'];
  if (Array.isArray(changedSymbols)) {
    stats.changedSymbols = changedSymbols.filter((s): s is string => typeof s === 'string');
  }
  const complexity = bag['complexity'];
  if (typeof complexity === 'number' && Number.isFinite(complexity)) stats.complexity = complexity;
  return stats;
}

/** Path basename without directory, used for identifier derivation & reasons. */
function basename(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut === -1 ? path : path.slice(cut + 1);
}

/** JS/TS test-file conventions: a `.test`/`.spec` suffix or a `__tests__` dir. */
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)__tests?__\//i;

/** True when `path` looks like a test file (see {@link TEST_FILE}). */
function isTestPath(path: string): boolean {
  return TEST_FILE.test(path);
}

/**
 * Pairing key for test↔source matching: the basename with any `.test`/`.spec`
 * marker and extension stripped, lower-cased. `src/foo.ts`, `src/foo.test.ts`,
 * and `__tests__/foo.ts` all key to `foo`, so a source file and its test are
 * recognized as counterparts even across directories.
 */
function pairingKey(path: string): string {
  return basename(path)
    .replace(/\.(test|spec)\.[cm]?[jt]sx?$/i, '')
    .replace(/\.[^.]+$/, '')
    .toLowerCase();
}

/**
 * A test↔source pairing index over the PR's changed paths. For each pairing key
 * it records the test-side and source-side paths, so a chunk can tell whether
 * its file was changed together with its counterpart in the same PR.
 */
interface PairIndex {
  /** Given a path, the counterpart path changed in this PR, or `undefined`. */
  counterpart(path: string): string | undefined;
}

/** Build a {@link PairIndex} from the full set of changed chunk paths. */
function buildPairIndex(paths: Iterable<string>): PairIndex {
  const byKey = new Map<string, { tests: Set<string>; sources: Set<string> }>();
  for (const path of paths) {
    const key = pairingKey(path);
    let entry = byKey.get(key);
    if (!entry) {
      entry = { tests: new Set(), sources: new Set() };
      byKey.set(key, entry);
    }
    (isTestPath(path) ? entry.tests : entry.sources).add(path);
  }
  return {
    counterpart(path) {
      const entry = byKey.get(pairingKey(path));
      if (!entry) return undefined;
      const others = isTestPath(path) ? entry.sources : entry.tests;
      for (const other of others) if (other !== path) return other;
      return undefined;
    },
  };
}

/**
 * Effective file status: prefer the U4-attached `status`; otherwise infer a
 * `renamed` fact from `previousPath` (carried from GitHub `previous_filename`),
 * else treat as a plain `modified` change.
 */
function effectiveStatus(chunk: Chunk, stats: ChunkChangeStats): NonNullable<ChunkChangeStats['status']> {
  if (stats.status) return stats.status;
  if (chunk.previousPath !== undefined) return 'renamed';
  return 'modified';
}

/**
 * The set of identifier-like symbols a chunk "changes", for within-PR reference
 * counting. Prefers U4-attached `changedSymbols`; otherwise derives a coarse set
 * from the path basename (module name) — a defensible, deterministic fallback
 * that keeps the heuristic working on pure `Chunk[]` fixtures.
 *
 * Derived symbols are lower-cased identifier tokens (>= 3 chars) so matching is
 * case-insensitive and stable.
 */
function changedSymbols(chunk: Chunk, stats: ChunkChangeStats): string[] {
  const out = new Set<string>();
  if (stats.changedSymbols && stats.changedSymbols.length > 0) {
    for (const s of stats.changedSymbols) {
      const norm = s.trim().toLowerCase();
      if (norm.length >= 3) out.add(norm);
    }
  }
  if (out.size === 0) {
    // Fallback: module name from the file basename (drop extension), split on
    // non-identifier chars so `session-store.ts` → {session, store}.
    const base = basename(chunk.path).replace(/\.[^.]+$/, '');
    for (const tok of base.split(/[^A-Za-z0-9_$]+/)) {
      const norm = tok.toLowerCase();
      if (norm.length >= 3) out.add(norm);
    }
  }
  return [...out];
}

/**
 * Free-text haystack for a chunk used to detect references to another chunk's
 * symbols. Uses only intra-PR, already-fetched fields (title, summary, path)
 * plus any U4-attached changed symbols — never a network call.
 */
function referenceHaystack(chunk: Chunk, stats: ChunkChangeStats): string {
  const parts = [
    chunk.title,
    chunk.summary ?? '',
    chunk.path,
    chunk.previousPath ?? '',
    // The chunk's own source is where references to OTHER chunks' symbols
    // actually appear — without it the heuristic only ever matched filenames.
    chunk.code ?? '',
  ];
  if (stats.changedSymbols) parts.push(stats.changedSymbols.join(' '));
  return parts.join('\n').toLowerCase();
}

/** Whole-word (identifier-boundary) occurrence count of `symbol` in `haystack`. */
function countOccurrences(haystack: string, symbol: string): number {
  if (symbol.length === 0) return 0;
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^A-Za-z0-9_$])${escaped}([^A-Za-z0-9_$]|$)`, 'g');
  let count = 0;
  while (re.exec(haystack) !== null) count += 1;
  return count;
}

/** Rounds a score to 4 decimals to keep floating-point output deterministic. */
function round(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}

/** Pluralization helper for legible reasons. */
function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/**
 * Compute the precise signals for a chunk (status, change size, path-pattern
 * flags). Each returned signal is `kind:'precise'`, `provenance:'structural'`,
 * with a reason naming the fact and WHY it matters.
 */
function computePreciseSignals(chunk: Chunk, stats: ChunkChangeStats): RankingSignal[] {
  const signals: RankingSignal[] = [];

  // --- file status -------------------------------------------------------
  const status = effectiveStatus(chunk, stats);
  const statusWeight =
    status === 'added'
      ? WEIGHTS.statusAdded
      : status === 'removed'
        ? WEIGHTS.statusRemoved
        : status === 'renamed'
          ? WEIGHTS.statusRenamed
          : WEIGHTS.statusModified;
  const statusReason =
    status === 'renamed' && chunk.previousPath !== undefined
      ? `File renamed from ${chunk.previousPath} to ${chunk.path} (structural status: renamed).`
      : `File status is ${status}.`;
  signals.push({
    id: SIGNAL_ID.status,
    kind: 'precise',
    reason: statusReason,
    weight: statusWeight,
    provenance: 'structural',
  });

  // --- change size -------------------------------------------------------
  const additions = stats.additions ?? 0;
  const deletions = stats.deletions ?? 0;
  const churn = additions + deletions;
  if (churn > 0) {
    const sizeWeight = Math.min(WEIGHTS.sizeCap, round((churn / 50) * WEIGHTS.sizeBase));
    signals.push({
      id: SIGNAL_ID.size,
      kind: 'precise',
      reason: `Change size is ${plural(churn, 'line')} (${additions} added, ${deletions} deleted).`,
      weight: sizeWeight,
      provenance: 'structural',
    });
  }

  // --- cyclomatic complexity (CodeScene-style density signal) ------------
  const complexity = stats.complexity ?? 0;
  if (complexity >= WEIGHTS.complexityMin) {
    const complexityWeight = Math.min(
      WEIGHTS.complexityCap,
      round((complexity / 10) * WEIGHTS.complexityBase),
    );
    signals.push({
      id: SIGNAL_ID.complexity,
      kind: 'precise',
      reason: `Cyclomatic complexity is ${complexity} (${plural(
        complexity - 1,
        'decision point',
      )}); denser control flow takes more care to review.`,
      weight: complexityWeight,
      provenance: 'structural',
    });
  }

  // --- path-pattern classification flags ---------------------------------
  const path = chunk.path;
  if (PATH_PATTERNS.auth.test(path)) {
    signals.push({
      id: SIGNAL_ID.auth,
      kind: 'precise',
      reason: `Touches an authentication/security path (${path}).`,
      weight: WEIGHTS.auth,
      provenance: 'structural',
    });
  }
  if (PATH_PATTERNS.migration.test(path)) {
    signals.push({
      id: SIGNAL_ID.migration,
      kind: 'precise',
      reason: `Touches a database migration/schema path (${path}).`,
      weight: WEIGHTS.migration,
      provenance: 'structural',
    });
  }
  if (PATH_PATTERNS.publicApi.test(path)) {
    signals.push({
      id: SIGNAL_ID.publicApi,
      kind: 'precise',
      reason: `Public API surface change (${path}); ripples to consumers.`,
      weight: WEIGHTS.publicApi,
      provenance: 'structural',
    });
  }
  if (PATH_PATTERNS.generated.test(path)) {
    signals.push({
      id: SIGNAL_ID.generated,
      kind: 'precise',
      reason: `Matches a generated/vendored/lockfile path (${path}); demoted as mechanical churn.`,
      weight: WEIGHTS.generated,
      provenance: 'structural',
    });
  }

  return signals;
}

/**
 * Compute the test↔source pairing PRECISE signal: fires when the chunk's file
 * was changed in the same PR as its test/implementation counterpart. A path
 * fact (matches or not), so it is precise. Returns `undefined` when unpaired.
 */
function computeTestPairingSignal(chunk: Chunk, pairs: PairIndex): RankingSignal | undefined {
  const counterpart = pairs.counterpart(chunk.path);
  if (counterpart === undefined) return undefined;
  const reason = isTestPath(chunk.path)
    ? `Changed alongside the code it tests (${basename(counterpart)}).`
    : `Changed alongside its test ${basename(counterpart)} — a verified change.`;
  return {
    id: SIGNAL_ID.testPairing,
    kind: 'precise',
    reason,
    weight: WEIGHTS.testPairing,
    provenance: 'structural',
  };
}

/**
 * Compute the commit-intent HEURISTIC: how often a symbol this chunk changes is
 * named in the PR's commit messages. A mention signals the author called this
 * change out explicitly. Clearly labeled heuristic (a prose name match, not a
 * definition), capped low. Returns `undefined` when nothing matches.
 */
function computeCommitIntentSignal(
  chunk: Chunk,
  stats: ChunkChangeStats,
  commitText: string | undefined,
): RankingSignal | undefined {
  if (!commitText) return undefined;
  const symbols = changedSymbols(chunk, stats);
  if (symbols.length === 0) return undefined;

  let mentions = 0;
  for (const symbol of symbols) mentions += countOccurrences(commitText, symbol);
  if (mentions === 0) return undefined;

  const weight = Math.min(WEIGHTS.commitIntentCap, round(mentions * WEIGHTS.commitIntent));
  return {
    id: SIGNAL_ID.commitIntent,
    kind: 'heuristic',
    reason: `Named in the PR's commit messages (${plural(
      mentions,
      'mention',
    )}; heuristic name match, not a definition).`,
    weight,
    provenance: 'structural',
  };
}

/**
 * Compute the within-PR identifier-reference HEURISTIC for one chunk: how many
 * OTHER chunks in this PR reference a symbol this chunk changes. Clearly labeled
 * heuristic; the reason states the count and that it is a within-PR estimate.
 * Returns `undefined` when no cross-references are found (no signal emitted).
 */
function computeWithinPrRefSignal(
  chunk: Chunk,
  stats: ChunkChangeStats,
  others: ReadonlyArray<{ chunk: Chunk; haystack: string }>,
): RankingSignal | undefined {
  const symbols = changedSymbols(chunk, stats);
  if (symbols.length === 0) return undefined;

  let referencingChunks = 0;
  let totalRefs = 0;
  for (const other of others) {
    let hitsInOther = 0;
    for (const symbol of symbols) hitsInOther += countOccurrences(other.haystack, symbol);
    if (hitsInOther > 0) {
      referencingChunks += 1;
      totalRefs += hitsInOther;
    }
  }
  if (totalRefs === 0) return undefined;

  return {
    id: SIGNAL_ID.withinPrRefs,
    kind: 'heuristic',
    reason: `Referenced by ${plural(referencingChunks, 'other changed file')} in this PR (${plural(
      totalRefs,
      'within-PR reference',
    )}; heuristic identifier match, not a call graph).`,
    weight: round(totalRefs * WEIGHTS.withinPrRef),
    provenance: 'structural',
  };
}

/**
 * Compute the optional, DEFAULT-OFF code-search HEURISTIC (KTD3). Only fires
 * when a {@link CodeSearchRefCounter} is supplied. The result is explicitly
 * labeled imprecise. Returns `undefined` when disabled or when the counter has
 * no cached answer.
 */
function computeCodeSearchSignal(
  chunk: Chunk,
  stats: ChunkChangeStats,
  codeSearch: CodeSearchRefCounter | undefined,
): RankingSignal | undefined {
  if (!codeSearch) return undefined; // default off — the common v1 path.
  const symbols = changedSymbols(chunk, stats);
  if (symbols.length === 0) return undefined;

  let total = 0;
  let counted = 0;
  for (const symbol of symbols) {
    const n = codeSearch(symbol);
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) {
      total += n;
      counted += 1;
    }
  }
  if (counted === 0) return undefined;

  const weight = Math.min(WEIGHTS.codeSearchCap, round(total * WEIGHTS.codeSearchRef));
  return {
    id: SIGNAL_ID.codeSearchRefs,
    kind: 'heuristic',
    reason: `~${plural(total, 'repo-wide reference')} via code search (imprecise: default-branch-only, may include false positives).`,
    weight,
    provenance: 'structural',
  };
}

/** git-history hotspot threshold: below this the change-frequency signal is noise. */
const HISTORY_HOTSPOT_MIN_COMMITS = 5;
/** Ownership-concentration threshold for the bus-factor-1 signal. */
const BUS_FACTOR_SHARE_MIN = 0.8;

/**
 * Compute the OPT-IN HISTORY-TIER heuristics for one chunk from its file's
 * `FileHistory` (populated by U3 only when the history-signals setting is on).
 * Emits up to four labeled heuristics — change-frequency/hotspot, bus-factor-1
 * concentration, first-time-author, and historical revert rate — each with a
 * plain-text reason. Returns `[]` when there is no history or nothing fires.
 * Pure: it consumes already-fetched stats and never touches the network.
 */
function computeHistorySignals(history: FileHistory | undefined): RankingSignal[] {
  if (!history) return [];
  const signals: RankingSignal[] = [];

  // Change frequency / hotspot (CodeScene, Nagappan-Ball relative churn).
  if (history.commitCount >= HISTORY_HOTSPOT_MIN_COMMITS) {
    const weight = Math.min(
      WEIGHTS.changeFrequencyCap,
      round(history.commitCount * WEIGHTS.changeFrequency),
    );
    signals.push({
      id: SIGNAL_ID.changeFrequency,
      kind: 'heuristic',
      reason: `Frequently changed: ${plural(history.commitCount, 'commit')} in the last ${
        history.windowDays
      } days (a hotspot; historical churn correlates with defects).`,
      weight,
      provenance: 'structural',
    });
  }

  // Bus-factor-1: one author owns nearly all recent history.
  if (history.distinctAuthors === 1 && history.topAuthorShare >= BUS_FACTOR_SHARE_MIN && history.commitCount > 1) {
    signals.push({
      id: SIGNAL_ID.busFactor,
      kind: 'heuristic',
      reason: `Single-owner file (bus factor 1): one author made all ${plural(
        history.commitCount,
        'recent commit',
      )}; changes here concentrate knowledge risk.`,
      weight: WEIGHTS.busFactorOne,
      provenance: 'structural',
    });
  }

  // First-time author touching this file.
  if (history.authorIsFirstTimeToucher === true && history.commitCount > 0) {
    signals.push({
      id: SIGNAL_ID.firstTimeAuthor,
      kind: 'heuristic',
      reason: `First change to this file by the PR author (no prior commit here in the last ${history.windowDays} days).`,
      weight: WEIGHTS.firstTimeAuthor,
      provenance: 'structural',
    });
  }

  // Historical revert rate (Meta RADAR proxy).
  if (history.revertCount > 0) {
    const weight = Math.min(WEIGHTS.revertCap, round(history.revertCount * WEIGHTS.revert));
    signals.push({
      id: SIGNAL_ID.revertHistory,
      kind: 'heuristic',
      reason: `This file's changes have been reverted before (${plural(
        history.revertCount,
        'revert',
      )} in the last ${history.windowDays} days; a churn/instability signal).`,
      weight,
      provenance: 'structural',
    });
  }

  return signals;
}

/** Sum of signal weights → the aggregate chunk score. */
function aggregateScore(signals: ReadonlyArray<RankingSignal>): number {
  let score = 0;
  for (const s of signals) score += s.weight ?? 0;
  return round(score);
}

/**
 * Build the deterministic causal/reading order (R5).
 *
 * Ordering key, applied as a stable multi-level sort:
 *   1. score DESC — most important chunks lead the reading order (AE1).
 *   2. within-PR reference weight DESC — a "hub" a chunk many others depend on
 *      reads before its dependents (relatedness/dependency heuristic).
 *   3. commit index ASC — chunks that landed earlier come first among ties,
 *      keeping causal order close to how the work actually unfolded.
 *   4. chunk id ASC — final total tie-break so the order is fully deterministic.
 */
function buildCausalOrder(
  ranked: ReadonlyArray<{ chunk: Chunk; score: number; refWeight: number }>,
  commitIndex: ReadonlyMap<string, number>,
): string[] {
  const withPos = ranked.map((r, i) => ({ ...r, inputIndex: i }));
  withPos.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.refWeight !== a.refWeight) return b.refWeight - a.refWeight;
    const ai = commitIndex.get(a.chunk.id) ?? Number.MAX_SAFE_INTEGER;
    const bi = commitIndex.get(b.chunk.id) ?? Number.MAX_SAFE_INTEGER;
    if (ai !== bi) return ai - bi;
    if (a.chunk.id !== b.chunk.id) return a.chunk.id < b.chunk.id ? -1 : 1;
    return a.inputIndex - b.inputIndex;
  });
  return withPos.map((r) => r.chunk.id);
}

/**
 * U5 entry point — the shared U4↔U5 seam. Implements {@link RankFn} exactly.
 *
 * Attaches explainable `signals` and an aggregate `score` to a shallow copy of
 * each chunk (input chunks are not mutated), and returns the narrative
 * {@link NarrativeSequence}: `commitOrder` passed through from `ctx.commitOrder`;
 * `causalOrder` ordered by score/relatedness (deterministic).
 *
 * @param options optional; `options.codeSearch` is the DEFAULT-OFF code-search
 *   heuristic extension point (KTD3). Absent → ranking uses precise signals plus
 *   the within-PR reference heuristic only.
 */
export const rank: RankFn = (chunks, ctx) => {
  return rankWith(chunks, ctx, {});
};

/**
 * Variant of {@link rank} that also accepts {@link RankOptions} (e.g. the
 * DEFAULT-OFF code-search extension point). `rank` delegates here with no
 * options. Kept as a separate export so U4 can inject the seam via the exact
 * `RankFn` type while advanced callers/tests can opt into the extension point.
 */
export function rankWith(
  chunks: Chunk[],
  ctx: { commitOrder: string[]; commitMessages?: string[]; history?: FileHistory[] },
  options: RankOptions,
): { chunks: Chunk[]; sequence: NarrativeSequence } {
  const codeSearch = options.codeSearch;

  // Index the opt-in per-file history by path once (absent → no history signals).
  const historyByPath = new Map<string, FileHistory>();
  for (const h of ctx.history ?? []) {
    if (!historyByPath.has(h.path)) historyByPath.set(h.path, h);
  }

  // Precompute each chunk's stats + reference haystack once (O(n)).
  const prepared = chunks.map((chunk) => {
    const stats = readChangeStats(chunk);
    return { chunk, stats, haystack: referenceHaystack(chunk, stats) };
  });

  const commitIndex = new Map<string, number>();
  ctx.commitOrder.forEach((id, i) => {
    if (!commitIndex.has(id)) commitIndex.set(id, i);
  });

  // Test↔source pairing index (over all changed paths) + commit-message text,
  // both computed once for the whole PR.
  const pairs = buildPairIndex(prepared.map((p) => p.chunk.path));
  const commitText = ctx.commitMessages?.length
    ? ctx.commitMessages.join('\n').toLowerCase()
    : undefined;

  const rankedChunks: Chunk[] = [];
  const orderingInput: Array<{ chunk: Chunk; score: number; refWeight: number }> = [];

  for (let i = 0; i < prepared.length; i += 1) {
    const { chunk, stats } = prepared[i]!;
    const others = prepared.filter((_, j) => j !== i).map((p) => ({ chunk: p.chunk, haystack: p.haystack }));

    const signals: RankingSignal[] = computePreciseSignals(chunk, stats);

    const pairing = computeTestPairingSignal(chunk, pairs);
    if (pairing) signals.push(pairing);

    const withinPr = computeWithinPrRefSignal(chunk, stats, others);
    if (withinPr) signals.push(withinPr);

    const commitIntent = computeCommitIntentSignal(chunk, stats, commitText);
    if (commitIntent) signals.push(commitIntent);

    const codeSearchSignal = computeCodeSearchSignal(chunk, stats, codeSearch);
    if (codeSearchSignal) signals.push(codeSearchSignal);

    signals.push(...computeHistorySignals(historyByPath.get(chunk.path)));

    const score = aggregateScore(signals);

    // Shallow copy — never mutate the caller's chunk; replace signals/score.
    rankedChunks.push({ ...chunk, signals, score });
    orderingInput.push({ chunk, score, refWeight: withinPr?.weight ?? 0 });
  }

  const causalOrder = buildCausalOrder(orderingInput, commitIndex);
  const commitOrder = [...ctx.commitOrder];

  return { chunks: rankedChunks, sequence: { causalOrder, commitOrder } };
}
