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

import { initializeTreeSitter, parse, registerDynamicLanguage, type SgNode } from '@ast-grep/wasm';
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
}

/** A segment carved out of a file, before it becomes a `Chunk`. */
interface Segment {
  /** Plain-text title, e.g. `Imports` or `function foo`. */
  title: string;
  /** The raw text of this segment (used for the content hash). */
  text: string;
  /** 0-based start line within the file, for stable id derivation. */
  startLine: number;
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

/** Test-only: reset the module-level grammar registration cache. */
export function __resetGrammarCacheForTests(): void {
  treeSitterReady = false;
  registeredLanguages.clear();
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
    return { text: '', fromPatch: false };
  }
  const out: string[] = [];
  for (const line of file.patch.split('\n')) {
    // Skip hunk headers and file-level diff metadata.
    if (
      line.startsWith('@@') ||
      line.startsWith('diff ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('\\ ') // "\ No newline at end of file"
    ) {
      continue;
    }
    if (line.startsWith('+')) {
      out.push(line.slice(1));
    } else if (line.startsWith('-')) {
      // removed line — not part of the new content
      continue;
    } else if (line.startsWith(' ')) {
      out.push(line.slice(1));
    } else {
      // Bare line (some diffs omit the leading space on context) — keep as-is.
      out.push(line);
    }
  }
  return { text: out.join('\n'), fromPatch: true };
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
 * Segment reconstructed source text into structural segments using ast-grep.
 * Top-level named nodes each become a segment; consecutive imports collapse
 * into one leading "Imports" segment. Returns `undefined` if parsing yields no
 * usable top-level structure (caller then uses the whole-file fallback).
 */
function structuralSegments(language: SupportedLanguage, text: string): Segment[] | undefined {
  let root;
  try {
    root = parse(language, text).root();
  } catch {
    return undefined;
  }

  const topLevel = root.children_nodes().filter((n) => n.isNamed());
  if (topLevel.length === 0) return undefined;

  const segments: Segment[] = [];
  const importNodes: typeof topLevel = [];

  for (const node of topLevel) {
    if (IMPORT_KINDS.has(node.kind())) {
      importNodes.push(node);
      continue;
    }
    segments.push({
      title: titleForNode(node),
      text: node.text(),
      startLine: node.range().start.line,
    });
  }

  if (importNodes.length > 0) {
    const first = importNodes[0]!;
    segments.push({
      title: `Imports (${importNodes.length})`,
      text: importNodes.map((n) => n.text()).join('\n'),
      startLine: first.range().start.line,
    });
  }

  // Deterministic reading order: by start line. Grouped imports sort to the top
  // via the first import's line (imports precede the code they support).
  return segments.sort((a, b) => a.startLine - b.startLine);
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

  let segments: Segment[] | undefined;
  if (language && available.has(language) && content.fromPatch && content.text.length > 0) {
    segments = structuralSegments(language, content.text);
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
    };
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
    };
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
