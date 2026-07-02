/**
 * U7 — Unified-diff hunk parser (anchor-constraint source, KTD6).
 *
 * The GitHub Reviews API rejects an inline comment whose `line`/`side` falls
 * OUTSIDE a diff hunk with a 422 — and because all comments batch into ONE
 * review POST, a single bad anchor 422s the *entire* review (KTD6, U7 Open
 * Question). This module is the source of truth for which lines are anchorable:
 * it parses a per-file unified-diff `patch` (as GitHub returns it on each
 * `RawPrFile`) into the exact set of `{ line, side }` positions the API accepts.
 *
 * Mapping (unified-diff → Reviews API `line`/`side`):
 *  - a hunk header `@@ -oldStart,oldCount +newStart,newCount @@` seeds the two
 *    running line counters;
 *  - a ` ` context line is anchorable on the RIGHT (its NEW-side line number)
 *    and advances both counters;
 *  - a `+` added line is anchorable on the RIGHT (its NEW-side line) and
 *    advances only the new counter;
 *  - a `-` deleted line is anchorable on the LEFT (its OLD-side line) and
 *    advances only the old counter;
 *  - `\ No newline at end of file` and the file/hunk metadata lines are not
 *    themselves anchorable.
 *
 * The parser is intentionally pure and dependency-free: `patch` text in →
 * anchorable positions out. It tolerates the `patch` GitHub actually emits
 * (a bare per-file hunk list, no `diff --git`/`+++`/`---` preamble) as well as
 * a fuller unified diff, and it never throws on malformed input — it simply
 * yields whatever positions it could parse (a caller that finds none falls back
 * to a whole-file `subject_type: file` comment, U7/reviews.ts).
 */

/** A diff side, matching the Reviews API `side` values. RIGHT = new, LEFT = old. */
export type DiffSide = 'LEFT' | 'RIGHT';

/** A single anchorable position: a diff-hunk line and the side it lives on. */
export interface AnchorPosition {
  /** 1-based line number on `side` (NEW-side for RIGHT, OLD-side for LEFT). */
  line: number;
  /** Which diff side `line` refers to. */
  side: DiffSide;
}

/**
 * Parse one hunk header, returning the seeded old/new starting line numbers.
 * Accepts both `@@ -a,b +c,d @@` and the count-less `@@ -a +c @@` forms (a hunk
 * of a single line omits `,count`). Returns `undefined` for a non-header line.
 */
function parseHunkHeader(line: string): { oldStart: number; newStart: number } | undefined {
  // `@@ -oldStart[,oldCount] +newStart[,newCount] @@ [section]`
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
  if (!match) return undefined;
  const oldStart = Number(match[1]);
  const newStart = Number(match[2]);
  if (!Number.isFinite(oldStart) || !Number.isFinite(newStart)) return undefined;
  return { oldStart, newStart };
}

/**
 * Compute every anchorable `{ line, side }` position inside the hunks of a
 * single file's unified-diff `patch`.
 *
 * RIGHT positions cover added (`+`) and context (` `) lines (their new-side line
 * numbers); LEFT positions cover deleted (`-`) lines (their old-side line
 * numbers). Positions are returned in the order they appear in the patch.
 *
 * An empty/omitted `patch` (binary or oversized file — GitHub omits it) yields
 * an empty array, which the caller treats as "no anchorable line → file-level".
 */
export function anchorablePositions(patch: string | undefined): AnchorPosition[] {
  if (!patch) return [];
  const positions: AnchorPosition[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const raw of patch.split('\n')) {
    const header = parseHunkHeader(raw);
    if (header) {
      oldLine = header.oldStart;
      newLine = header.newStart;
      inHunk = true;
      continue;
    }
    if (!inHunk) continue; // preamble (diff --git / index / --- / +++) — skip

    // The first character classifies the line within the hunk body.
    const marker = raw.length > 0 ? raw[0] : ' ';
    switch (marker) {
      case '+':
        // Added line → anchorable on the NEW side (RIGHT).
        positions.push({ line: newLine, side: 'RIGHT' });
        newLine += 1;
        break;
      case '-':
        // Deleted line → anchorable on the OLD side (LEFT).
        positions.push({ line: oldLine, side: 'LEFT' });
        oldLine += 1;
        break;
      case '\\':
        // `\ No newline at end of file` — metadata, not an anchorable line.
        break;
      case ' ':
      default:
        // Context line (or a bare empty line inside the hunk = an empty context
        // line) → anchorable on the NEW side (RIGHT); advances both counters.
        positions.push({ line: newLine, side: 'RIGHT' });
        oldLine += 1;
        newLine += 1;
        break;
    }
  }

  return positions;
}

/**
 * The first anchorable position of a file's `patch`, preferring an ADDED/context
 * line on the RIGHT (what a reviewer expects to comment on) and falling back to
 * the first LEFT (deleted-only hunk, e.g. a pure removal) when the file has no
 * right-side line. Returns `undefined` when the file has no anchorable hunk line
 * at all (binary/oversized/omitted patch), signalling the caller to fall back to
 * a whole-file `subject_type: file` comment (KTD6).
 *
 * v1 anchoring granularity is deliberately coarse: the U1 `Chunk` carries no
 * line range, so a chunk's comment anchors to its FILE's first hunk line (see
 * reviews.ts and the U7 report note). This helper encapsulates that choice so a
 * later follow-up (Chunk line ranges) can refine it in one place.
 */
export function firstAnchorForFile(patch: string | undefined): AnchorPosition | undefined {
  const positions = anchorablePositions(patch);
  if (positions.length === 0) return undefined;
  const right = positions.find((p) => p.side === 'RIGHT');
  return right ?? positions[0];
}
