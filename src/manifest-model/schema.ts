/**
 * U1 — Narrative manifest model (the seam).
 *
 * The narrative manifest is the single versioned contract between analysis
 * (service worker + offscreen document) and the Reader UI (content script).
 * Later phases (AI authoring, retroactive AI, Intent Ledger) populate the same
 * fields without reshaping the Reader (KTD8).
 *
 * Design invariants (KTD8):
 *  - Every semantically-meaningful element carries a `provenance` tag.
 *  - Provenance is one of `structural | inferred-retroactive | authored`.
 *    v1 emits ONLY `structural`, but the types accommodate all three.
 *  - Precedence for conflicting values on the same node:
 *      authored > inferred-retroactive > structural   (semantic fields)
 *    while structural facts remain authoritative for structural signals.
 *  - Inferred/authored content may carry an optional `confidence` in [0, 1].
 *  - Validation tolerates unknown enrichment fields (forward-compat).
 */

/**
 * Schema version of the narrative manifest contract.
 *
 * Bump the MAJOR component on a breaking change to required fields or to the
 * precedence rule. Additive, backward-compatible enrichment (new optional
 * fields) does NOT require a bump — validation tolerates unknown fields.
 */
export const MANIFEST_SCHEMA_VERSION = 1 as const;

/** The literal type of the current schema version. */
export type ManifestSchemaVersion = typeof MANIFEST_SCHEMA_VERSION;

/**
 * Provenance of a manifest element (KTD8).
 *
 * - `structural`          — computed from structural facts (GitHub API status,
 *                           AST segmentation, path patterns). Authoritative for
 *                           structural signals. The only rung v1 emits.
 * - `inferred-retroactive`— derived after the fact by an AI pass over an
 *                           already-merged/authored-less PR (later phase).
 * - `authored`            — explicitly recorded by a human or an authoring
 *                           agent at PR creation time (later phase).
 */
export type Provenance = 'structural' | 'inferred-retroactive' | 'authored';

/** Enumerated provenance values, in ascending precedence order. */
export const PROVENANCE_VALUES: readonly Provenance[] = [
  'structural',
  'inferred-retroactive',
  'authored',
] as const;

/**
 * Precedence rank of each provenance rung for SEMANTIC fields.
 * Higher wins. `authored (2) > inferred-retroactive (1) > structural (0)`.
 * Structural facts remain authoritative for structural signals regardless
 * of this ordering (see `resolveNode` in validate.ts).
 */
export const PROVENANCE_PRECEDENCE: Readonly<Record<Provenance, number>> = {
  structural: 0,
  'inferred-retroactive': 1,
  authored: 2,
} as const;

/**
 * A confidence score in the closed interval [0, 1] attached to inferred or
 * authored content. Optional everywhere; structural content omits it (a
 * structural fact is certain by construction).
 */
export type Confidence = number;

/** Whether a ranking signal is a precise fact or a labeled heuristic (KTD3). */
export type SignalKind = 'precise' | 'heuristic';

/**
 * A single explainable ranking signal contributing to a chunk's importance.
 * Carries a human-readable `reason` and a `kind` label so the UI never
 * presents a heuristic as precise (KTD3, Sourcegraph precise-vs-search-based).
 */
export interface RankingSignal {
  /** Stable identifier for the signal source, e.g. `auth-path`, `additions`. */
  id: string;
  /** `precise` (computable fact) vs `heuristic` (labeled inference). */
  kind: SignalKind;
  /** Plain-text, human-readable explanation. Rendered via textContent (U6). */
  reason: string;
  /**
   * The signal's contribution to the chunk score. Interpretation is left to
   * the ranker (U5); the model only carries it. Optional so a purely
   * qualitative reason can be attached without a numeric weight.
   */
  weight?: number;
  /** Provenance of this signal. Structural signals are authoritative facts. */
  provenance: Provenance;
  /** Optional confidence for inferred/authored signals; omit for structural. */
  confidence?: Confidence;
}

/** How a chunk was demoted below the noise floor, with a reason (R9, U4). */
export type NoiseKind = 'rename' | 'generated' | 'format' | 'whitespace';

/** Records why a chunk was classified as mechanical noise. */
export interface NoiseClassification {
  kind: NoiseKind;
  /** Plain-text reason the chunk was demoted. Rendered via textContent (U6). */
  reason: string;
  /** Provenance of the classification (structural in v1). */
  provenance: Provenance;
  /** Optional confidence for inferred/authored classifications. */
  confidence?: Confidence;
}

/**
 * A single alternative that was considered and rejected for a decision.
 */
export interface RejectedAlternative {
  /** Plain-text description of the rejected alternative. */
  description: string;
  /** Optional plain-text reason it was rejected. */
  reason?: string;
}

