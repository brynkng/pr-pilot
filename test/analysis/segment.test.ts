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
import { fsGrammarLoader } from './_grammars.js';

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
  beforeEach(() => __resetGrammarCacheForTests());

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
    const f = file({ path: 'src/reader.ts', patch: addedFilePatch(source), additions: 12 });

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

  it('segments JSON via the json grammar (single object → structural chunk)', async () => {
    const source = '{\n  "name": "x",\n  "version": "1.0.0"\n}';
    const f = file({ path: 'data/config.json', patch: addedFilePatch(source), additions: 4 });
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

  it('degrades ALL files to text when no grammar loader is supplied (no crash)', async () => {
    const source = 'export function a(){ return 1; }\nexport function b(){ return 2; }';
    const f = file({ path: 'src/a.ts', patch: addedFilePatch(source), additions: 2 });
    const chunks = await segment([f]); // no grammarLoader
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
    });
    const [chunk] = await segmentFile(f, await ensureGrammars(fsGrammarLoader));
    expect(chunk!.previousPath).toBe('src/old.ts');
  });
});
