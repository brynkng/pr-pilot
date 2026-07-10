/**
 * U4 segmentation tests (plan §U4; Covers AE1 noise/segmentation portion):
 *  - JS/TS file segments into expected chunks
 *  - unsupported language degrades to a single text chunk (no crash)
 *  - file with omitted patch degrades to a whole-file chunk
 *  - content hash is over RAW bytes (a formatting change alters the hash)
 *  - grammar loader absent → everything degrades to text (no crash)
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  __resetGrammarCacheForTests,
  contentHash,
  detectLanguage,
  reconstructNewContent,
  segment,
  segmentFile,
  ensureGrammars,
} from '../../src/analysis/segment.js';
import type { AnalysisFile } from '../../src/analysis/types.js';
import { __setAstGrepWasmBytesLoaderForTests } from '../../src/analysis/astgrep.js';
import { fsGrammarLoader, fsAstGrepWasmBytes } from './_grammars.js';

/** Build a unified-diff patch that adds every line of `content` (new file). */
function addedFilePatch(content: string): string {
  const lines = content.split('\n');
  const header = `@@ -0,0 +1,${lines.length} @@`;
  return [header, ...lines.map((l) => `+${l}`)].join('\n');
}

function file(partial: Partial<AnalysisFile> & Pick<AnalysisFile, 'path'>): AnalysisFile {
  return {
    status: 'added',
    additions: 1,
    deletions: 0,
    ...partial,
  };
}

describe('detectLanguage', () => {
  it('maps the bounded language set and returns undefined otherwise', () => {
    expect(detectLanguage('src/a.ts')).toBe('typescript');
    expect(detectLanguage('src/a.mts')).toBe('typescript');
    expect(detectLanguage('src/a.d.ts')).toBe('typescript');
    expect(detectLanguage('src/a.tsx')).toBe('tsx');
    expect(detectLanguage('src/a.js')).toBe('javascript');
    expect(detectLanguage('src/a.jsx')).toBe('javascript');
    expect(detectLanguage('src/a.mjs')).toBe('javascript');
    expect(detectLanguage('data/a.json')).toBe('json');
    expect(detectLanguage('main.py')).toBeUndefined();
    expect(detectLanguage('README.md')).toBeUndefined();
    expect(detectLanguage('Makefile')).toBeUndefined();
  });
});

describe('reconstructNewContent', () => {
  it('keeps added + context lines, drops removed lines and metadata', () => {
    const patch = [
      '@@ -1,3 +1,3 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      ' const c = 4;',
    ].join('\n');
    const { text, fromPatch } = reconstructNewContent(file({ path: 'x.ts', patch }));
    expect(fromPatch).toBe(true);
    expect(text).toBe('const a = 1;\nconst b = 3;\nconst c = 4;');
  });

  it('reports fromPatch=false when no patch present', () => {
    const { fromPatch } = reconstructNewContent(file({ path: 'x.bin' }));
    expect(fromPatch).toBe(false);
  });

  it('maps each reconstructed line to its TRUE new-file line via the hunk header', () => {
    // New side starts at line 10; a removed line consumes no new-file line.
    const patch = [
      '@@ -1,2 +10,3 @@',
      ' const kept = 1;', // context  → new line 10
      '-const gone = 2;', // removed  → (no new line)
      '+const added = 3;', // added   → new line 11
      '+const more = 4;', // added    → new line 12
    ].join('\n');
    const { text, lineMap } = reconstructNewContent(file({ path: 'x.ts', patch }));
    expect(text).toBe('const kept = 1;\nconst added = 3;\nconst more = 4;');
    expect(lineMap).toEqual([10, 11, 12]);
  });

  it('resets the new-file counter at each hunk header', () => {
    const patch = [
      '@@ -1,1 +1,1 @@',
      '+first',
      '@@ -20,1 +30,2 @@',
      '+twentieth',
      '+thirty-first',
    ].join('\n');
    const { lineMap } = reconstructNewContent(file({ path: 'x.ts', patch }));
    expect(lineMap).toEqual([1, 30, 31]);
  });
});

