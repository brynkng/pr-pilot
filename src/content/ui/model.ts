/**
 * U6 — Reader model (pure, DOM-free view logic over the narrative manifest).
 *
 * This module holds the *reasoning* of the Reader UI so it can be unit-tested
 * without any DOM: how the one ranked sequence is partitioned into the main
 * reading flow vs. collapsed noise (R9), how the two orderings drive the walk
 * (R5), how "next/prev" and "skip-to-next-important" traverse it (R10), and how
 * a chunk's "why" is assembled for the why-panel (R11, KTD3). The controller
 * (`reader.ts`) owns mutable navigation state and the DOM; it defers every
 * decision to the pure functions here.
 *
 * Provenance (R3, KTD8): v1 manifests emit only `structural`, but nothing here
 * hardcodes that — {@link provenanceLabel} maps all three rungs, so the same
 * code renders Authored/Inferred content the moment a later phase supplies it.
 *
 * SECURITY: this module produces only *structured data* and never touches the
 * DOM. Every PR-derived string (path, title, summary, signal/noise reason) is
 * carried verbatim and rendered exclusively via `textContent` in `view.ts`
 * (KTD, plan §U6) — PR content is attacker-controlled.
 */

import type {
  Chunk,
  NarrativeManifest,
  Provenance,
  RankingSignal,
} from '../../manifest-model/schema.js';

/** The two orderings the Reader can walk (R5). */
export type OrderMode = 'causal' | 'commit';

/**
 * A chunk paired with its resolved role in the reading experience. `main`
 * chunks form the linear walk and the skip target set; `noise` chunks are
 * collapsed below the flow and only reached by explicit expansion (R9).
 */
export interface ClassifiedChunk {
  readonly chunk: Chunk;
  /** `true` when the chunk carries a `noise` classification (demoted, R9). */
  readonly isNoise: boolean;
}

/**
 * The manifest projected into the two lists the Reader renders: the ordered
 * main flow (walkable) and the collapsed noise pile (expandable). Both respect
 * the currently-selected {@link OrderMode}; noise keeps a stable order too so
 * the pile does not reshuffle when the main order toggles.
 */
export interface ReaderProjection {
  /** Ordered, walkable chunks (noise removed), in the active order. */
  readonly main: ClassifiedChunk[];
  /** Collapsed noise chunks, in a stable order (not part of the walk). */
  readonly noise: ClassifiedChunk[];
}

/** Human-readable label for a provenance rung (R3; renders on every element). */
export function provenanceLabel(provenance: Provenance): string {
  switch (provenance) {
    case 'authored':
      return 'Authored';
    case 'inferred-retroactive':
      return 'Inferred';
    case 'structural':
      return 'Structural';
    default: {
      // Exhaustiveness guard: a future rung must be handled explicitly rather
      // than silently mislabeled. Falls back to the raw tag as inert text.
      const exhaustive: never = provenance;
      return String(exhaustive);
    }
  }
}

/** Index chunks by id for O(1) lookup while resolving an order list. */
function indexById(chunks: readonly Chunk[]): Map<string, Chunk> {
  const map = new Map<string, Chunk>();
  for (const c of chunks) map.set(c.id, c);
  return map;
}

/** The id list for a given order mode, read off the manifest sequence (R5). */
export function orderIds(manifest: NarrativeManifest, mode: OrderMode): readonly string[] {
  return mode === 'commit' ? manifest.sequence.commitOrder : manifest.sequence.causalOrder;
}

/**
 * Project the manifest into main + noise lists for a given order (R5, R9).
 *
 * Resolution rules (defensive against malformed/partial sequences — the Reader
 * must never crash on attacker-shaped input):
 *  - Walk the order list; for each id resolve the chunk and bucket it by whether
 *    it carries a `noise` classification. Unknown ids in the order list are
 *    skipped (they reference no chunk).
 *  - Any chunk NOT named by the order list is appended afterwards in manifest
 *    (insertion) order, so every chunk is always reachable even if the sequence
 *    is incomplete.
 *  - Noise chunks are always collected in manifest order (stable), regardless of
 *    where they appeared in the order list, so the collapsed pile is stable
 *    across an order toggle.
 *
 * Author-mode annotations (feat/author-mode-annotations U6, R8, AE2): a chunk
 * with `important === true` is forced into `main` even when it carries a
 * `noise` classification (excluded from the `noise` pile entirely), and
 * important chunks are stable-sorted ahead of the rest WITHIN `main` —
 * preserving relative order inside each group (important-first, then the
 * existing causal/commit-derived order among the remainder unchanged).
 */
export function projectManifest(manifest: NarrativeManifest, mode: OrderMode): ReaderProjection {
  const byId = indexById(manifest.chunks);
  const seen = new Set<string>();

  const main: ClassifiedChunk[] = [];
  // Resolve the ordered ids into main-flow chunks. An important chunk joins
  // main even if classified noise (R8); a non-important noise chunk is still
  // excluded here (collected into the noise pile below).
  for (const id of orderIds(manifest, mode)) {
    if (seen.has(id)) continue;
    const chunk = byId.get(id);
    if (!chunk) continue; // dangling id → skip
    seen.add(id);
    if (!chunk.noise || chunk.important === true) main.push({ chunk, isNoise: false });
  }
  // Append any chunk the order list omitted, in manifest order (same rule).
  for (const chunk of manifest.chunks) {
    if (seen.has(chunk.id)) continue;
    seen.add(chunk.id);
    if (!chunk.noise || chunk.important === true) main.push({ chunk, isNoise: false });
  }

  // Noise pile: every noise chunk NOT marked important, in manifest order
  // (stable across toggles). An important+noise chunk is excluded here — it
  // lives only in `main` (R8: importance overrides noise demotion).
  const noise: ClassifiedChunk[] = [];
  for (const chunk of manifest.chunks) {
    if (chunk.noise && chunk.important !== true) noise.push({ chunk, isNoise: true });
  }

  // Important-first ordering (R7 ordering half): stable partition so
  // important chunks sort ahead of the rest while preserving each group's
  // relative order (the causal/commit-derived order among non-important
  // chunks is untouched).
  const important = main.filter((e) => e.chunk.important === true);
  const rest = main.filter((e) => e.chunk.important !== true);
  const orderedMain = important.length > 0 ? [...important, ...rest] : main;

  return { main: orderedMain, noise };
}

