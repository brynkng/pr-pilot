/**
 * U2 (Mode 2) — Authored-intent merge (offscreen enrichment).
 *
 * Given structural chunks (post-segmentation, pre-ranking — see `runAnalysis`
 * step 2/3 in `offscreen/index.ts`) and a parsed intent file (U1), anchors
 * each authored entry to the structural chunk(s) it belongs to and merges it
 * in as `authored` provenance, reusing the existing precedence machinery
 * (`resolveNode`/`resolveField`, `validate.ts`) rather than reinventing it
 * (KTD-M3).
 *
 * Anchoring (KTD-M2): path is the primary key; among same-path chunks, the
 * entry's `lines` are matched against each chunk's TRUE line range —
 * `Chunk.line`/`Chunk.endLine` (1-based new-file lines, derived from the diff
 * hunk headers at segmentation time; see `segment.ts`/`schema.ts`). A chunk
 * without both (e.g. a whole-file fallback chunk for a binary/oversized file
 * with no patch) simply cannot win a line-overlap match; symbol/file-level
 * fallback still applies to it.
 *
 * Never throws: a `path` absent from the diff drops the entry (logged via the
 * returned `issues`); an ambiguous/no match degrades to a file-level decision
 * on the most representative chunk for that path (KTD-M3, KTD-M4).
 */

import { resolveNode } from '../manifest-model/validate.js';
import type { Chunk, DecisionNode } from '../manifest-model/schema.js';
import type { IntentEntry, IntentFile } from '../manifest-model/intent.js';

/** A non-fatal enrichment problem: an entry that could not be matched/merged. */
export interface EnrichIssue {
  /** Dotted path to the offending entry, e.g. `entries[2]`. */
  path: string;
  /** Human-readable reason (never includes secrets — intent files carry none). */
  message: string;
}

/**
 * Chunk fields that remain structural facts regardless of provenance (KTD-M3):
 * authored data may enrich `title`/`summary`/`decision` but must NEVER move a
 * chunk's identity, location, ranking signals, or noise classification.
 */
const STRUCTURAL_FACT_KEYS: ReadonlyArray<keyof Chunk> = [
  'path',
  'previousPath',
  'contentHash',
  'code',
  'line',
  'endLine',
  'changedRanges',
  'status',
  'additions',
  'deletions',
  'changedSymbols',
  'signals',
  'score',
  'noise',
];

/** Escape regex metacharacters in an arbitrary string. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True if `title` contains `symbol` as a whole word (case-insensitive). */
function titleMatchesSymbol(title: string, symbol: string): boolean {
  try {
    return new RegExp(`\\b${escapeRegExp(symbol)}\\b`, 'i').test(title);
  } catch {
    return title.toLowerCase().includes(symbol.toLowerCase());
  }
}

/**
 * True if `symbol` matches this chunk. Prefers the chunk's AST-derived
 * `changedSymbols` (exact, case-insensitive) when present — a precise signal
 * segmentation already computed — and falls back to a whole-word match
 * against the chunk's title for chunks without it (e.g. a whole-file
 * fallback chunk with no AST-derived symbols).
 */
function symbolMatches(chunk: Chunk, symbol: string): boolean {
  if (chunk.changedSymbols && chunk.changedSymbols.length > 0) {
    const lower = symbol.toLowerCase();
    return chunk.changedSymbols.some((s) => s.toLowerCase() === lower);
  }
  return titleMatchesSymbol(chunk.title, symbol);
}

/**
 * Find the single best-matching chunk for an entry within its path's group,
 * by (1) largest line-range overlap against `line`/`endLine`, or (2) an
 * unambiguous symbol match. Returns `undefined` when neither resolves
 * unambiguously (caller then falls back to a file-level attachment).
 */
function matchChunkForEntry(entry: IntentEntry, group: readonly Chunk[]): Chunk | undefined {
  const { lines, symbol } = entry.anchor;

  if (lines) {
    const [a, b] = lines;
    let best: { chunk: Chunk; overlap: number } | undefined;
    for (const chunk of group) {
      if (chunk.line === undefined || chunk.endLine === undefined) continue;
      const overlap = Math.min(b, chunk.endLine) - Math.max(a, chunk.line) + 1;
      if (overlap > 0 && (!best || overlap > best.overlap)) {
        best = { chunk, overlap };
      }
    }
    if (best) return best.chunk;
  }

  if (symbol) {
    const matches = group.filter((c) => symbolMatches(c, symbol));
    if (matches.length === 1) return matches[0]!;
  }

  return undefined;
}

/** A chunk's known line span (`endLine - line`), or `-1` when either is absent. */
function knownSpan(chunk: Chunk): number {
  if (chunk.line === undefined || chunk.endLine === undefined) return -1;
  return chunk.endLine - chunk.line;
}

/** Pick the chunk with the largest known line span as the file-level fallback attachment point. */
function representativeChunk(group: readonly Chunk[]): Chunk {
  let best = group[0]!;
  let bestSpan = knownSpan(best);
  for (const c of group.slice(1)) {
    const span = knownSpan(c);
    if (span > bestSpan) {
      best = c;
      bestSpan = span;
    }
  }
  return best;
}

