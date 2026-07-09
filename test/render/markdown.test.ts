/**
 * U10 self-rendering Markdown fallback tests (plan §U10 / R17).
 *
 *  - manifest → Markdown with a coherent title + narrative;
 *  - each chunk is a collapsible <details> with a working GitHub blob/line anchor;
 *  - ranking reasons (precise/heuristic) are preserved;
 *  - the narrative follows the manifest's causal order;
 *  - mechanical noise is collapsed with its demotion reason;
 *  - PR-derived strings are escaped (no raw markup can break structure / inject).
 */
import { describe, expect, it } from 'vitest';
import { renderManifestMarkdown, chunkBlobUrl } from '../../src/render/markdown.js';
import type {
  Chunk,
  NarrativeManifest,
  NoiseClassification,
  RankingSignal,
} from '../../src/manifest-model/schema.js';

function signal(over: Partial<RankingSignal> = {}): RankingSignal {
  return {
    id: over.id ?? 'sig',
    kind: over.kind ?? 'precise',
    reason: over.reason ?? 'a reason',
    provenance: over.provenance ?? 'structural',
  };
}

function chunk(over: Partial<Chunk> & { id: string }): Chunk {
  const base: Chunk = {
    id: over.id,
    contentHash: over.contentHash ?? `hash-${over.id}`,
    path: over.path ?? over.id.split('#')[0]!,
    title: over.title ?? `Chunk ${over.id}`,
    signals: over.signals ?? [],
    provenance: over.provenance ?? 'structural',
  };
  return {
    ...base,
    ...(over.score !== undefined ? { score: over.score } : {}),
    ...(over.noise !== undefined ? { noise: over.noise } : {}),
    ...(over.summary !== undefined ? { summary: over.summary } : {}),
    ...(over.previousPath !== undefined ? { previousPath: over.previousPath } : {}),
  };
}

function manifest(chunks: Chunk[], causalOrder?: string[]): NarrativeManifest {
  const ids = chunks.map((c) => c.id);
  return {
    schemaVersion: 1,
    pr: { owner: 'octocat', repo: 'hello-world', number: 42, headSha: 'a'.repeat(40) },
    chunks,
    sequence: { causalOrder: causalOrder ?? ids, commitOrder: ids },
    verdicts: [],
  };
}

const noiseClass = (over: Partial<NoiseClassification> = {}): NoiseClassification => ({
  kind: over.kind ?? 'generated',
  reason: over.reason ?? 'generated file',
  provenance: over.provenance ?? 'structural',
});

describe('chunkBlobUrl', () => {
  it('anchors to the 1-based start line encoded in the chunk id', () => {
    const m = manifest([chunk({ id: 'src/a.ts#4', path: 'src/a.ts' })]);
    expect(chunkBlobUrl(m, m.chunks[0]!)).toBe(
      `https://github.com/octocat/hello-world/blob/${'a'.repeat(40)}/src/a.ts#L5`,
    );
  });

  it('links to the file with no line anchor when the id has no usable line', () => {
    const m = manifest([chunk({ id: 'weird-id', path: 'src/b.ts' })]);
    expect(chunkBlobUrl(m, m.chunks[0]!)).toBe(
      `https://github.com/octocat/hello-world/blob/${'a'.repeat(40)}/src/b.ts`,
    );
  });

  it('returns undefined when there is no head sha to pin against', () => {
    const m = manifest([chunk({ id: 'src/a.ts#0' })]);
    (m.pr as { headSha: string }).headSha = '';
    expect(chunkBlobUrl(m, m.chunks[0]!)).toBeUndefined();
  });

  it('honors a custom GitHub base (enterprise)', () => {
    const m = manifest([chunk({ id: 'src/a.ts#0', path: 'src/a.ts' })]);
    expect(chunkBlobUrl(m, m.chunks[0]!, 'https://ghe.example.com')).toBe(
      `https://ghe.example.com/octocat/hello-world/blob/${'a'.repeat(40)}/src/a.ts#L1`,
    );
  });
});

describe('renderManifestMarkdown', () => {
  it('renders a coherent title and per-chunk collapsible sections with anchors', () => {
    const m = manifest([
      chunk({
        id: 'src/auth.ts#4',
        path: 'src/auth.ts',
        title: 'function login',
        score: 90,
        signals: [signal({ reason: 'touches auth', kind: 'precise' })],
      }),
    ]);
    const md = renderManifestMarkdown(m);
    expect(md).toContain('# PR Narrative — octocat/hello-world #42');
    expect(md).toContain('<details>');
    expect(md).toContain('<summary>');
    // Linked, positioned heading with score.
    expect(md).toContain(
      `[function login](https://github.com/octocat/hello-world/blob/${'a'.repeat(40)}/src/auth.ts#L5)`,
    );
    expect(md).toContain('1/1');
    expect(md).toContain('score 90');
    // Ranking reason preserved with its kind label.
    expect(md).toContain('touches auth');
    expect(md).toContain('_(precise)_');
  });

  it('orders the narrative by the causal sequence, not manifest insertion order', () => {
    const m = manifest(
      [
        chunk({ id: 'a', title: 'Alpha' }),
        chunk({ id: 'b', title: 'Bravo' }),
        chunk({ id: 'c', title: 'Charlie' }),
      ],
      ['c', 'a', 'b'], // causal order
    );
    const md = renderManifestMarkdown(m);
    expect(md.indexOf('Charlie')).toBeLessThan(md.indexOf('Alpha'));
    expect(md.indexOf('Alpha')).toBeLessThan(md.indexOf('Bravo'));
  });

  it('collapses mechanical noise into a details block with its reason', () => {
    const m = manifest([
      chunk({ id: 'src/a.ts#0', title: 'real change', score: 5 }),
      chunk({
        id: 'pkg-lock#0',
        path: 'package-lock.json',
        noise: noiseClass({ kind: 'generated', reason: 'lockfile' }),
      }),
    ]);
    const md = renderManifestMarkdown(m);
    expect(md).toContain('Collapsed as mechanical noise (1)');
    expect(md).toContain('`package-lock.json`');
    expect(md).toContain('lockfile');
    expect(md).toContain('_(generated)_');
    // The noise chunk is NOT in the narrative section.
    expect(md).not.toContain('pkg-lock');
  });

  it('escapes attacker-controlled strings so markup cannot break structure or inject', () => {
    const m = manifest([
      chunk({
        id: 'evil#0',
        path: 'src/<img>.ts',
        title: 'Fix <script>alert(1)</script> | boom `code`',
        signals: [signal({ reason: '<b>ranked</b>' })],
      }),
    ]);
    const md = renderManifestMarkdown(m);
    expect(md).not.toContain('<script>');
    expect(md).toContain('&lt;script&gt;');
    expect(md).toContain('&#124;'); // pipe escaped
    expect(md).toContain('&#96;'); // backtick escaped
    expect(md).toContain('&lt;b&gt;ranked&lt;/b&gt;');
  });

  it('renders a coherent doc for an empty PR without crashing', () => {
    const md = renderManifestMarkdown(manifest([]));
    expect(md).toContain('# PR Narrative — octocat/hello-world #42');
    expect(md).toContain('No substantive chunks to review.');
  });

  it('notes a rename when previousPath is present', () => {
    const m = manifest([
      chunk({ id: 'src/new.ts#0', path: 'src/new.ts', previousPath: 'src/old.ts', title: 'moved' }),
    ]);
    const md = renderManifestMarkdown(m);
    expect(md).toContain('_renamed from_ `src/old.ts`');
  });
});