/**
 * A decision-node container (R6, KTD8). In v1 the semantic fields are optional
 * and typically empty (structurally-populated only); later phases fill
 * `chosen`, `alternativesRejected`, `rationale`, etc. with `authored` or
 * `inferred-retroactive` provenance. The container always exists so the Reader
 * renders the same shape across provenance rungs (AE5).
 */
export interface DecisionNode {
  /** The chosen approach. Optional/empty in v1. */
  chosen?: string;
  /** Alternatives considered and rejected. Optional/empty in v1. */
  alternativesRejected?: RejectedAlternative[];
  /** Why the choice was made. Optional. */
  rationale?: string;
  /** How reversible the decision is (plain text, e.g. "one-way door"). */
  reversibility?: string;
  /** Plain-text description of the blast radius / scope of impact. */
  blastRadius?: string;
  /** Provenance of this decision node's semantic content. */
  provenance: Provenance;
  /** Optional confidence for inferred/authored decision content. */
  confidence?: Confidence;
}

/**
 * A logical chunk of the PR — the unit of the narrative, ranking, navigation,
 * and review verdicts. Segmentation is produced by U4; ranking by U5.
 */
export interface Chunk {
  /** Stable identifier for the chunk within the manifest. */
  id: string;
  /**
   * Content hash anchoring review state across rebases/force-pushes (KTD5).
   * Granularity/normalization is an Open Question resolved in U8; the model
   * only carries the resulting string.
   */
  contentHash: string;
  /** Primary file path this chunk belongs to (repo-relative). */
  path: string;
  /** Prior path when the file was renamed; carried from GitHub previous_filename. */
  previousPath?: string;
  /** Short, human-readable title for the chunk. Rendered via textContent. */
  title: string;
  /** Optional longer summary. Plain text; rendered via textContent. */
  summary?: string;
  /** Ranking signals contributing to importance, each labeled precise/heuristic. */
  signals: RankingSignal[];
  /**
   * Aggregate importance score produced by the ranker (U5). Higher = more
   * important. Optional so a chunk can exist pre-ranking (e.g. during segmentation).
   */
  score?: number;
  /** If demoted as mechanical noise, why. Absent for substantive chunks. */
  noise?: NoiseClassification;
  /** Optional decision-node container for this chunk (R6). */
  decision?: DecisionNode;
  /** Provenance of this chunk's semantic content (structural in v1). */
  provenance: Provenance;
  /** Optional confidence for inferred/authored chunk content. */
  confidence?: Confidence;
}

/**
 * The two orderings the Reader can present (R5): the order commits landed vs a
 * causal/dependency-driven reading order. Each is an ordered list of chunk ids.
 */
export interface NarrativeSequence {
  /** Ordered chunk ids in causal/dependency reading order. The default view. */
  causalOrder: string[];
  /** Ordered chunk ids in commit order (as the PR's commits landed). */
  commitOrder: string[];
}

/** The three review verdicts a reviewer can assign (R14). */
export type ReviewVerdictKind = 'approve' | 'request-changes' | 'comment';

/**
 * A recorded review verdict. Maps to a GitHub review `event` + optional inline
 * comment at submit time (U7). Anchored to a chunk by id; the content hash lets
 * verdicts survive force-push (U8).
 */
export interface ReviewVerdict {
  /** The chunk this verdict applies to. */
  chunkId: string;
  /** The content hash of the chunk at the time the verdict was recorded (KTD5). */
  chunkContentHash: string;
  /** The verdict itself. */
  kind: ReviewVerdictKind;
  /** Optional reviewer note. Plain text. */
  note?: string;
}

/**
 * The narrative manifest root — the single versioned seam (KTD8).
 */
export interface NarrativeManifest {
  /** Schema version. Present and validated on every manifest. */
  schemaVersion: ManifestSchemaVersion;
  /** Identity of the PR this manifest describes. */
  pr: PullRequestRef;
  /** All chunks, keyed by insertion; ordering lives in `sequence`. */
  chunks: Chunk[];
  /** The narrative orderings over `chunks`. */
  sequence: NarrativeSequence;
  /** Review verdicts recorded so far. Empty on a freshly-built manifest. */
  verdicts: ReviewVerdict[];
}

/** Minimal identity of the PR a manifest describes. */
export interface PullRequestRef {
  owner: string;
  repo: string;
  /** PR number. */
  number: number;
  /** HEAD commit sha the manifest was built against (pinned for submit, U7). */
  headSha: string;
}

/**
 * A field name on a node whose value may be populated by multiple provenance
 * rungs, used by the precedence resolver in validate.ts. A "candidate" pairs a
 * value with the provenance and optional confidence that produced it.
 */
export interface ProvenanceCandidate<T> {
  value: T;
  provenance: Provenance;
  confidence?: Confidence;
}