/** A chunk's aggregate score, treating an absent score as `-Infinity` so */
/** unranked chunks never win the "most important" selection. */
function scoreOf(chunk: Chunk): number {
  return typeof chunk.score === 'number' ? chunk.score : Number.NEGATIVE_INFINITY;
}

/**
 * Clamp an index into a list's valid range, or return `-1` for an empty list.
 * Used so navigation never lands out of bounds on a one/zero-chunk PR.
 */
export function clampIndex(index: number, length: number): number {
  if (length <= 0) return -1;
  if (index < 0) return 0;
  if (index >= length) return length - 1;
  return index;
}

/** Next index in the linear walk (R10), clamped at the last chunk. */
export function nextIndex(current: number, length: number): number {
  return clampIndex(current + 1, length);
}

/** Previous index in the linear walk (R10), clamped at the first chunk. */
export function prevIndex(current: number, length: number): number {
  return clampIndex(current - 1, length);
}

/**
 * Skip-to-next-important target (R10): the highest-`score` chunk in the main
 * flow that has NOT been reviewed yet, searched *after* the current position
 * first, then wrapping to the whole list. Noise is already excluded from
 * `main`, so the skip never lands on demoted churn.
 *
 * Selection detail: among candidates we pick the one with the greatest score;
 * ties break toward the earliest position in the current order (stable, matches
 * the ranker's own deterministic ordering). Returns the current index when no
 * unreviewed candidate exists (nothing left to jump to).
 *
 * @param main       the ordered main-flow chunks (already noise-free).
 * @param current    the current index into `main` (may be -1 when nothing is selected).
 * @param isReviewed predicate: has this chunk id already been reviewed?
 */
export function skipToImportantIndex(
  main: readonly ClassifiedChunk[],
  current: number,
  isReviewed: (chunkId: string) => boolean,
): number {
  if (main.length === 0) return -1;

  // Candidate indices: unreviewed chunks other than the current one. We search
  // the whole list (wrapping) but prefer positions strictly after `current` by
  // ordering the scan to start just past it.
  const order: number[] = [];
  for (let offset = 1; offset <= main.length; offset += 1) {
    const idx = (Math.max(current, -1) + offset) % main.length;
    order.push(idx);
  }

  let best = -1;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const idx of order) {
    const entry = main[idx];
    if (!entry) continue;
    if (isReviewed(entry.chunk.id)) continue;
    const s = scoreOf(entry.chunk);
    // Strictly-greater keeps the FIRST-encountered (earliest in scan) chunk on
    // ties, which — because the scan starts after `current` — biases toward the
    // next chunk forward, matching "skip to the NEXT important thing".
    if (s > bestScore) {
      bestScore = s;
      best = idx;
    }
  }

  return best === -1 ? clampIndex(current, main.length) : best;
}

/** A single "why" row: one ranking signal, ready for the why-panel (R11). */
export interface WhyReason {
  readonly id: string;
  /** `precise` vs `heuristic` — never presented as the other (KTD3). */
  readonly kind: RankingSignal['kind'];
  /** Plain-text explanation (rendered via textContent). */
  readonly reason: string;
  readonly provenance: Provenance;
}

/** The assembled "why" for a chunk: its place in the sequence + its signals. */
export interface WhyModel {
  /** 1-based position of the chunk in the current main-flow walk. */
  readonly position: number;
  /** Total number of chunks in the main-flow walk. */
  readonly total: number;
  /** The chunk's aggregate score, if the ranker attached one. */
  readonly score: number | undefined;
  /** Provenance of the chunk itself (R3). */
  readonly provenance: Provenance;
  /** One row per ranking signal, in manifest order (KTD3). */
  readonly reasons: readonly WhyReason[];
  /**
   * Whether the "why" is structural. v1 is always structural; the flag lets the
   * view present the framing honestly ("why (structural)") without hardcoding
   * the string when a later phase supplies authored/inferred reasons.
   */
  readonly structuralOnly: boolean;
}

/**
 * Build the why-panel view-model for the chunk at `position` (1-based) of a
 * walk of `total` chunks (R11). Each signal becomes a {@link WhyReason} carrying
 * its precise/heuristic label (KTD3). `structuralOnly` is true when every source
 * (the chunk and all its signals) is `structural` — the v1 case — so the view
 * can frame the "why" as structural without assuming it always is.
 */
export function buildWhy(chunk: Chunk, position: number, total: number): WhyModel {
  const reasons: WhyReason[] = chunk.signals.map((s) => ({
    id: s.id,
    kind: s.kind,
    reason: s.reason,
    provenance: s.provenance,
  }));
  const structuralOnly =
    chunk.provenance === 'structural' && reasons.every((r) => r.provenance === 'structural');
  return {
    position,
    total,
    score: chunk.score,
    provenance: chunk.provenance,
    reasons,
    structuralOnly,
  };
}
