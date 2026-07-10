/**
 * U4 — Structural segmentation (offscreen).
 *
 * Segments a PR's changed files into logical `Chunk`s (R4), tagging structural
 * provenance. No scores yet — ranking is U5.
 *
 * Strategy (KTD4):
 *  - For files in the bounded language set (js/ts/tsx/jsx/json), parse the
 *    post-change content with `@ast-grep/wasm` (tree-sitter) and segment by
 *    top-level structural unit (imports grouped, then each declaration).
 *  - For every other file — unsupported language, binary, or a file GitHub
 *    returned without a `patch` — fall back to a single whole-file text chunk.
 *    Never crash on unparseable input.
 *
 * Content hashing (Open Question directional lean, KTD5): a chunk's
 * `contentHash` is computed over the chunk's own RAW post-change bytes (the
 * text the reviewer reads), NOT the AST-normalized form. AST normalization is
 * reserved for noise classification (`noise.ts`) only; using it for the
 * verdict-carry hash would let a semantically-meaningful edit hash identically
 * and silently carry a stale approval forward.
 */

import {
  initAstGrep,
  initializeTreeSitter,
  parse,
  registerDynamicLanguage,
  type SgNode,
} from './astgrep.js';
import type { Chunk } from '../manifest-model/schema.js';
import type {
  AnalysisFile,
  GrammarLoader,
  GrammarSource,
  SupportedLanguage,
} from './types.js';

/** Options controlling segmentation, notably how grammars are loaded. */
export interface SegmentOptions {
  /**
   * Supplies the tree-sitter grammars to register. Called once; results are
   * registered with ast-grep. If omitted, structural parsing is skipped and
   * every file degrades to a text chunk (still correct, just coarser).
   */
  grammarLoader?: GrammarLoader;
}

/** The reconstructed content of a file plus whether it came from a real patch. */
interface FileContent {
  /** The post-change ("new side") text reconstructed from the unified diff. */
  text: string;
  /** True when reconstructed from a real `patch`; false for a whole-file stub. */
  fromPatch: boolean;
  /**
   * Parallel to `text` split by '\n': the TRUE 1-based new-file line number of
   * each reconstructed line, derived from the hunk headers. Lets a chunk carry
   * its real file line so the Reader can point the page at it (U11). Empty when
   * `fromPatch` is false.
   */
  lineMap: number[];
  /**
   * Parallel to `text` split by '\n': `true` when that reconstructed line was an
   * ADDED (`+`) line in the diff, `false` for a context line. Lets a chunk count
   * its own additions so per-chunk change size differs within a file. Empty when
   * `fromPatch` is false.
   */
  addedMask: boolean[];
  /**
   * Parallel to `text` split by '\n': the number of REMOVED (`-`) lines that
   * appeared immediately before this reconstructed line in the diff. Summed over
   * a chunk's span, it gives that chunk's deletion count. Empty when `fromPatch`
   * is false.
   */
  deletionsAt: number[];
}

/** A segment carved out of a file, before it becomes a `Chunk`. */
interface Segment {
  /** Plain-text title, e.g. `Imports` or `function foo`. */
  title: string;
  /** The raw text of this segment (used for the content hash). */
  text: string;
  /** 0-based start line within the file, for stable id derivation. */
  startLine: number;
  /** TRUE 1-based new-file line number of the segment's first line (if known). */
  newLine?: number;
  /** TRUE 1-based new-file line number of the segment's last line (if known). */
  endNewLine?: number;
  /** Lines added within this segment's span (from the diff). Omitted when zero. */
  additions?: number;
  /** Lines removed within this segment's span (from the diff). Omitted when zero. */
  deletions?: number;
  /**
   * Identifiers this segment declares (function/class/const/… names), from the
   * AST. Feeds the ranker's within-PR reference heuristic. Omitted when none.
   */
  symbols?: string[];
  /**
   * Cyclomatic complexity of the segment (decision points + 1), from the AST.
   * Feeds the ranker's `complexity` signal. Omitted when trivial (≤ 1).
   */
  complexity?: number;
  /**
   * Contiguous runs of CHANGED new-file lines within the segment, each padded
   * by a few context lines (true 1-based, inclusive). The Reader shows/highlights
   * only these — the changed code plus a little context — rather than the whole
   * declaration. Omitted when the line span is unknown.
   */
  changedRanges?: Array<[number, number]>;
  /**
   * The segment's source trimmed to {@link changedRanges} (context + changed +
   * context, non-adjacent windows joined by an elision marker). Shown in the
   * Reader card instead of the whole declaration. Omitted when unavailable.
   */
  code?: string;
}