describe('contentHash (raw bytes, KTD5)', () => {
  it('is a sha256 hex string and differs on any byte change incl. whitespace', async () => {
    const a = await contentHash('const x = 1;');
    const b = await contentHash('const x = 1;'); // identical
    const c = await contentHash('const  x = 1;'); // extra space (formatting)
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c); // raw-byte hash is sensitive to whitespace by design
  });
});

describe('segment (structural, WASM)', () => {
  beforeEach(() => {
    __resetGrammarCacheForTests();
    __setAstGrepWasmBytesLoaderForTests(fsAstGrepWasmBytes);
  });

  it('segments a TS file into imports + per-declaration chunks', async () => {
    const source = [
      "import { z } from 'zod';",
      "import fs from 'node:fs';",
      '',
      'export function parse(input: string): number {',
      '  return Number(input);',
      '}',
      '',
      'export class Reader {',
      '  read() { return 1; }',
      '}',
      '',
      'const helper = () => 42;',
    ].join('\n');
    const f = file({ path: 'src/reader.ts', patch: addedFilePatch(source), content: source, additions: 12 });

    const chunks = await segment([f], { grammarLoader: fsGrammarLoader });

    // Imports collapse into one leading chunk; each top-level decl is its own.
    const titles = chunks.map((c) => c.title);
    expect(titles[0]).toMatch(/^Imports \(2\)/);
    expect(titles).toContain('export function parse');
    expect(titles).toContain('export class Reader');
    expect(titles).toContain('helper');
    // 1 imports + 3 declarations.
    expect(chunks).toHaveLength(4);

    // Every chunk carries structural provenance, a stable id, and a raw hash.
    for (const c of chunks) {
      expect(c.provenance).toBe('structural');
      expect(c.path).toBe('src/reader.ts');
      expect(c.id.startsWith('src/reader.ts#')).toBe(true);
      expect(c.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(c.signals).toEqual([]); // no scores yet (U5 ranks)
      expect(c.score).toBeUndefined();
    }
  });

  it('folds leading comments into the following declaration (no comment-only chunks)', async () => {
    const source = [
      '// This is a helper.',
      '// It adds one.',
      'export function addOne(n: number): number {',
      '  return n + 1;',
      '}',
      '',
      'export const answer = 42;',
    ].join('\n');
    const f = file({ path: 'src/x.ts', patch: addedFilePatch(source), content: source, additions: 7 });

    const chunks = await segment([f], { grammarLoader: fsGrammarLoader });

    const titles = chunks.map((c) => c.title);
    // The multi-line comment did NOT become its own line-by-line chunks.
    expect(titles).not.toContain('comment');
    expect(titles).toContain('export function addOne');
    expect(titles).toContain('export answer');
    expect(chunks).toHaveLength(2);

    // The comment reads as part of the function unit: carried in its code, and
    // the chunk starts at the comment's line (1-based new-file line).
    const fn = chunks.find((c) => c.title === 'export function addOne')!;
    expect(fn.code).toContain('This is a helper.');
    expect(fn.code).toContain('It adds one.');
    expect(fn.line).toBe(1);
    expect(fn.endLine).toBe(5);
  });

  it('trims a chunk to its changed lines + context (code + changedRanges), not the whole declaration', async () => {
    // A 17-line function where only line 9 was ADDED. The chunk should show the
    // change plus a little context — not the whole function.
    const content = [
      'export function big(): number {', // 1
      '  const a = 1;', // 2
      '  const b = 2;', // 3
      '  const c = 3;', // 4
      '  const d = 4;', // 5
      '  const e = 5;', // 6
      '  const f = 6;', // 7
      '  const g = 7;', // 8
      '  const NEW = 99;', // 9  <- added
      '  const h = 8;', // 10
      '  const i = 9;', // 11
      '  const j = 10;', // 12
      '  const k = 11;', // 13
      '  const l = 12;', // 14
      '  const m = 13;', // 15
      '  return a;', // 16
      '}', // 17
    ].join('\n');
    // Unified diff: one added line (new line 9), everything else context.
    const patch = [
      '@@ -1,16 +1,17 @@',
      ' export function big(): number {',
      '   const a = 1;',
      '   const b = 2;',
      '   const c = 3;',
      '   const d = 4;',
      '   const e = 5;',
      '   const f = 6;',
      '   const g = 7;',
      '+  const NEW = 99;',
      '   const h = 8;',
      '   const i = 9;',
      '   const j = 10;',
      '   const k = 11;',
      '   const l = 12;',
      '   const m = 13;',
      '   return a;',
      ' }',
    ].join('\n');
    const f = file({ path: 'src/big.ts', patch, content, additions: 1, status: 'modified' });

    const chunks = await segment([f], { grammarLoader: fsGrammarLoader });
    const fn = chunks.find((c) => c.title === 'export function big')!;

    // The chunk still SPANS the whole function (page-driving/ranking context)...
    expect(fn.line).toBe(1);
    expect(fn.endLine).toBe(17);
    // ...but the shown code is trimmed to the changed line + 3 lines of context.
    expect(fn.changedRanges).toEqual([[6, 12]]);
    expect(fn.code).toContain('const NEW = 99;'); // the change
    expect(fn.code).toContain('const e = 5;'); // context (line 6)
    expect(fn.code).not.toContain('const a = 1;'); // line 2 — outside the window
    expect(fn.code).not.toContain('const m = 13;'); // line 15 — outside the window
  });

  it('attaches per-chunk status, change size, and declared symbols for the ranker', async () => {
    const source = [
      'export function addOne(n: number): number {',
      '  return n + 1;',
      '}',
      '',
      'export function double(n: number): number {',
      '  return n * 2;',
      '}',
    ].join('\n');
    const f = file({ path: 'src/math.ts', patch: addedFilePatch(source), content: source, additions: 7 });

    const chunks = await segment([f], { grammarLoader: fsGrammarLoader });
    const addOne = chunks.find((c) => c.title === 'export function addOne')!;
    const double = chunks.find((c) => c.title === 'export function double')!;

    // File-level GitHub status flows onto every chunk (was missing → always "modified").
    expect(addOne.status).toBe('added');
    expect(double.status).toBe('added');
    // Each chunk declares its OWN symbol (not the filename), so the within-PR
    // reference heuristic differs per chunk instead of repeating identically.
    expect(addOne.changedSymbols).toEqual(['addOne']);
    expect(double.changedSymbols).toEqual(['double']);
    // Per-chunk additions are counted from the diff span (each function is 3 lines),
    // not the whole file's total — so two chunks of one file can score differently.
    expect(addOne.additions).toBe(3);
    expect(double.additions).toBe(3);
    // A straight-line function has cyclomatic complexity 1 → omitted (only
    // branch-carrying chunks get the enrichment field).
    expect(addOne.complexity).toBeUndefined();
    expect(double.complexity).toBeUndefined();
  });

  it('attaches cyclomatic complexity for branch-carrying chunks (decision points + 1)', async () => {
    const source = [
      'export function classify(n: number): string {',
      '  if (n < 0) return "neg";',        // +1 (if)
      '  if (n === 0 || n === 1) {',        // +1 (if) +1 (||)
      '    return "small";',
      '  }',
      '  for (let i = 0; i < n; i++) {',    // +1 (for)
      '    if (i % 2 === 0 && i > 2) {}',   // +1 (if) +1 (&&)
      '  }',
      '  return "big";',
      '}',
    ].join('\n');
    const f = file({ path: 'src/classify.ts', patch: addedFilePatch(source), content: source, additions: 10 });

    const chunks = await segment([f], { grammarLoader: fsGrammarLoader });
    const classify = chunks.find((c) => c.title === 'export function classify')!;
    // 6 decision points + 1 = 7.
    expect(classify.complexity).toBe(7);
  });

  it('parses the FULL file and keeps only the declarations the diff touched', async () => {
    // Two functions exist in the file, but the diff only changes the second.
    const source = [
      'export function untouched(n: number): number {',
      '  return n;',
      '}',
      '',
      'export function touched(n: number): number {',
      '  return n * 2;',
      '}',
    ].join('\n');
    // Patch touches only line 6 (inside `touched`). The patch is just the
    // changed-line oracle; the AST comes from `content` (the full file).
    const patch = [
      '@@ -5,2 +5,3 @@',
      ' export function touched(n: number): number {',
      '+  return n * 2;',
      ' }',
    ].join('\n');
    const f = file({ path: 'src/pair.ts', status: 'modified', patch, content: source, additions: 1 });

    const chunks = await segment([f], { grammarLoader: fsGrammarLoader });

    // Only the touched function becomes a chunk; the untouched one is dropped —
    // and it is a REAL whole-function declaration, not an orphaned statement.
    expect(chunks).toHaveLength(1);
    const only = chunks[0]!;
    expect(only.title).toBe('export function touched');
    expect(only.changedSymbols).toEqual(['touched']);
    expect(only.additions).toBe(1);
    expect(only.line).toBe(5);
    expect(only.endLine).toBe(7);
    // Code is the whole function from the real file, not the diff fragment.
    expect(only.code).toContain('export function touched');
    expect(only.code).toContain('return n * 2;');
  });

  it('segments JSON via the json grammar (single object → structural chunk)', async () => {
    const source = '{\n  "name": "x",\n  "version": "1.0.0"\n}';
    const f = file({ path: 'data/config.json', patch: addedFilePatch(source), content: source, additions: 4 });
    const chunks = await segment([f], { grammarLoader: fsGrammarLoader });
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunks[0]!.path).toBe('data/config.json');
    expect(chunks[0]!.provenance).toBe('structural');
  });

  it('degrades an unsupported language to a single whole-file text chunk (no crash)', async () => {
    const source = 'def foo():\n    return 1\n';
    const f = file({ path: 'scripts/main.py', patch: addedFilePatch(source), additions: 2 });
    const chunks = await segment([f], { grammarLoader: fsGrammarLoader });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.title).toBe('scripts/main.py');
    expect(chunks[0]!.path).toBe('scripts/main.py');
    expect(chunks[0]!.contentHash).toMatch(/^sha256:/);
  });

  it('degrades a file with an omitted patch to a whole-file chunk', async () => {
    const f = file({ path: 'assets/logo.png', status: 'modified', additions: 0, deletions: 0 });
    const chunks = await segment([f], { grammarLoader: fsGrammarLoader });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.title).toBe('assets/logo.png');
  });

  it('degrades to a whole-file text chunk when no grammar is available (no crash)', async () => {
    // With no available grammar for the language, segmentation must fall back to
    // a single whole-file chunk. Exercised via segmentFile with an EMPTY grammar
    // set (the real no-loader path) — the module-level grammar runtime is a
    // once-per-process singleton, so we can't rely on a global "unregistered"
    // state here.
    const source = 'export function a(){ return 1; }\nexport function b(){ return 2; }';
    const f = file({ path: 'src/a.ts', patch: addedFilePatch(source), additions: 2 });
    const chunks = await segmentFile(f, new Set());
    expect(chunks).toHaveLength(1); // whole-file fallback
    expect(chunks[0]!.title).toBe('src/a.ts');
  });

  it('carries previousPath onto chunks when the file was renamed', async () => {
    const source = 'export const x = 1;';
    const f = file({
      path: 'src/new.ts',
      previousPath: 'src/old.ts',
      status: 'renamed',
      patch: addedFilePatch(source),
      content: source,
    });
    const [chunk] = await segmentFile(f, await ensureGrammars(fsGrammarLoader));
    expect(chunk!.previousPath).toBe('src/old.ts');
  });
});
