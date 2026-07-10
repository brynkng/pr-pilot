/**
 * U4 noise tests (plan §U4; Covers AE1 noise portion):
 *  - rename via GitHub status
 *  - rename via similarity fallback when reported as split add/delete
 *  - generated: lockfile / *.min.js / dist/ / nested .gitattributes
 *  - whitespace-only change collapses (AST-equivalent)
 *  - formatting-only change collapses
 *  - every demotion carries a plain-text reason
 *  - substantive files are NOT demoted
 */
import { beforeAll, describe, expect, it } from 'vitest';
import {
  RENAME_SIMILARITY_THRESHOLD,
  classifyFile,
  classifyFiles,
  classifyMovedChunks,
  combineGitAttributes,
  generatedReasonForPath,
  generatedReasonForContent,
  globToRegExp,
  lineSimilarity,
  parseGitAttributes,
  astSignature,
} from '../../src/analysis/noise.js';
import { ensureGrammars, __resetGrammarCacheForTests } from '../../src/analysis/segment.js';
import type { AnalysisFile } from '../../src/analysis/types.js';
import type { Chunk } from '../../src/manifest-model/schema.js';
import { __setAstGrepWasmBytesLoaderForTests } from '../../src/analysis/astgrep.js';
import { fsGrammarLoader, fsAstGrepWasmBytes } from './_grammars.js';

function file(partial: Partial<AnalysisFile> & Pick<AnalysisFile, 'path'>): AnalysisFile {
  return { status: 'modified', additions: 0, deletions: 0, ...partial };
}

/** A modified-file patch given explicit old/new content of equal length. */
function modifyPatch(oldLines: string[], newLines: string[]): string {
  const header = `@@ -1,${oldLines.length} +1,${newLines.length} @@`;
  return [header, ...oldLines.map((l) => `-${l}`), ...newLines.map((l) => `+${l}`)].join('\n');
}

let languages: ReadonlySet<string>;
beforeAll(async () => {
  __resetGrammarCacheForTests();
  __setAstGrepWasmBytesLoaderForTests(fsAstGrepWasmBytes);
  languages = await ensureGrammars(fsGrammarLoader);
});

describe('rename detection', () => {
  it('classifies a GitHub status:renamed file as rename with a reason', () => {
    const c = classifyFile(file({ path: 'src/new.ts', previousPath: 'src/old.ts', status: 'renamed' }));
    expect(c?.kind).toBe('rename');
    expect(c?.reason).toContain('src/old.ts');
    expect(c?.reason).toContain('src/new.ts');
    expect(c?.provenance).toBe('structural');
  });

  it('classifies status:copied as rename', () => {
    const c = classifyFile(file({ path: 'b.ts', previousPath: 'a.ts', status: 'copied' }));
    expect(c?.kind).toBe('rename');
  });

  it('catches a split delete+add rename via ≥50% line similarity', () => {
    const body = [
      'export function compute(a, b) {',
      '  const sum = a + b;',
      '  const product = a * b;',
      '  return { sum, product };',
      '}',
    ];
    const removed = file({
      path: 'src/old-name.ts',
      status: 'removed',
      patch: [`@@ -1,${body.length} +0,0 @@`, ...body.map((l) => `-${l}`)].join('\n'),
    });
    const added = file({
      path: 'src/new-name.ts',
      status: 'added',
      patch: [`@@ -0,0 +1,${body.length} @@`, ...body.map((l) => `+${l}`)].join('\n'),
    });

    const map = classifyFiles([removed, added]);
    const c = map.get('src/new-name.ts');
    expect(c?.kind).toBe('rename');
    expect(c?.reason).toMatch(/Likely rename from src\/old-name\.ts/);
    expect(c?.reason).toContain('similarity');
  });

  it('does NOT treat a wholly-different added file as a rename', () => {
    const removed = file({
      path: 'a.ts',
      status: 'removed',
      patch: ['@@ -1,2 +0,0 @@', '-const alpha = 1;', '-const beta = 2;'].join('\n'),
    });
    const added = file({
      path: 'b.ts',
      status: 'added',
      patch: ['@@ -0,0 +1,2 @@', '+const gamma = 99;', '+function unrelated() {}'].join('\n'),
    });
    const map = classifyFiles([removed, added]);
    expect(map.get('b.ts')).toBeUndefined();
  });

  it('lineSimilarity is 1 for identical, 0 for disjoint', () => {
    expect(lineSimilarity('a\nb\nc', 'a\nb\nc')).toBe(1);
    expect(lineSimilarity('a\nb', 'x\ny')).toBe(0);
    expect(RENAME_SIMILARITY_THRESHOLD).toBe(0.5);
  });
});