// ---------------------------------------------------------------------------
// Language detection
// ---------------------------------------------------------------------------

/**
 * Map a repo-relative path to a supported ast-grep language, or `undefined`
 * when the file is outside the bounded set (→ text fallback). `.jsx`/`.mjs`/
 * `.cjs` route to the JavaScript grammar; `.tsx` to the tsx grammar; `.ts`/
 * `.mts`/`.cts` to typescript; `.json`/`.jsonc` to json.
 */
export function detectLanguage(path: string): SupportedLanguage | undefined {
  const lower = path.toLowerCase();
  // Order matters: check the more specific multi-part extensions first.
  if (lower.endsWith('.d.ts')) return 'typescript';
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return 'typescript';
  }
  if (
    lower.endsWith('.jsx') ||
    lower.endsWith('.js') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.cjs')
  ) {
    return 'javascript';
  }
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) return 'json';
  return undefined;
}

// ---------------------------------------------------------------------------
// Grammar registration (idempotent)
// ---------------------------------------------------------------------------

let treeSitterReady = false;
const registeredLanguages = new Set<string>();

/**
 * Initialize the tree-sitter runtime once and register any not-yet-registered
 * grammars. Safe to call repeatedly. Returns the set of language ids that are
 * available for structural parsing after this call.
 */
export async function ensureGrammars(
  loader: GrammarLoader | undefined,
): Promise<ReadonlySet<string>> {
  if (!loader) return registeredLanguages;

  if (!treeSitterReady) {
    // Instantiate the ast-grep core wasm ourselves (the package's own entry
    // throws under esbuild — see astgrep.ts), THEN init tree-sitter.
    await initAstGrep();
    await initializeTreeSitter();
    treeSitterReady = true;
  }

  const sources = await loader();
  const pending: Record<string, { libraryPath: string; expandoChar?: string }> = {};
  for (const src of sources) {
    if (registeredLanguages.has(src.language)) continue;
    pending[src.language] =
      src.expandoChar === undefined
        ? { libraryPath: src.libraryPath }
        : { libraryPath: src.libraryPath, expandoChar: src.expandoChar };
  }

  const toRegister = Object.keys(pending);
  if (toRegister.length > 0) {
    await registerDynamicLanguage(pending);
    for (const lang of toRegister) registeredLanguages.add(lang);
  }
  return registeredLanguages;
}

/**
 * Test-only: formerly reset the grammar/tree-sitter cache between tests. It is
 * now a NO-OP: the ast-grep + web-tree-sitter wasm runtime must be initialized
 * exactly once per process (initializeTreeSitter / registerDynamicLanguage are
 * NOT safely re-callable — a second init corrupts the shared wasm memory, which
 * surfaces as utf-8 decode errors and `unreachable` panics). vitest isolates
 * each test file in its own module instance, so once-per-file is the right
 * granularity and no reset is needed. Kept as an export so existing callers
 * compile unchanged.
 */
export function __resetGrammarCacheForTests(): void {
  // intentionally empty — see doc comment.
}

// ---------------------------------------------------------------------------
// Patch → post-change content reconstruction
// ---------------------------------------------------------------------------

/**
 * Reconstruct the post-change ("new side") text of a file from its unified-diff
 * `patch`. Added and context lines are kept (in order); removed lines dropped.
 * Hunk headers and diff metadata are skipped. This is the text a reviewer sees
 * as the file's new state, and what we parse/hash.
 *
 * When no patch is present (large file / binary / omitted), returns a stub with
 * `fromPatch: false` so the caller degrades to a single whole-file chunk.
 */
