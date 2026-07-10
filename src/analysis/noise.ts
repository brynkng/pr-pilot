/**
 * U4 — Noise classification (offscreen).
 *
 * Demotes mechanical, low-signal changes below the narrative floor with a
 * plain-text reason (R9). Four families, each recording *why* (families 1–3 are
 * per-file via {@link classifyFile}; family 4 is a PR-wide chunk pass via
 * {@link classifyMovedChunks}):
 *
 *  1. rename    — GitHub `status: renamed|copied`, PLUS a git-similarity (≥50%)
 *                 fallback that catches a rename GitHub reported as a split
 *                 delete+add (diffcore-rename's 50% threshold).
 *  2. generated — a JS reimplementation of GitHub Linguist's generated-file
 *                 rule table (lockfiles, `*.min.js`, `dist/`, vendor dirs,
 *                 generated proto/pb, snapshot files, …) PLUS `.gitattributes`
 *                 `linguist-generated` overrides (including nested paths), PLUS
 *                 content-based checks: a generator banner comment (Go's
 *                 `Code generated … DO NOT EDIT`, `@generated`, protobuf, ANTLR)
 *                 and Linguist's minified sniff (avg JS/CSS line length > 110).
 *  3. format /  — a change whose post-content is AST-equivalent to its
 *     whitespace   pre-content: pure reformatting or whitespace-only churn,
 *                  detected by comparing normalized ast-grep trees.
 *  4. moved     — a declaration deleted in one file and re-added in another
 *                 (verbatim, or with only identifiers renamed), matched by AST
 *                 signature across the PR. A relocation, not new logic — low
 *                 review value, so it is demoted like a refactor auto-fold.
 *
 * Reason strings are plain text (rendered by the UI via textContent — U6).
 *
 * Linguist's engine is Ruby with no JS port, so its rule *table* is
 * reimplemented here; this is a faithful, bounded subset (the plan's named
 * cases + the common rules), not a line-for-line port.
 */

import { parse, type SgNode } from './astgrep.js';
import type { Chunk, NoiseClassification, NoiseKind } from '../manifest-model/schema.js';
import { detectLanguage, reconstructNewContent } from './segment.js';
import type { AnalysisFile, SupportedLanguage } from './types.js';