describe('generated-file rule table (Linguist reimplementation)', () => {
  it('matches lockfiles by basename', () => {
    expect(generatedReasonForPath('package-lock.json')).toMatch(/lockfile/);
    expect(generatedReasonForPath('frontend/yarn.lock')).toMatch(/lockfile/);
    expect(generatedReasonForPath('Cargo.lock')).toMatch(/lockfile/);
    expect(generatedReasonForPath('go.sum')).toMatch(/lockfile/);
  });

  it('matches *.min.js and source maps by suffix', () => {
    expect(generatedReasonForPath('static/app.min.js')).toMatch(/Minified/);
    expect(generatedReasonForPath('static/app.js.map')).toMatch(/Source map/);
  });

  it('matches dist/ and vendor/ and node_modules/ by path', () => {
    expect(generatedReasonForPath('dist/bundle.js')).toMatch(/dist\//);
    expect(generatedReasonForPath('pkg/dist/x.js')).toMatch(/dist\//);
    expect(generatedReasonForPath('vendor/lib.go')).toMatch(/vendor\//);
    expect(generatedReasonForPath('node_modules/left-pad/index.js')).toMatch(/node_modules/);
  });

  it('matches generated protobuf and snapshot suffixes', () => {
    expect(generatedReasonForPath('api/service.pb.go')).toMatch(/protobuf/);
    expect(generatedReasonForPath('gen/thing_pb2.py')).toMatch(/protobuf/);
    expect(generatedReasonForPath('__snapshots__/App.test.js.snap')).toBeTruthy();
  });

  it('returns undefined for an ordinary source file', () => {
    expect(generatedReasonForPath('src/auth/session.ts')).toBeUndefined();
  });

  it('classifies a generated file through classifyFile with structural provenance', () => {
    const c = classifyFile(file({ path: 'package-lock.json', status: 'modified' }));
    expect(c?.kind).toBe('generated');
    expect(c?.provenance).toBe('structural');
    expect(c?.reason.length).toBeGreaterThan(0);
  });
});

describe('.gitattributes linguist-generated', () => {
  it('marks a path listed as linguist-generated at the repo root', () => {
    const m = parseGitAttributes('src/schema.g.ts linguist-generated=true\n');
    expect(m.isGenerated('src/schema.g.ts')).toBe(true);
    expect(m.isGenerated('src/other.ts')).toBe(false);
    expect(m.matchingPattern('src/schema.g.ts')).toBe('src/schema.g.ts');
  });

  it('supports glob patterns and bare-attribute form', () => {
    const m = parseGitAttributes('*.pb.go linguist-generated\ngenerated/** linguist-generated\n');
    expect(m.isGenerated('api/user.pb.go')).toBe(true);
    expect(m.isGenerated('generated/deep/nested/file.ts')).toBe(true);
    expect(m.isGenerated('src/app.ts')).toBe(false);
  });

  it('honors a nested .gitattributes via combineGitAttributes and baseDir', () => {
    // Root marks nothing generated; a nested packages/ui/.gitattributes marks
    // its own generated/ dir. The nested rule must apply under packages/ui/.
    const root = parseGitAttributes('# nothing here\n', '');
    const nested = parseGitAttributes('generated/** linguist-generated\n', 'packages/ui');
    const combined = combineGitAttributes([root, nested]);
    expect(combined.isGenerated('packages/ui/generated/types.ts')).toBe(true);
    expect(combined.isGenerated('packages/ui/src/index.ts')).toBe(false);
    // A same-named dir OUTSIDE the nested base must NOT match.
    expect(combined.isGenerated('packages/api/generated/types.ts')).toBe(false);
  });

  it('lets a later -linguist-generated unset an earlier match', () => {
    const m = parseGitAttributes('*.json linguist-generated\nfixtures/*.json -linguist-generated\n');
    expect(m.isGenerated('data/x.json')).toBe(true);
    expect(m.isGenerated('fixtures/sample.json')).toBe(false);
  });

  it('classifyFile prefers a .gitattributes generated match with its pattern in the reason', () => {
    const gitattributes = parseGitAttributes('src/gen/*.ts linguist-generated\n');
    const c = classifyFile(file({ path: 'src/gen/api.ts', status: 'modified' }), { gitattributes });
    expect(c?.kind).toBe('generated');
    expect(c?.reason).toContain('.gitattributes');
    expect(c?.reason).toContain('src/gen/*.ts');
  });

  it('globToRegExp: basename patterns match at any depth; anchored patterns do not', () => {
    expect(globToRegExp('*.min.js', '').test('a/b/c.min.js')).toBe(true);
    expect(globToRegExp('/dist/x.js', '').test('dist/x.js')).toBe(true);
    expect(globToRegExp('/dist/x.js', '').test('sub/dist/x.js')).toBe(false);
  });
});

describe('format / whitespace-only detection (AST equivalence)', () => {
  it('collapses a whitespace-only change to kind "whitespace"', () => {
    const oldLines = ['function f(){return 1;}'];
    const newLines = ['function    f(){   return 1;   }'];
    const c = classifyFile(
      file({ path: 'src/f.ts', status: 'modified', patch: modifyPatch(oldLines, newLines) }),
      { availableLanguages: languages },
    );
    expect(c?.kind).toBe('whitespace');
    expect(c?.reason).toMatch(/[Ww]hitespace-only/);
  });

  it('collapses a reformat (added blank lines / reindent) to kind "format"', () => {
    // Same tokens, different layout (a real newline is inserted) → format.
    const oldLines = ['function f(){ return 1; }'];
    const newLines = ['function f() {', '  return 1;', '}'];
    const c = classifyFile(
      file({ path: 'src/f.ts', status: 'modified', patch: modifyPatch(oldLines, newLines) }),
      { availableLanguages: languages },
    );
    expect(c?.kind).toBe('format');
    expect(c?.reason).toMatch(/[Ff]ormatting-only/);
  });

  it('does NOT collapse a semantically-meaningful change', () => {
    const oldLines = ['function f(){ return 1; }'];
    const newLines = ['function f(){ return 2; }']; // 1 -> 2 changes the AST tokens
    const c = classifyFile(
      file({ path: 'src/f.ts', status: 'modified', patch: modifyPatch(oldLines, newLines) }),
      { availableLanguages: languages },
    );
    expect(c).toBeUndefined();
  });

  it('astSignature ignores whitespace but reflects structural change', () => {
    const a = astSignature('typescript', 'function f(){ return 1; }');
    const b = astSignature('typescript', 'function   f(){   return 1; }');
    const c = astSignature('typescript', 'class C { m(){} }');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('content-based generated detection (banner markers + minified sniff)', () => {
  it('flags a Go "Code generated … DO NOT EDIT" banner', () => {
    const reason = generatedReasonForContent(
      'api/gen.go',
      '// Code generated by protoc-gen-go. DO NOT EDIT.\npackage api\n',
    );
    expect(reason).toMatch(/do not edit/i);
  });

  it('flags an @generated marker', () => {
    const reason = generatedReasonForContent('src/schema.ts', '/**\n * @generated\n */\nexport const x = 1;\n');
    expect(reason).toMatch(/@generated/);
  });

  it('flags minified JS by average line length > 110', () => {
    const longLine = `const x=${'a+'.repeat(120)}1;`;
    const reason = generatedReasonForContent('bundle.js', longLine);
    expect(reason).toMatch(/minified/i);
  });

  it('does NOT flag normal source with short lines and no marker', () => {
    const src = 'export function add(a: number, b: number) {\n  return a + b;\n}\n';
    expect(generatedReasonForContent('src/math.ts', src)).toBeUndefined();
  });

  it('does NOT apply the minified sniff to non-JS/CSS languages', () => {
    const longLine = `${'x '.repeat(200)}`;
    expect(generatedReasonForContent('data.md', longLine)).toBeUndefined();
  });

  it('classifyFile demotes a banner-marked file as generated with a reason', () => {
    const c = classifyFile(
      file({
        path: 'api/gen.go',
        status: 'added',
        content: '// Code generated by protoc-gen-go. DO NOT EDIT.\npackage api\n',
      }),
    );
    expect(c?.kind).toBe('generated');
    expect(c?.reason).toMatch(/do not edit/i);
  });
});

describe('every demotion carries a reason; substantive files are not demoted', () => {
  it('all classifications in a mixed PR have non-empty reasons', () => {
    const files: AnalysisFile[] = [
      file({ path: 'package-lock.json', status: 'modified' }),
      file({ path: 'dist/bundle.min.js', status: 'modified' }),
      file({ path: 'src/moved.ts', previousPath: 'src/orig.ts', status: 'renamed' }),
      file({ path: 'src/feature.ts', status: 'modified', additions: 40, deletions: 2 }),
    ];
    const map = classifyFiles(files, { availableLanguages: languages });
    // The three mechanical files are demoted; the substantive one is not.
    expect(map.has('package-lock.json')).toBe(true);
    expect(map.has('dist/bundle.min.js')).toBe(true);
    expect(map.has('src/moved.ts')).toBe(true);
    expect(map.has('src/feature.ts')).toBe(false);
    for (const [, classification] of map) {
      expect(classification.reason.trim().length).toBeGreaterThan(0);
      expect(classification.provenance).toBe('structural');
    }
  });
});

describe('classifyMovedChunks (move / refactor detection)', () => {
  const FN = [
    'function computeTotal(items) {',
    '  let total = 0;',
    '  for (const item of items) {',
    '    total += item.price * item.quantity;',
    '  }',
    '  return total;',
    '}',
  ];
  /** The same function with every identifier renamed (structure unchanged). */
  const FN_RENAMED = [
    'function computeSum(entries) {',
    '  let sum = 0;',
    '  for (const entry of entries) {',
    '    sum += entry.cost * entry.count;',
    '  }',
    '  return sum;',
    '}',
  ];

  /** A file whose OLD side contains `lines` (a pure deletion of that block). */
  const removedFile = (path: string, lines: string[]): AnalysisFile =>
    file({ path, patch: modifyPatch(lines, []) });

  /** A new-side chunk carrying `code` for `path`. */
  const chunk = (id: string, path: string, code: string): Chunk => ({
    id,
    contentHash: `sha256:${id}`,
    path,
    title: id,
    code,
    signals: [],
    provenance: 'structural',
  });

  it('demotes a verbatim cross-file move as noise "moved"', () => {
    const files = [removedFile('src/old.ts', FN)];
    const chunks = [chunk('src/new.ts#0', 'src/new.ts', FN.join('\n'))];
    const moved = classifyMovedChunks(chunks, files, { availableLanguages: languages });
    const c = moved.get('src/new.ts#0');
    expect(c?.kind).toBe('moved');
    expect(c?.reason).toMatch(/moved unchanged from src\/old\.ts/i);
    expect(c?.reason).toContain('computeTotal');
    expect(c?.provenance).toBe('structural');
  });

  it('detects a move where only identifiers were renamed', () => {
    const files = [removedFile('src/old.ts', FN)];
    const chunks = [chunk('src/new.ts#0', 'src/new.ts', FN_RENAMED.join('\n'))];
    const moved = classifyMovedChunks(chunks, files, { availableLanguages: languages });
    const c = moved.get('src/new.ts#0');
    expect(c?.kind).toBe('moved');
    expect(c?.reason).toMatch(/identifiers renamed/i);
  });

  it('does NOT flag an in-place edit (match only within the same file)', () => {
    // The function is removed from AND re-added to the same path → not a move.
    const files = [removedFile('src/same.ts', FN)];
    const chunks = [chunk('src/same.ts#0', 'src/same.ts', FN.join('\n'))];
    const moved = classifyMovedChunks(chunks, files, { availableLanguages: languages });
    expect(moved.has('src/same.ts#0')).toBe(false);
  });

  it('does NOT flag a tiny declaration below the signature-size threshold', () => {
    const tiny = ['const answer = 42;'];
    const files = [removedFile('src/old.ts', tiny)];
    const chunks = [chunk('src/new.ts#0', 'src/new.ts', tiny.join('\n'))];
    const moved = classifyMovedChunks(chunks, files, { availableLanguages: languages });
    expect(moved.has('src/new.ts#0')).toBe(false);
  });

  it('emits nothing when no grammars are available', () => {
    const files = [removedFile('src/old.ts', FN)];
    const chunks = [chunk('src/new.ts#0', 'src/new.ts', FN.join('\n'))];
    expect(classifyMovedChunks(chunks, files, {}).size).toBe(0);
    expect(classifyMovedChunks(chunks, files, { availableLanguages: new Set() }).size).toBe(0);
  });
});