export function reconstructNewContent(file: AnalysisFile): FileContent {
  if (file.patch === undefined || file.patch.length === 0) {
    return { text: '', fromPatch: false, lineMap: [], addedMask: [], deletionsAt: [] };
  }
  const out: string[] = [];
  const lineMap: number[] = [];
  const addedMask: boolean[] = [];
  const deletionsAt: number[] = [];
  // Removed lines seen since the last kept line; attributed to the NEXT kept
  // line so a chunk can sum the deletions that occurred within its span.
  let pendingDel = 0;
  // Current 1-based new-file line, advanced by each added/context line and reset
  // at each hunk header's `+start`. Before the first hunk it defaults to 1.
  let newLine = 1;
  const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
  for (const line of file.patch.split('\n')) {
    const hunk = HUNK.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    // Skip file-level diff metadata (no effect on new-line counting).
    if (
      line.startsWith('diff ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('\\ ') // "\ No newline at end of file"
    ) {
      continue;
    }
    if (line.startsWith('-')) {
      // removed line — not part of the new content; does not consume a new line.
      pendingDel += 1;
      continue;
    }
    // Kept line (added, context, or bare): record it and flush pending deletions.
    const added = line.startsWith('+');
    out.push(added || line.startsWith(' ') ? line.slice(1) : line);
    lineMap.push(newLine);
    addedMask.push(added);
    deletionsAt.push(pendingDel);
    pendingDel = 0;
    newLine += 1;
  }
  // Trailing removed lines with no following kept line: attribute to the last
  // kept line so they are not lost from the file's deletion count.
  if (pendingDel > 0 && deletionsAt.length > 0) {
    deletionsAt[deletionsAt.length - 1]! += pendingDel;
  }
  return { text: out.join('\n'), fromPatch: true, lineMap, addedMask, deletionsAt };
}

/** Context lines kept on each side of a changed run in the trimmed view. */
const CODE_CONTEXT = 3;
/** Marker between non-adjacent windows in a trimmed code excerpt. */
const ELISION = '  ⋯';

/**
 * Contiguous runs of CHANGED new-file lines within `[startLine, endLine]`, each
 * padded by {@link CODE_CONTEXT} context lines and merged when they touch/overlap
 * (true 1-based, inclusive). A line counts as changed when it was added or has a
 * deletion attributed to it. Empty when nothing in the span changed.
 */
function changedWindows(
  startLine: number,
  endLine: number,
  changed: ChangedLines,
): Array<[number, number]> {
  const windows: Array<[number, number]> = [];
  for (let line = startLine; line <= endLine; line += 1) {
    if (!changed.added.has(line) && !changed.deletionsBeforeLine.has(line)) continue;
    const a = Math.max(startLine, line - CODE_CONTEXT);
    const b = Math.min(endLine, line + CODE_CONTEXT);
    const last = windows[windows.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else windows.push([a, b]);
  }
  return windows;
}

/**
 * The source in `lines` (0-based array of the full new file) sliced to
 * `windows` (true 1-based, inclusive), non-adjacent windows joined by an
 * elision marker. Returns undefined when there are no windows.
 */
function excerptFromWindows(lines: string[], windows: Array<[number, number]>): string | undefined {
  if (windows.length === 0) return undefined;
  return windows.map(([a, b]) => lines.slice(a - 1, b).join('\n')).join(`\n${ELISION}\n`);
}

// ---------------------------------------------------------------------------
// Structural segmentation via ast-grep
// ---------------------------------------------------------------------------

/**
 * Tree-sitter node kinds treated as import/require statements. These are
 * grouped into a single leading "Imports" segment rather than one chunk each.
 */
const IMPORT_KINDS = new Set(['import_statement', 'import_declaration']);

/** Human label for a declaration kind (the leading keyword shown in a title). */
const KIND_LABELS: Readonly<Record<string, string>> = {
  function_declaration: 'function',
  generator_function_declaration: 'function',
  function_signature: 'function',
  class_declaration: 'class',
  abstract_class_declaration: 'class',
  interface_declaration: 'interface',
  type_alias_declaration: 'type',
  enum_declaration: 'enum',
  module: 'namespace',
  internal_module: 'namespace',
};

/**
 * Best-effort name of a declaration node via its `name` field, falling back to
 * the first named `identifier`/`type_identifier` descendant, or a
 * variable_declarator's name. Returns `undefined` when no name is found.
 */
function nodeName(node: SgNode): string | undefined {
  const nameField = node.field('name');
  if (nameField) return nameField.text();
  // Variable declarations wrap the name inside a variable_declarator.
  const declarator = node.children_nodes().find((c) => c.kind() === 'variable_declarator');
  if (declarator) {
    const dn = declarator.field('name');
    if (dn) return dn.text();
  }
  return undefined;
}

/**
 * Derive a short, plain-text title for a top-level node using the AST (never
 * string-munging). `export`/`export default` are unwrapped to the inner
 * declaration and prefixed with `export`. Falls back to a humanized kind.
 */
function titleForNode(node: SgNode): string {
  const kind = node.kind();

  if (kind === 'export_statement') {
    // Unwrap to the inner declaration (the first named, non-keyword child).
    const inner = node
      .children_nodes()
      .find((c) => c.isNamed() && c.kind() !== 'export' && c.kind() !== 'string');
    return inner ? `export ${titleForNode(inner)}`.trim() : 'export';
  }

  const label = KIND_LABELS[kind];
  const name = nodeName(node);
  if (label) return name ? `${label} ${name}` : label;
  if (kind === 'lexical_declaration' || kind === 'variable_declaration') {
    return name ?? 'declaration';
  }
  return name ?? kind.replace(/_/g, ' ');
}

/**
 * Identifiers a top-level node DECLARES, via the AST (never string-munging).
 * `export`/`export default` unwrap to the inner declaration; a
 * lexical/variable declaration yields every declarator name (`const a, b`);
 * everything else yields its single `name` field when present. These feed the
 * ranker's within-PR reference heuristic (real symbols, not filename tokens).
 */
function declaredSymbols(node: SgNode): string[] {
  const kind = node.kind();
  if (kind === 'export_statement') {
    const inner = node
      .children_nodes()
      .find((c) => c.isNamed() && c.kind() !== 'export' && c.kind() !== 'string');
    return inner ? declaredSymbols(inner) : [];
  }
  if (kind === 'lexical_declaration' || kind === 'variable_declaration') {
    const out: string[] = [];
    for (const d of node.children_nodes()) {
      if (d.kind() !== 'variable_declarator') continue;
      const n = d.field('name');
      if (n) out.push(n.text());
    }
    return out;
  }
  const nameField = node.field('name');
  return nameField ? [nameField.text()] : [];
}

/** Tree-sitter node kind for a line/block comment (js/ts/tsx/json share it). */
const COMMENT_KIND = 'comment';

/**
 * Tree-sitter node kinds that introduce a control-flow branch — each adds one
 * to the cyclomatic count (McCabe: decision points + 1). Shared across the
 * js/ts/tsx grammars. `switch_case` counts per `case`; the `switch` header and
 * `default` do not (a switch of N cases = N branches).
 */
const DECISION_KINDS = new Set([
  'if_statement',
  'for_statement',
  'for_in_statement',
  'while_statement',
  'do_statement',
  'switch_case',
  'catch_clause',
  'ternary_expression',
]);

/** Short-circuiting logical operators — each occurrence adds a branch. */
const LOGICAL_OPERATORS = new Set(['&&', '||', '??']);

/**
 * Cyclomatic complexity of an AST subtree: decision points + 1 (McCabe). A
 * build-free, deterministic proxy for how dense a chunk is to review — a
 * heavily-branched function is worth reading before a flat one of the same size
 * (CodeScene's complexity × change-frequency hotspot model; SonarSource notes
 * cognitive complexity correlates even better, left as a future refinement).
 * Counts branch-introducing statements plus each `&&`/`||`/`??` in a condition.
 */
function cyclomaticComplexity(node: SgNode): number {
  let count = 1;
  const walk = (n: SgNode): void => {
    const kind = n.kind();
    if (DECISION_KINDS.has(kind)) {
      count += 1;
    } else if (kind === 'binary_expression') {
      const op = n.field('operator');
      if (op && LOGICAL_OPERATORS.has(op.text())) count += 1;
    }
    for (const child of n.children_nodes()) walk(child);
  };
  walk(node);
  return count;
}

/**
 * The set of new-file lines the diff touched, in TRUE 1-based coordinates.
 * Built from the patch by {@link changedLinesFromPatch}. A declaration is kept
 * as a chunk only when its line span intersects one of these.
 */
interface ChangedLines {
  /** 1-based new-file lines that were ADDED (`+`) in the diff. */
  added: ReadonlySet<number>;
  /** Deletions (`-`) attributed to the 1-based new-file line that follows them. */
  deletionsBeforeLine: ReadonlyMap<number, number>;
}

/**
 * Derive the {@link ChangedLines} oracle from a reconstructed patch. Added lines
 * map straight through; a run of removed lines is attributed to the new-file
 * line that follows it (see `reconstructNewContent`), so a chunk spanning that
 * line counts the deletion.
 */
function changedLinesFromPatch(content: FileContent): ChangedLines {
  const added = new Set<number>();
  const deletionsBeforeLine = new Map<number, number>();
  for (let i = 0; i < content.lineMap.length; i += 1) {
    const line = content.lineMap[i]!;
    if (content.addedMask[i]) added.add(line);
    const del = content.deletionsAt[i] ?? 0;
    if (del > 0) deletionsBeforeLine.set(line, (deletionsBeforeLine.get(line) ?? 0) + del);
  }
  return { added, deletionsBeforeLine };
}

/**
 * Segment the FULL post-change file text into structural segments using
 * ast-grep, then keep only the declarations the diff actually touched.
 *
 * Each top-level DECLARATION becomes one segment (a whole function/class/etc.),
 * consecutive imports collapse into one leading "Imports" segment, and top-level
 * COMMENTS are NOT their own chunks — a run of comments attaches to the
 * declaration (or import group) that follows it, so a function reads as one unit
 * with its doc comment (R4). Trailing comments attach to the preceding segment.
 *
 * Because we parse the whole file (not the diff fragment), node line ranges are
 * true new-file lines (0-based + 1), titles are real declarations rather than
 * orphaned statements, and each segment's additions/deletions are the changed
 * lines within its OWN span. Segments with no changed line are dropped — the
 * reader only walks the parts of each file the PR modified.
 *
 * Returns `undefined` if parsing yields no usable top-level structure; an empty
 * array when nothing in the file was touched (caller degrades to whole-file).
 */
function structuralSegments(
  language: SupportedLanguage,
  fullText: string,
  changed: ChangedLines,
): Segment[] | undefined {
  let root;
  try {
    root = parse(language, fullText).root();
  } catch {
    return undefined;
  }

  const topLevel = root.children_nodes().filter((n) => n.isNamed());
  if (topLevel.length === 0) return undefined;

  // Count additions/deletions within an INCLUSIVE 1-based true-line span, so each
  // chunk carries its OWN change size (not the whole file's) and we can tell
  // whether the chunk was touched at all.
  const spanStats = (start: number, end: number): { additions: number; deletions: number } => {
    let additions = 0;
    let deletions = 0;
    for (let line = start; line <= end; line += 1) {
      if (changed.added.has(line)) additions += 1;
      deletions += changed.deletionsBeforeLine.get(line) ?? 0;
    }
    return { additions, deletions };
  };
  type Node = (typeof topLevel)[number];

  // Populate a segment's true line range + per-span change size. `start0`/`end0`
  // are 0-based node lines; true new-file lines are +1.
  const fillSpan = (seg: Segment, start0: number, end0: number): void => {
    seg.newLine = start0 + 1;
    seg.endNewLine = end0 + 1;
    const { additions, deletions } = spanStats(start0 + 1, end0 + 1);
    if (additions > 0) seg.additions = additions;
    if (deletions > 0) seg.deletions = deletions;
  };

  const segments: Segment[] = [];
  const importNodes: Node[] = [];
  let importLead: Node[] = [];
  let pending: Node[] = []; // comments awaiting the next declaration

  for (const node of topLevel) {
    const kind = node.kind();
    if (kind === COMMENT_KIND) {
      pending.push(node);
      continue;
    }
    if (IMPORT_KINDS.has(kind)) {
      if (importNodes.length === 0) importLead = pending;
      else importLead.push(...pending);
      pending = [];
      importNodes.push(node);
      continue;
    }
    // A declaration: fold any pending lead comments into it, then emit.
    const lead = pending;
    pending = [];
    const startNode = lead[0] ?? node;
    const startLine = startNode.range().start.line;
    const seg: Segment = {
      title: titleForNode(node),
      text: [...lead.map((c) => c.text()), node.text()].join('\n'),
      startLine,
    };
    fillSpan(seg, startLine, node.range().end.line);
    const symbols = declaredSymbols(node);
    if (symbols.length > 0) seg.symbols = symbols;
    const complexity = cyclomaticComplexity(node);
    if (complexity > 1) seg.complexity = complexity;
    segments.push(seg);
  }

  // Imports group (with any comments that preceded it), as one leading segment.
  if (importNodes.length > 0) {
    const head = importLead[0] ?? importNodes[0]!;
    const last = importNodes[importNodes.length - 1]!;
    const startLine = head.range().start.line;
    const seg: Segment = {
      title: `Imports (${importNodes.length})`,
      text: [...importLead.map((c) => c.text()), ...importNodes.map((n) => n.text())].join('\n'),
      startLine,
    };
    fillSpan(seg, startLine, last.range().end.line);
    segments.push(seg);
  }

  // Trailing comments (no following declaration): attach to the last segment, or
  // — if the file is comments-only — emit a single "Comments" segment.
  if (pending.length > 0) {
    const sorted = [...segments].sort((a, b) => a.startLine - b.startLine);
    const last = sorted[sorted.length - 1];
    const endLine = pending[pending.length - 1]!.range().end.line;
    if (last) {
      last.text = `${last.text}\n${pending.map((c) => c.text()).join('\n')}`;
      // Recompute the extended span so trailing-comment changes count as touched.
      fillSpan(last, last.startLine, endLine);
    } else {
      const startLine = pending[0]!.range().start.line;
      const seg: Segment = {
        title: 'Comments',
        text: pending.map((c) => c.text()).join('\n'),
        startLine,
      };
      fillSpan(seg, startLine, endLine);
      segments.push(seg);
    }
  }

  // Keep only declarations the diff touched (a changed line within their span),
  // then order deterministically by start line.
  const kept = segments
    .filter((s) => s.additions !== undefined || s.deletions !== undefined)
    .sort((a, b) => a.startLine - b.startLine);

  // Trim each kept segment to its changed lines + a little context, for both the
  // Reader card (seg.code) and the on-page spotlight (seg.changedRanges).
  const fullLines = fullText.split('\n');
  for (const seg of kept) {
    if (seg.newLine === undefined || seg.endNewLine === undefined) continue;
    const windows = changedWindows(seg.newLine, seg.endNewLine, changed);
    const excerpt = excerptFromWindows(fullLines, windows);
    if (excerpt === undefined) continue;
    seg.changedRanges = windows;
    seg.code = excerpt;
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Content hashing (raw bytes, KTD5 directional lean)
// ---------------------------------------------------------------------------

/**
 * Stable content hash over the RAW bytes of `text` (UTF-8), as `sha256:<hex>`.
 * Uses Web Crypto `crypto.subtle`, available in the offscreen document and in
 * Node ≥ 20 (and under vitest). Not AST-normalized (see module docstring).
 */
export async function contentHash(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `sha256:${hex}`;
}

// ---------------------------------------------------------------------------
// Code preview (attacker-safe; rendered via textContent in the Reader)
// ---------------------------------------------------------------------------

/** Max chars of source carried on a chunk for the Reader's inline code view. */
const MAX_CHUNK_CODE = 6000;

/**
 * Cap the source carried on a chunk so a huge declaration cannot bloat the
 * manifest. Truncates on a line boundary where possible and appends a marker.
 * The text is always rendered via `textContent` (never HTML), so it is inert.
 */
function capCode(text: string): string {
  if (text.length <= MAX_CHUNK_CODE) return text;
  const clipped = text.slice(0, MAX_CHUNK_CODE);
  const lastNewline = clipped.lastIndexOf('\n');
  const body = lastNewline > MAX_CHUNK_CODE * 0.6 ? clipped.slice(0, lastNewline) : clipped;
  return `${body}\n… (truncated)`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Segment a single file into one or more chunks (structural provenance, no
 * scores). Exposed for focused testing; `segment` composes it over all files.
 */
export async function segmentFile(
  file: AnalysisFile,
  available: ReadonlySet<string>,
): Promise<Chunk[]> {
  const language = detectLanguage(file.path);
  const content = reconstructNewContent(file);

  // Segment the FULL file at head (when U3 fetched it) and keep only the parts
  // the diff touched — real declarations, not diff fragments. The patch supplies
  // only the changed-line oracle; the AST comes from `file.content`.
  let segments: Segment[] | undefined;
  if (
    language &&
    available.has(language) &&
    file.content !== undefined &&
    file.content.length > 0 &&
    content.fromPatch
  ) {
    segments = structuralSegments(language, file.content, changedLinesFromPatch(content));
  }

  // Fallback: a single whole-file chunk (text-based). Covers unsupported
  // languages, omitted patches, binaries, and parses that found no structure.
  if (!segments || segments.length === 0) {
    const whole = content.fromPatch
      ? content.text
      : `${file.path} ${file.status} +${file.additions} -${file.deletions}`;
    const hash = await contentHash(whole);
    const chunk: Chunk = {
      id: `${file.path}#0`,
      contentHash: hash,
      path: file.path,
      title: file.path,
      signals: [],
      provenance: 'structural',
      status: file.status,
    };
    // Whole-file chunk: the file's total churn IS the chunk's churn.
    if (file.additions > 0) chunk.additions = file.additions;
    if (file.deletions > 0) chunk.deletions = file.deletions;
    // Carry the reconstructed source so the Reader can show real code context
    // (R11). Omitted when there is no patch (binary/oversized) — nothing to show.
    if (content.fromPatch) chunk.code = capCode(content.text);
    // Point at the file's changed line range (U11 page-driving + spotlight).
    const firstLine = content.lineMap[0];
    const lastLine = content.lineMap[content.lineMap.length - 1];
    if (firstLine !== undefined && lastLine !== undefined) {
      chunk.line = firstLine;
      chunk.endLine = lastLine;
    }
    if (file.previousPath !== undefined) chunk.previousPath = file.previousPath;
    return [chunk];
  }

  const chunks: Chunk[] = [];
  for (const seg of segments) {
    const hash = await contentHash(seg.text);
    const chunk: Chunk = {
      id: `${file.path}#${seg.startLine}`,
      contentHash: hash,
      path: file.path,
      title: seg.title,
      signals: [],
      provenance: 'structural',
      // Show the change, not the whole declaration: the trimmed excerpt (changed
      // lines + a little context) when we have it, else the full segment text.
      code: capCode(seg.code ?? seg.text),
      status: file.status,
    };
    if (seg.newLine !== undefined) chunk.line = seg.newLine;
    if (seg.endNewLine !== undefined) chunk.endLine = seg.endNewLine;
    if (seg.changedRanges !== undefined) chunk.changedRanges = seg.changedRanges;
    // Per-chunk change size + declared symbols (attached only when present) so
    // the ranker scores each chunk on its OWN content, not the whole file.
    if (seg.additions !== undefined) chunk.additions = seg.additions;
    if (seg.deletions !== undefined) chunk.deletions = seg.deletions;
    if (seg.symbols !== undefined) chunk.changedSymbols = seg.symbols;
    if (seg.complexity !== undefined) chunk.complexity = seg.complexity;
    if (file.previousPath !== undefined) chunk.previousPath = file.previousPath;
    chunks.push(chunk);
  }
  return chunks;
}

/**
 * Segment an entire PR into chunks (R4). Registers grammars (idempotently),
 * then segments each file. Structural provenance; no scores (U5 ranks later).
 *
 * Robust by construction: any per-file parse failure degrades that file to a
 * whole-file text chunk; grammar-loader absence degrades ALL files to text.
 */
export async function segment(
  files: readonly AnalysisFile[],
  options: SegmentOptions = {},
): Promise<Chunk[]> {
  let available: ReadonlySet<string>;
  try {
    available = await ensureGrammars(options.grammarLoader);
  } catch {
    // Grammar init/registration failed wholesale — degrade everything to text.
    available = new Set<string>();
  }

  const chunks: Chunk[] = [];
  for (const file of files) {
    const fileChunks = await segmentFile(file, available);
    chunks.push(...fileChunks);
  }
  return chunks;
}

/** Re-exported for callers assembling a grammar loader. */
export type { GrammarSource };
