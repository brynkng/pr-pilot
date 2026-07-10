/**
 * Shared helpers for the U6 Reader-UI tests. Builds manifests and mounts the
 * Reader into the dependency-free DOM stub (`test/content/_dom.ts`) that U2
 * established, plus small traversal utilities for asserting on the produced
 * elements/attributes. NOT a `.test.ts`, so vitest's `include` skips it.
 */

import type {
  Chunk,
  NarrativeManifest,
  NoiseClassification,
  Provenance,
  RankingSignal,
} from '../../../src/manifest-model/schema.js';
import { FakeDocument, FakeElement, type FakeShadowRoot } from '../_dom.js';

/** Build a ranking signal with sensible defaults. */
export function signal(over: Partial<RankingSignal> = {}): RankingSignal {
  return {
    id: over.id ?? 'sig',
    kind: over.kind ?? 'precise',
    reason: over.reason ?? 'a reason',
    provenance: over.provenance ?? 'structural',
    ...(over.weight !== undefined ? { weight: over.weight } : {}),
    ...(over.confidence !== undefined ? { confidence: over.confidence } : {}),
  };
}

/** Build a chunk with sensible defaults; pass overrides for the field under test. */
export function chunk(over: Partial<Chunk> & { id: string }): Chunk {
  const base: Chunk = {
    id: over.id,
    contentHash: over.contentHash ?? `hash-${over.id}`,
    path: over.path ?? `src/${over.id}.ts`,
    title: over.title ?? `Chunk ${over.id}`,
    signals: over.signals ?? [],
    provenance: over.provenance ?? 'structural',
  };
  const out: Chunk = {
    ...base,
    ...(over.summary !== undefined ? { summary: over.summary } : {}),
    ...(over.previousPath !== undefined ? { previousPath: over.previousPath } : {}),
    ...(over.score !== undefined ? { score: over.score } : {}),
    ...(over.noise !== undefined ? { noise: over.noise } : {}),
    ...(over.decision !== undefined ? { decision: over.decision } : {}),
    ...(over.confidence !== undefined ? { confidence: over.confidence } : {}),
    ...(over.important !== undefined ? { important: over.important } : {}),
    ...(over.note !== undefined ? { note: over.note } : {}),
  };
  return out;
}

/** A noise classification with defaults. */
export function noise(over: Partial<NoiseClassification> = {}): NoiseClassification {
  return {
    kind: over.kind ?? 'generated',
    reason: over.reason ?? 'generated file',
    provenance: over.provenance ?? 'structural',
    ...(over.confidence !== undefined ? { confidence: over.confidence } : {}),
  };
}

/** Build a manifest from chunks; sequences default to chunk order for both. */
export function manifest(
  chunks: Chunk[],
  over: {
    causalOrder?: string[];
    commitOrder?: string[];
    provenance?: Provenance;
    verdicts?: NarrativeManifest['verdicts'];
  } = {},
): NarrativeManifest {
  const ids = chunks.map((c) => c.id);
  return {
    schemaVersion: 1,
    pr: { owner: 'octocat', repo: 'hello-world', number: 42, headSha: 'a'.repeat(40) },
    chunks,
    sequence: {
      causalOrder: over.causalOrder ?? ids,
      commitOrder: over.commitOrder ?? ids,
    },
    verdicts: over.verdicts ?? [],
  };
}

/** Create a shadow-root container backed by the stub, ready to mount into. */
export function makeContainer(): { doc: FakeDocument; root: FakeShadowRoot } {
  const doc = new FakeDocument();
  const host = doc.createElement('div');
  const root = host.attachShadow({ mode: 'open' }) as unknown as FakeShadowRoot;
  return { doc, root };
}

/** Depth-first walk of a stub element tree, yielding every node. */
export function* walk(el: FakeElement): Generator<FakeElement> {
  yield el;
  for (const c of el.children) yield* walk(c);
}

/** All elements in the tree that carry `attr` (optionally === `value`). */
export function findByAttr(el: FakeElement, attr: string, value?: string): FakeElement[] {
  const out: FakeElement[] = [];
  for (const node of walk(el)) {
    const got = node.getAttribute(attr);
    if (got !== null && (value === undefined || got === value)) out.push(node);
  }
  return out;
}

/** First element carrying `attr` (optionally === `value`), or undefined. */
export function findOneByAttr(el: FakeElement, attr: string, value?: string): FakeElement | undefined {
  return findByAttr(el, attr, value)[0];
}