/** Everything needed to classify one file's noise. */
export interface NoiseContext {
  /** Parsed `.gitattributes` matcher, if the PR provided one. */
  gitattributes?: GitAttributesMatcher;
  /**
   * All files in the PR, used by the rename-similarity fallback to pair a
   * `removed` file with a similar `added` file (a split rename).
   */
  allFiles?: readonly AnalysisFile[];
  /** Languages available for AST-equivalence (format/whitespace) detection. */
  availableLanguages?: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
// Generated-file rule table (Linguist reimplementation, bounded subset)
// ---------------------------------------------------------------------------

/**
 * Exact basenames that are always generated (lockfiles + resolved manifests).
 * Mirrors Linguist's lockfile rules.
 */
const GENERATED_BASENAMES = new Set<string>([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'composer.lock',
  'Cargo.lock',
  'Gemfile.lock',
  'Pipfile.lock',
  'poetry.lock',
  'pdm.lock',
  'uv.lock',
  'deno.lock',
  'flake.lock',
  'Gopkg.lock',
  'glide.lock',
  'Package.resolved',
  'go.sum',
  'bun.lockb',
  'bun.lock',
  '.terraform.lock.hcl',
]);

/**
 * Path substrings (matched against the full posix path) that mark a file as
 * generated/vendored. Each entry pairs the test with the reason it fires.
 */
interface PathRule {
  test: (posixPath: string, basename: string) => boolean;
  reason: (posixPath: string) => string;
}

const PATH_RULES: readonly PathRule[] = [
  {
    test: (p) => /(^|\/)node_modules\//.test(p),
    reason: () => 'Vendored dependency under node_modules/.',
  },
  {
    test: (p) => /(^|\/)dist\//.test(p),
    reason: () => 'Build output under a dist/ directory.',
  },
  {
    test: (p) => /(^|\/)vendor\//.test(p),
    reason: () => 'Vendored code under a vendor/ directory.',
  },
  {
    test: (p) => /(^|\/)Pods\//.test(p),
    reason: () => 'CocoaPods dependency under Pods/.',
  },
  {
    test: (p) => /(^|\/)__generated__\//.test(p),
    reason: () => 'Generated code under a __generated__/ directory.',
  },
  {
    test: (p) => /(^|\/)__snapshots__\//.test(p),
    reason: () => 'Test snapshot under a __snapshots__/ directory.',
  },
];

/** Suffix rules: `*.min.js`, source maps, `.pb.go`, snapshots, `.d.ts`, … */
interface SuffixRule {
  test: (lower: string) => boolean;
  reason: string;
}

const SUFFIX_RULES: readonly SuffixRule[] = [
  { test: (l) => l.endsWith('.min.js'), reason: 'Minified JavaScript (*.min.js).' },
  { test: (l) => l.endsWith('.min.css'), reason: 'Minified CSS (*.min.css).' },
  { test: (l) => l.endsWith('.map'), reason: 'Source map (*.map).' },
  { test: (l) => l.endsWith('.pb.go'), reason: 'Generated protobuf Go (*.pb.go).' },
  { test: (l) => l.endsWith('_pb2.py'), reason: 'Generated protobuf Python (*_pb2.py).' },
  { test: (l) => l.endsWith('.pb.cc') || l.endsWith('.pb.h'), reason: 'Generated protobuf C++ (*.pb.*).' },
  { test: (l) => l.endsWith('.snap'), reason: 'Test snapshot (*.snap).' },
  { test: (l) => l.endsWith('.designer.cs'), reason: 'Visual Studio designer file (*.designer.cs).' },
];

/** The basename (last path segment) of a posix path. */
function basename(posixPath: string): string {
  const i = posixPath.lastIndexOf('/');
  return i === -1 ? posixPath : posixPath.slice(i + 1);
}

/**
 * Classify a path as generated by Linguist filename/path rules alone (no
 * content inspection). Returns a plain-text reason or `undefined`.
 */
export function generatedReasonForPath(path: string): string | undefined {
  const posix = path.replace(/\\/g, '/');
  const base = basename(posix);
  if (GENERATED_BASENAMES.has(base)) {
    return `Generated dependency lockfile (${base}).`;
  }
  const lower = posix.toLowerCase();
  for (const rule of SUFFIX_RULES) {
    if (rule.test(lower)) return rule.reason;
  }
  for (const rule of PATH_RULES) {
    if (rule.test(posix, base)) return rule.reason(posix);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Content-based generated detection (Linguist generated.rb, header-marker + minified)
// ---------------------------------------------------------------------------

/**
 * How much of a file's head to scan for a "generated" marker. The conventions
 * below (Go's `Code generated … DO NOT EDIT`, Facebook's `@generated`, protobuf,
 * ANTLR, …) all live in a leading banner comment, so a bounded head scan catches
 * them cheaply and avoids false positives from the word "generated" deep in a
 * substantive file.
 */
const GENERATED_MARKER_HEAD_CHARS = 2000;

/** Header-marker rules: a generator's self-identifying banner comment. */
interface ContentMarkerRule {
  test: RegExp;
  reason: string;
}

const GENERATED_MARKER_RULES: readonly ContentMarkerRule[] = [
  // Go convention, standardized as `^// Code generated .* DO NOT EDIT\.$`.
  { test: /Code generated .* DO NOT EDIT\.?/, reason: 'Contains a "Code generated … DO NOT EDIT" marker.' },
  // Facebook/Meta `@generated` (optionally `@partially-generated`) annotation.
  { test: /@(?:partially-)?generated\b/, reason: 'Contains an @generated marker.' },
  // protobuf compiler banner.
  { test: /Generated by the protocol buffer compiler/i, reason: 'Generated by the protocol buffer compiler (protobuf).' },
  // ANTLR / other parser generators announce themselves in a header comment.
  { test: /Generated (?:from .* )?by ANTLR/i, reason: 'Generated by ANTLR.' },
  // Common .NET / tooling self-identification.
  { test: /<auto-?generated>/i, reason: 'Contains an <auto-generated> marker.' },
  // Thrift, swagger/openapi codegen, and similar "auto-generated … do not modify".
  { test: /(?:auto-?generated|autogenerated)[^\n]*do not (?:edit|modify)/i, reason: 'Contains an auto-generated "do not edit" marker.' },
];

/**
 * Classify a file as generated from its CONTENT (not its path): a leading
 * generator banner comment, or minified output. Portable subset of Linguist's
 * `generated.rb` content checks. Returns a plain-text reason or `undefined`.
 *
 * @param path used only to gate the minified-line-length heuristic to source
 *   languages where it is meaningful (JS/CSS), per Linguist's `minified_files?`.
 */
export function generatedReasonForContent(path: string, content: string): string | undefined {
  if (content.length === 0) return undefined;

  const head = content.slice(0, GENERATED_MARKER_HEAD_CHARS);
  for (const rule of GENERATED_MARKER_RULES) {
    if (rule.test.test(head)) return rule.reason;
  }

  // Minified sniff: Linguist flags JS/CSS whose average line length exceeds 110
  // chars as minified. Bundled/minified output that slips past the `.min.*` /
  // `dist/` path rules is still mechanical churn a reviewer should not walk.
  if (/\.(js|jsx|mjs|cjs|ts|tsx|css|scss|less)$/i.test(path)) {
    const lines = content.split('\n');
    if (lines.length > 0) {
      const avgLineLength = content.length / lines.length;
      if (avgLineLength > 110) {
        return `Minified content (average line length ${Math.round(avgLineLength)} > 110).`;
      }
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// .gitattributes → linguist-generated matcher (glob, nested)
// ---------------------------------------------------------------------------

/** A compiled `.gitattributes` matcher for the `linguist-generated` attribute. */
export interface GitAttributesMatcher {
  /** True if `path` is marked `linguist-generated` (and not later unset). */
  isGenerated(path: string): boolean;
  /** The pattern that matched, for the reason string. */
  matchingPattern(path: string): string | undefined;
}

interface GitAttrRule {
  pattern: string;
  regex: RegExp;
  /** true = `linguist-generated`/`=true`; false = `-linguist-generated`/`=false`. */
  set: boolean;
}

/**
 * Translate a single gitignore/gitattributes glob into an anchored RegExp over
 * a posix path. Supports:
 *  - `**` (any number of path segments, including zero)
 *  - `*` (any run of non-`/` characters)
 *  - `?` (a single non-`/` character)
 *  - a leading `/` anchors to the (directory of the) attributes file root;
 *    here we treat all patterns as repo-root-relative from the file's dir.
 *  - a trailing `/` restricts to directory contents.
 * A pattern with no slash (other than a possible trailing one) matches the
 * basename at any depth (git's "match in all directories" rule).
 */
export function globToRegExp(pattern: string, baseDir: string): RegExp {
  let pat = pattern;
  const dirOnly = pat.endsWith('/');
  if (dirOnly) pat = pat.slice(0, -1);

  const anchored = pat.startsWith('/');
  if (anchored) pat = pat.slice(1);
  const hasSlash = pat.includes('/');

  // Translate the glob body, handling `**` (segment-spanning) specially.
  let body = '';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i]!;
    if (c === '*') {
      if (pat[i + 1] === '*') {
        i++; // consume the second '*'
        if (pat[i + 1] === '/') {
          // `**/` → zero or more leading path segments.
          i++;
          body += '(?:[^/]+/)*';
        } else {
          // trailing (or bare) `**` → anything, including across directories.
          body += '.*';
        }
      } else {
        body += '[^/]*';
      }
    } else if (c === '?') {
      body += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(c)) {
      body += `\\${c}`;
    } else {
      body += c;
    }
  }

  const prefix = baseDir ? `${escapeRegExp(baseDir.replace(/\/$/, ''))}/` : '';
  // A directory pattern also matches everything beneath it.
  const tail = dirOnly ? '(?:/.*)?' : '';
  let source: string;
  if (anchored || hasSlash) {
    // Root-relative (to the attributes file's directory).
    source = `^${prefix}${body}${tail}$`;
  } else {
    // No slash → match the basename at any depth beneath baseDir.
    source = `^${prefix}(?:.*/)?${body}${tail}$`;
  }
  return new RegExp(source);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parse `.gitattributes` content into a matcher for `linguist-generated`.
 * `baseDir` is the directory the file lives in (posix, no trailing slash); ''
 * for the repo root. Nested `.gitattributes` are supported by parsing each with
 * its own `baseDir` and OR-ing the resulting matchers (see
 * {@link combineGitAttributes}).
 */
export function parseGitAttributes(content: string, baseDir = ''): GitAttributesMatcher {
  const rules: GitAttrRule[] = [];
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    const pattern = parts[0];
    if (pattern === undefined) continue;
    for (const attr of parts.slice(1)) {
      let set: boolean | undefined;
      if (attr === 'linguist-generated' || attr === 'linguist-generated=true') set = true;
      else if (attr === '-linguist-generated' || attr === 'linguist-generated=false') set = false;
      if (set === undefined) continue;
      rules.push({ pattern, regex: globToRegExp(pattern, baseDir), set });
    }
  }

  return {
    isGenerated(path: string): boolean {
      const posix = path.replace(/\\/g, '/');
      let result = false;
      // Later matching patterns override earlier ones (git per-attribute rule).
      for (const rule of rules) {
        if (rule.regex.test(posix)) result = rule.set;
      }
      return result;
    },
    matchingPattern(path: string): string | undefined {
      const posix = path.replace(/\\/g, '/');
      let match: string | undefined;
      for (const rule of rules) {
        if (rule.regex.test(posix) && rule.set) match = rule.pattern;
        else if (rule.regex.test(posix) && !rule.set) match = undefined;
      }
      return match;
    },
  };
}

/**
 * Combine several parsed `.gitattributes` matchers (e.g. root + nested) into
 * one. Deeper files' rules take precedence, matching git's nearest-file-wins
 * ordering; callers should pass matchers in shallow→deep order.
 */
export function combineGitAttributes(
  matchers: readonly GitAttributesMatcher[],
): GitAttributesMatcher {
  return {
    isGenerated(path: string): boolean {
      let result = false;
      for (const m of matchers) {
        if (m.matchingPattern(path) !== undefined) result = m.isGenerated(path);
        else if (m.isGenerated(path)) result = true;
      }
      return result;
    },
    matchingPattern(path: string): string | undefined {
      let match: string | undefined;
      for (const m of matchers) {
        const p = m.matchingPattern(path);
        if (p !== undefined) match = p;
      }
      return match;
    },
  };
}

// ---------------------------------------------------------------------------
// Rename detection + git-similarity fallback
// ---------------------------------------------------------------------------

/**
 * Line-based similarity in [0, 1], a coarse stand-in for git diffcore-rename's
 * content similarity. Computed as the size of the multiset intersection of
 * lines over the size of the larger file (so identical files score 1.0, wholly
 * different files 0.0). Good enough to gate the ≥50% rename fallback.
 */
export function lineSimilarity(a: string, b: string): number {
  const linesA = a.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  const linesB = b.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  if (linesA.length === 0 && linesB.length === 0) return 1;
  if (linesA.length === 0 || linesB.length === 0) return 0;

  const counts = new Map<string, number>();
  for (const l of linesA) counts.set(l, (counts.get(l) ?? 0) + 1);
  let shared = 0;
  for (const l of linesB) {
    const c = counts.get(l);
    if (c && c > 0) {
      shared++;
      counts.set(l, c - 1);
    }
  }
  return shared / Math.max(linesA.length, linesB.length);
}

/** git diffcore-rename's default similarity threshold. */
export const RENAME_SIMILARITY_THRESHOLD = 0.5;

// ---------------------------------------------------------------------------
// Format / whitespace-only detection via AST equivalence
// ---------------------------------------------------------------------------

/**
 * A normalized structural signature of source text: the sequence of named node
 * kinds in document order, PLUS the source text of each named leaf (identifiers,
 * literals, operators). Positions and whitespace/trivia are ignored, but token
 * *values* are not — so a change from `return 1` to `return 2` (same kinds,
 * different literal) yields a DIFFERENT signature, while pure reformatting
 * yields the SAME signature. Two texts with the same signature are
 * AST-equivalent modulo formatting. Returns `undefined` if the text can't parse.
 */
export function astSignature(language: SupportedLanguage, text: string): string | undefined {
  return computeAstSignature(language, text, {})?.sig;
}

/** Options for {@link computeAstSignature}. */
interface SignatureOptions {
  /**
   * When true, identifier leaf VALUES are replaced with a placeholder so a
   * pure rename (same structure, different names) yields the SAME signature.
   * Literals keep their value, so a changed literal still registers. Used by
   * move/refactor detection to recognize a moved-and-renamed declaration.
   */
  normalizeIdentifiers?: boolean;
}

/** Tree-sitter leaf kinds that are identifiers (normalized when requested). */
const IDENTIFIER_KINDS = new Set([
  'identifier',
  'type_identifier',
  'property_identifier',
  'shorthand_property_identifier',
  'shorthand_property_identifier_pattern',
  'private_property_identifier',
]);

/**
 * Compute an AST signature and its token count. The signature is the sequence
 * of named node kinds in document order plus each named leaf's value (see
 * {@link astSignature}); with `normalizeIdentifiers`, identifier values collapse
 * to a placeholder. Returns `undefined` if the text can't parse.
 */
function computeAstSignature(
  language: SupportedLanguage,
  text: string,
  opts: SignatureOptions,
): { sig: string; tokens: number } | undefined {
  let root;
  try {
    root = parse(language, text).root();
  } catch {
    return undefined;
  }
  const parts: string[] = [];
  const walk = (node: SgNode): void => {
    for (const child of node.children_nodes()) {
      if (!child.isNamed()) continue;
      const namedChildren = child.children_nodes().filter((c: SgNode) => c.isNamed());
      if (namedChildren.length === 0) {
        // Named leaf — capture its value so literal/identifier edits register,
        // except identifiers when normalizing (so a rename does not register).
        const kind = child.kind();
        const value =
          opts.normalizeIdentifiers && IDENTIFIER_KINDS.has(kind) ? '$ID' : child.text();
        parts.push(`${kind}:${value}`);
      } else {
        parts.push(child.kind());
        walk(child);
      }
    }
  };
  walk(root);
  return { sig: parts.join('>'), tokens: parts.length };
}

/**
 * Distinguish a whitespace-only change from a broader reformat, given the
 * pre/post text (already known to be AST-equivalent).
 *
 *  - `whitespace`: identical after collapsing only spaces/tabs — i.e. line
 *    structure is unchanged and only intra-line spacing moved.
 *  - `format`:    line breaks were added/removed or code was reindented (the
 *    texts differ once newlines are considered), but the AST is unchanged.
 */
function whitespaceVsFormat(before: string, after: string): NoiseKind {
  const stripSpaces = (s: string): string => s.replace(/[ \t]+/g, '');
  return stripSpaces(before) === stripSpaces(after) ? 'whitespace' : 'format';
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Build a `NoiseClassification` with structural provenance and a reason. */
function noise(kind: NoiseKind, reason: string): NoiseClassification {
  return { kind, reason, provenance: 'structural' };
}

/**
 * Classify a single file's mechanical noise, or return `undefined` when it is
 * substantive. Order of precedence: rename → generated → format/whitespace.
 *
 * For format/whitespace we need the pre-change text; it is reconstructed from
 * the same patch (removed+context = old side). Requires the file's language to
 * be in `availableLanguages` for the AST comparison; otherwise it is skipped
 * (no false positives from an unparsed file).
 */
export function classifyFile(
  file: AnalysisFile,
  ctx: NoiseContext = {},
): NoiseClassification | undefined {
  // 1. Rename — GitHub status is authoritative.
  if (file.status === 'renamed' || file.status === 'copied') {
    const from = file.previousPath ?? '(unknown)';
    return noise(
      'rename',
      `Renamed from ${from} to ${file.path} (GitHub status: ${file.status}).`,
    );
  }

  // 1b. Rename — similarity fallback for a split delete+add GitHub didn't pair.
  if (file.status === 'added' && ctx.allFiles) {
    const addedContent = reconstructNewContent(file).text;
    if (addedContent.length > 0) {
      for (const other of ctx.allFiles) {
        if (other.status !== 'removed') continue;
        const removedContent = oldContentFromPatch(other);
        if (removedContent.length === 0) continue;
        const sim = lineSimilarity(removedContent, addedContent);
        if (sim >= RENAME_SIMILARITY_THRESHOLD) {
          const pct = Math.round(sim * 100);
          return noise(
            'rename',
            `Likely rename from ${other.path} (${pct}% line similarity ≥ ${Math.round(
              RENAME_SIMILARITY_THRESHOLD * 100,
            )}% threshold); reported as split add/delete.`,
          );
        }
      }
    }
  }

  // 2. Generated — .gitattributes override first (repo intent), then rule table.
  if (ctx.gitattributes?.isGenerated(file.path)) {
    const pat = ctx.gitattributes.matchingPattern(file.path);
    return noise(
      'generated',
      pat
        ? `Marked linguist-generated in .gitattributes (pattern "${pat}").`
        : 'Marked linguist-generated in .gitattributes.',
    );
  }
  const genReason = generatedReasonForPath(file.path);
  if (genReason) return noise('generated', genReason);

  // 2b. Generated by CONTENT — a generator banner comment or minified output the
  //     path rules missed. Prefer the full fetched file text (markers live in
  //     the head, which a partial patch may omit); fall back to the new side of
  //     the patch. Skipped for removed files (nothing to inspect).
  if (file.status !== 'removed') {
    const contentForMarkers =
      file.content !== undefined && file.content.length > 0
        ? file.content
        : reconstructNewContent(file).text;
    const contentReason = generatedReasonForContent(file.path, contentForMarkers);
    if (contentReason) return noise('generated', contentReason);
  }

  // 3. Format / whitespace-only — AST equivalence on modified files.
  if (file.status === 'modified' && file.patch) {
    const language = detectLanguage(file.path);
    if (language && ctx.availableLanguages?.has(language)) {
      const after = reconstructNewContent(file).text;
      const before = oldContentFromPatch(file);
      if (before.length > 0 && after.length > 0) {
        const sigBefore = astSignature(language, before);
        const sigAfter = astSignature(language, after);
        if (sigBefore !== undefined && sigAfter !== undefined && sigBefore === sigAfter) {
          const kind = whitespaceVsFormat(before, after);
          return noise(
            kind,
            kind === 'whitespace'
              ? 'Whitespace-only change (identical AST and identical non-whitespace content).'
              : 'Formatting-only change (identical AST; layout differs).',
          );
        }
      }
    }
  }

  return undefined;
}

/**
 * Reconstruct the pre-change ("old side") text of a file from its unified-diff
 * patch: removed + context lines, in order. Mirror of `reconstructNewContent`.
 */
export function oldContentFromPatch(file: AnalysisFile): string {
  if (!file.patch) return '';
  const out: string[] = [];
  for (const line of file.patch.split('\n')) {
    if (
      line.startsWith('@@') ||
      line.startsWith('diff ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('\\ ')
    ) {
      continue;
    }
    if (line.startsWith('-')) out.push(line.slice(1));
    else if (line.startsWith('+')) continue;
    else if (line.startsWith(' ')) out.push(line.slice(1));
    else out.push(line);
  }
  return out.join('\n');
}

/**
 * Classify every file in a PR, returning a map from file path to its noise
 * classification (only for files judged mechanical). Substantive files are
 * absent from the map. This is what the offscreen pipeline uses to annotate
 * chunks: a chunk inherits its file's classification.
 */
export function classifyFiles(
  files: readonly AnalysisFile[],
  ctx: Omit<NoiseContext, 'allFiles'> = {},
): Map<string, NoiseClassification> {
  const out = new Map<string, NoiseClassification>();
  const fullCtx: NoiseContext = { ...ctx, allFiles: files };
  for (const file of files) {
    const classification = classifyFile(file, fullCtx);
    if (classification) out.set(file.path, classification);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Move / refactor detection (chunk-level, PR-wide)
//
// A declaration that was DELETED in one file and appears (added) in another is
// a relocation, not new logic — low review value, so demote it (RefactorInsight
// auto-folds the same refactorings). Two tiers, both from the AST only:
//   - MOVED verbatim  — the new declaration's AST signature exactly matches a
//                       removed declaration elsewhere (identical code relocated).
//   - MOVED + renamed — signatures match once identifiers are normalized (same
//                       structure, only names changed).
// Cross-file only (a match in a DIFFERENT path), which sidesteps same-file
// position ambiguity and the far more common in-place edit. A minimum signature
// size guards against tiny/boilerplate declarations matching spuriously.
// ---------------------------------------------------------------------------

/**
 * Top-level node kinds treated as a relocatable declaration. `export`-wrapped
 * declarations are considered via their inner kind but keyed on the full
 * top-level text (matching how U4 captures a chunk's `code`).
 */
const MOVABLE_DECL_KINDS = new Set([
  'function_declaration',
  'generator_function_declaration',
  'class_declaration',
  'abstract_class_declaration',
  'interface_declaration',
  'type_alias_declaration',
  'enum_declaration',
  'lexical_declaration',
  'variable_declaration',
  'method_definition',
]);

/** Minimum AST-signature token count for a declaration to be move-matchable. */
const MIN_MOVE_SIG_TOKENS = 12;

/** One relocatable declaration extracted from a file's old side. */
interface RemovedDecl {
  path: string;
  name?: string;
}

/** Extract relocatable top-level declarations from `text`, with signatures. */
function extractMovableDeclarations(
  language: SupportedLanguage,
  text: string,
): Array<{ exact: string; shape: string; tokens: number; name?: string }> {
  let root;
  try {
    root = parse(language, text).root();
  } catch {
    return [];
  }
  const out: Array<{ exact: string; shape: string; tokens: number; name?: string }> = [];
  for (const node of root.children_nodes()) {
    if (!node.isNamed()) continue;
    let declNode = node;
    if (node.kind() === 'export_statement') {
      const inner = node
        .children_nodes()
        .find((c: SgNode) => c.isNamed() && c.kind() !== 'export' && c.kind() !== 'string');
      if (!inner) continue;
      declNode = inner;
    }
    if (!MOVABLE_DECL_KINDS.has(declNode.kind())) continue;
    // Key on the FULL top-level text (incl any `export`) so it matches a chunk's
    // captured `code`, which U4 takes from the top-level node.
    const nodeText = node.text();
    const exact = computeAstSignature(language, nodeText, {});
    const shape = computeAstSignature(language, nodeText, { normalizeIdentifiers: true });
    if (!exact || !shape || exact.tokens < MIN_MOVE_SIG_TOKENS) continue;
    const nameField = declNode.field('name');
    const decl: { exact: string; shape: string; tokens: number; name?: string } = {
      exact: exact.sig,
      shape: shape.sig,
      tokens: exact.tokens,
    };
    if (nameField) decl.name = nameField.text();
    out.push(decl);
  }
  return out;
}

/** Push `value` into the array at `key`, creating it if absent. */
function pushInto<T>(map: Map<string, T[]>, key: string, value: T): void {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

/**
 * Detect chunks whose code was MOVED (optionally with a rename) from elsewhere
 * in the PR, returning a map from chunk id to a `moved` {@link NoiseClassification}.
 *
 * Builds an index of declarations removed across the PR (each file's old side),
 * then matches each chunk's new-side `code` against it — first by exact AST
 * signature (verbatim move), then by identifier-normalized signature (move +
 * rename). Only cross-file matches count. Chunks with no `code`, an unsupported
 * language, or a below-threshold signature are skipped, so this never
 * false-positives on small in-place edits.
 */
export function classifyMovedChunks(
  chunks: readonly Chunk[],
  files: readonly AnalysisFile[],
  ctx: { availableLanguages?: ReadonlySet<string> } = {},
): Map<string, NoiseClassification> {
  const out = new Map<string, NoiseClassification>();
  const available = ctx.availableLanguages;
  if (!available) return out;

  // 1. Index removed declarations across the PR, by exact and by shape signature.
  const byExact = new Map<string, RemovedDecl[]>();
  const byShape = new Map<string, RemovedDecl[]>();
  for (const file of files) {
    const language = detectLanguage(file.path);
    if (!language || !available.has(language)) continue;
    const oldText = oldContentFromPatch(file);
    if (oldText.length === 0) continue;
    for (const decl of extractMovableDeclarations(language, oldText)) {
      const entry: RemovedDecl = decl.name !== undefined ? { path: file.path, name: decl.name } : { path: file.path };
      pushInto(byExact, decl.exact, entry);
      pushInto(byShape, decl.shape, entry);
    }
  }
  if (byExact.size === 0) return out;

  // 2. Match each substantive chunk's new-side code against the removed index.
  for (const chunk of chunks) {
    if (chunk.code === undefined) continue;
    const language = detectLanguage(chunk.path);
    if (!language || !available.has(language)) continue;
    const exact = computeAstSignature(language, chunk.code, {});
    if (!exact || exact.tokens < MIN_MOVE_SIG_TOKENS) continue;

    const exactMatch = byExact.get(exact.sig)?.find((d) => d.path !== chunk.path);
    if (exactMatch) {
      out.set(chunk.id, noise('moved', movedReason(exactMatch, false)));
      continue;
    }
    const shape = computeAstSignature(language, chunk.code, { normalizeIdentifiers: true });
    if (!shape) continue;
    const shapeMatch = byShape.get(shape.sig)?.find((d) => d.path !== chunk.path);
    if (shapeMatch) {
      out.set(chunk.id, noise('moved', movedReason(shapeMatch, true)));
    }
  }
  return out;
}

/** Plain-text reason for a detected move (verbatim vs. renamed). */
function movedReason(from: RemovedDecl, renamed: boolean): string {
  const name = from.name ? ` (${from.name})` : '';
  return renamed
    ? `Moved from ${from.path}${name} with only identifiers renamed — relocated code, low review value.`
    : `Moved unchanged from ${from.path}${name} — identical code relocated, low review value.`;
}