/**
 * Build the authored `DecisionNode` from an entry's decision content, carried
 * forward over `base` (a PRIOR entry's merge result targeting the same
 * chunk, if any). A field the current entry doesn't specify falls back to
 * `base`'s value rather than being wiped — so a later author-mode-only entry
 * (e.g. just `important`/`note`, no `decision`) never erases an earlier
 * entry's decision on the same anchor (feat/author-mode-annotations U3, AE3).
 */
function buildDecisionNode(entry: IntentEntry, base?: DecisionNode): DecisionNode {
  const decision: DecisionNode = { provenance: 'authored' };
  const confidence = entry.confidence ?? base?.confidence;
  if (confidence !== undefined) decision.confidence = confidence;
  const d = entry.decision;
  const chosen = d?.chosen ?? base?.chosen;
  if (chosen !== undefined) decision.chosen = chosen;
  const alternativesRejected = d?.alternativesRejected ?? base?.alternativesRejected;
  if (alternativesRejected !== undefined) decision.alternativesRejected = alternativesRejected;
  const rationale = d?.rationale ?? base?.rationale;
  if (rationale !== undefined) decision.rationale = rationale;
  const reversibility = d?.reversibility ?? base?.reversibility;
  if (reversibility !== undefined) decision.reversibility = reversibility;
  const blastRadius = d?.blastRadius ?? base?.blastRadius;
  if (blastRadius !== undefined) decision.blastRadius = blastRadius;
  return decision;
}

/**
 * Merge one authored entry onto a target chunk via `resolveNode`, guarding
 * structural facts (KTD-M3). `base` may itself already be an authored merge
 * result of a PRIOR entry targeting the same chunk — later entries win on a
 * precedence tie (recency), matching `resolveField`'s documented behavior.
 */
function mergeEntryOntoChunk(base: Chunk, entry: IntentEntry): Chunk {
  const authoredCandidate: Chunk = {
    ...base,
    provenance: 'authored',
    decision: buildDecisionNode(entry, base.decision),
  };
  if (entry.title !== undefined) authoredCandidate.title = entry.title;
  if (entry.summary !== undefined) authoredCandidate.summary = entry.summary;
  if (entry.confidence !== undefined) authoredCandidate.confidence = entry.confidence;
  // Author-mode annotations (feat/author-mode-annotations U3): `important`/
  // `note` are NOT in STRUCTURAL_FACT_KEYS, so they merge cleanly onto the
  // chunk. Their *effect* (pin above the safe stop, override noise demotion)
  // is applied downstream by budget.ts/model.ts — never here.
  if (entry.important !== undefined) authoredCandidate.important = entry.important;
  if (entry.note !== undefined) authoredCandidate.note = entry.note;

  return resolveNode<Chunk>([base, authoredCandidate], STRUCTURAL_FACT_KEYS) ?? base;
}

/**
 * Anchor + merge every entry in `intent` onto `chunks`, returning both the
 * resulting chunks and any non-fatal issues (dropped entries). Pure; never
 * throws. Deterministic: iterates `intent.entries` in order, and chunk
 * grouping/sorting is stable.
 */
export function enrichWithIntentDetailed(
  chunks: readonly Chunk[],
  intent: IntentFile | undefined,
): { chunks: Chunk[]; issues: EnrichIssue[] } {
  if (!intent || intent.entries.length === 0) {
    return { chunks: chunks as Chunk[], issues: [] };
  }

  const byPath = new Map<string, Chunk[]>();
  for (const c of chunks) {
    const arr = byPath.get(c.path);
    if (arr) arr.push(c);
    else byPath.set(c.path, [c]);
  }

  const issues: EnrichIssue[] = [];
  // Tracks the latest merged chunk per chunk id, so multiple entries can
  // target the same chunk (later entry wins, per resolveField recency).
  const mergedById = new Map<string, Chunk>();

  intent.entries.forEach((entry, i) => {
    const group = byPath.get(entry.anchor.path);
    if (!group || group.length === 0) {
      issues.push({
        path: `entries[${i}]`,
        message: `anchor path "${entry.anchor.path}" is not present in this PR's diff; entry dropped`,
      });
      return;
    }

    const target = matchChunkForEntry(entry, group) ?? representativeChunk(group);
    const base = mergedById.get(target.id) ?? target;
    mergedById.set(target.id, mergeEntryOntoChunk(base, entry));
  });

  const result = chunks.map((c) => mergedById.get(c.id) ?? c);
  return { chunks: result, issues };
}

/**
 * Anchor + merge every entry in `intent` onto `chunks` (KTD-M2, KTD-M3). Pure
 * convenience wrapper over {@link enrichWithIntentDetailed} that drops the
 * issue list, matching the plan's `enrichWithIntent(chunks, intent): Chunk[]`
 * signature for direct use in `runAnalysis` (U3).
 */
export function enrichWithIntent(chunks: readonly Chunk[], intent: IntentFile | undefined): Chunk[] {
  return enrichWithIntentDetailed(chunks, intent).chunks;
}
