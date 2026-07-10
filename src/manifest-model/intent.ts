/**
 * U1 (Mode 2) — Intent-file contract.
 *
 * The versioned `docs/intent/<head-branch-slug>.json` format: the single seam
 * shared by the author-time skill (writer, U4) and the extension (reader, U3).
 * It maps directly onto `schema.ts`'s `DecisionNode`/`RejectedAlternative` so
 * the offscreen merge (U2) can lift an entry's `decision` straight onto a
 * chunk's `DecisionNode` without redefining shape.
 *
 * Design invariants (KTD-M1, KTD-M2):
 *  - Keyed by HEAD BRANCH, not PR number — the skill runs before the PR
 *    exists. `branchToSlug` derives the filename slug both sides use.
 *  - Anchoring is path + optional symbol/line-range (KTD-M2), snapshot-pinned
 *    via `capturedAgainst.baseSha`/`headSha` — never live HEAD.
 *  - Validation tolerates unknown fields at every level (forward-compat, same
 *    posture as the manifest's `validateManifest`).
 */

import type { RejectedAlternative } from './schema.js';

/** Schema version of the intent-file contract. Bump on a breaking shape change. */
export const INTENT_SCHEMA_VERSION = 1 as const;

/** The literal type of the current intent schema version. */
export type IntentSchemaVersion = typeof INTENT_SCHEMA_VERSION;

/**
 * The snapshot the intent file was authored against (KTD-M2). Anchoring and
 * later replay are always relative to this frozen snapshot, never live HEAD.
 */
export interface IntentCapturedAgainst {
  owner: string;
  repo: string;
  /** The PR's base sha at authoring time. */
  baseSha: string;
  /** The PR's head sha at authoring time (pinned; entries anchor against this). */
  headSha: string;
  /** The head branch name, informational (the slug is derived from it for filing). */
  headBranch?: string;
}

/**
 * Where an authored decision anchors in the diff (KTD-M2). `path` is always
 * required; `symbol`/`lines` narrow the anchor and degrade gracefully when
 * segmentation drifts (symbol as a tiebreaker, file-level as the last resort).
 */
export interface IntentAnchor {
  /** Repo-relative path, matched against the structural chunk's `path`. */
  path: string;
  /** Best-effort symbol/declaration name at the anchor (tiebreaker/degradation aid). */
  symbol?: string;
  /** Inclusive `[start, end]` line range in the file at `capturedAgainst.headSha`. */
  lines?: [number, number];
}

/**
 * The decision content an entry carries, shaped to map directly onto
 * `schema.ts`'s `DecisionNode` semantic fields (provenance/confidence are
 * added by the merge, not carried in the file).
 */
export interface IntentDecision {
  /** The chosen approach. */
  chosen?: string;
  /** Alternatives considered and rejected. */
  alternativesRejected?: RejectedAlternative[];
  /** Why the choice was made. */
  rationale?: string;
  /** How reversible the decision is. */
  reversibility?: string;
  /** Plain-text blast radius / scope of impact. */
  blastRadius?: string;
}

/** One authored decision entry in an intent file. */
export interface IntentEntry {
  /** Where this entry anchors (KTD-M2). */
  anchor: IntentAnchor;
  /** Optional semantic override for the chunk's title. */
  title?: string;
  /** Optional semantic override for the chunk's summary. */
  summary?: string;
  /** The authored decision content, mapped onto `DecisionNode` at merge time. */
  decision?: IntentDecision;
  /** Author/skill confidence in this entry, in [0, 1]. */
  confidence?: number;
  /** Informational plan implementation-unit id (e.g. "U3"), NOT used for anchoring. */
  unit?: string;
  /**
   * Author-mode annotations (feat/author-mode-annotations U1): distinct from
   * `decision` — freeform judgment the structural ranker can't infer, not a
   * chosen/rationale/alternatives scaffold. `important` pins the chunk above
   * the safe stop and overrides noise demotion; `note` is freeform prose
   * rendered beside the chunk's code. Both carry `authored` provenance at
   * merge time via the chunk's existing `provenance` field (no separate
   * per-field provenance struct, consistent with how `decision` works today).
   */
  important?: boolean;
  /** Freeform chunk-level note, distinct from `decision`. See `important` above. */
  note?: string;
}

/**
 * The intent-file root — the versioned contract committed to
 * `docs/intent/<branch-slug>.json` (KTD-M1).
 */
export interface IntentFile {
  /** Schema version. Present and validated on every intent file. */
  schemaVersion: IntentSchemaVersion;
  /** The snapshot this file was authored against. */
  capturedAgainst: IntentCapturedAgainst;
  /** The authored entries, in no particular required order. */
  entries: IntentEntry[];
  /**
   * Optional whole-PR freeform note (feat/author-mode-annotations U1/R2),
   * carried onto `NarrativeManifest.note` at assembly time (U4) and rendered
   * as a banner at the top of the reader (U8), distinct from the re-entry
   * recap. Authored provenance is implicit (the intent file is always
   * author-written); there is no per-field provenance struct.
   */
  note?: string;
}

/**
 * Derive the filename slug for a head branch (KTD-M1): lowercased,
 * non-alphanumeric runs collapsed to a single `-`, leading/trailing `-`
 * trimmed. E.g. `feat/narrative-mode2-intent` -> `feat-narrative-mode2-intent`.
 * Both the authoring skill (writer) and the extension (reader) derive the
 * SAME slug from the SAME branch name, so this is the only place it lives.
 */
export function branchToSlug(branch: string): string {
  return branch
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** The repo-relative path of the intent file for a given head branch (KTD-M1). */
export function intentFilePath(branch: string): string {
  return `docs/intent/${branchToSlug(branch)}.json`;
}
