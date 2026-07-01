/**
 * U1 test scenarios (plan §Implementation Units / U1; Covers AE5):
 *  - valid manifest validates
 *  - malformed (missing required chunk fields) rejected
 *  - unknown future enrichment fields tolerated, not dropped
 *  - provenance enum enforced
 *  - a node with both structural and (simulated) authored values resolves per precedence
 *  - confidence field optional and round-trips
 *  - version present
 */
import { describe, it, expect } from 'vitest';
import {
  MANIFEST_SCHEMA_VERSION,
  PROVENANCE_PRECEDENCE,
  type Chunk,
  type DecisionNode,
  type NarrativeManifest,
} from '../../src/manifest-model/schema.js';
import {
  assertValidManifest,
  findChunk,
  isProvenance,
  isValidConfidence,
  resolveField,
  resolveNode,
  validateManifest,
} from '../../src/manifest-model/validate.js';

/** A minimal, valid structural-only manifest fixture (what v1 emits). */
function validFixture(): NarrativeManifest {
  const chunkA: Chunk = {
    id: 'chunk-a',
    contentHash: 'sha256:aaa',
    path: 'src/auth/session.ts',
    title: 'Session validation',
    summary: 'Tightens session token checks.',
    signals: [
      {
        id: 'auth-path',
        kind: 'precise',
        reason: 'Touches an authentication path (src/auth/**).',
        weight: 10,
        provenance: 'structural',
      },
      {
        id: 'within-pr-refs',
        kind: 'heuristic',
        reason: 'Referenced by 4 other changed files in this PR.',
        weight: 4,
        provenance: 'structural',
      },
    ],
    score: 14,
    decision: { provenance: 'structural' },
    provenance: 'structural',
  };
  const chunkB: Chunk = {
    id: 'chunk-b',
    contentHash: 'sha256:bbb',
    path: 'package-lock.json',
    title: 'Lockfile churn',
    signals: [
      {
        id: 'generated',
        kind: 'precise',
        reason: 'Matches Linguist generated-file rule (lockfile).',
        provenance: 'structural',
      },
    ],
    noise: {
      kind: 'generated',
      reason: 'Generated lockfile; excluded from the narrative floor.',
      provenance: 'structural',
    },
    provenance: 'structural',
  };
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    pr: { owner: 'chartbeat', repo: 'chartbeat', number: 123, headSha: 'deadbeef' },
    chunks: [chunkA, chunkB],
    sequence: {
      causalOrder: ['chunk-a', 'chunk-b'],
      commitOrder: ['chunk-b', 'chunk-a'],
    },
    verdicts: [],
  };
}

describe('validateManifest', () => {
  it('validates a well-formed structural-only manifest', () => {
    const result = validateManifest(validFixture());
    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
    if (result.valid) {
      expect(result.manifest.schemaVersion).toBe(MANIFEST_SCHEMA_VERSION);
      expect(result.manifest.chunks).toHaveLength(2);
    }
  });

  it('requires the schema version to be present', () => {
    const m = validFixture() as unknown as Record<string, unknown>;
    delete m['schemaVersion'];
    const result = validateManifest(m);
    expect(result.valid).toBe(false);
    expect(result.issues.map((i) => i.path)).toContain('schemaVersion');
  });

  it('rejects an unsupported schema version', () => {
    const m = { ...validFixture(), schemaVersion: 999 };
    const result = validateManifest(m);
    expect(result.valid).toBe(false);
    expect(result.issues[0]?.path).toBe('schemaVersion');
  });

  it('rejects a manifest that is not an object', () => {
    for (const bad of [null, undefined, 42, 'nope', []]) {
      expect(validateManifest(bad).valid).toBe(false);
    }
  });

  it('rejects a chunk missing required fields (id, contentHash, path, title, signals)', () => {
    const m = validFixture();
    // Remove required fields from the first chunk.
    m.chunks[0] = { provenance: 'structural' } as unknown as Chunk;
    const result = validateManifest(m);
    expect(result.valid).toBe(false);
    const paths = result.issues.map((i) => i.path);
    expect(paths).toContain('chunks[0].id');
    expect(paths).toContain('chunks[0].contentHash');
    expect(paths).toContain('chunks[0].path');
    expect(paths).toContain('chunks[0].title');
    expect(paths).toContain('chunks[0].signals');
  });

  it('enforces the provenance enum on chunks', () => {
    const m = validFixture();
    (m.chunks[0] as unknown as Record<string, unknown>)['provenance'] = 'made-up';
    const result = validateManifest(m);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === 'chunks[0].provenance')).toBe(true);
  });

  it('requires a provenance tag on each chunk', () => {
    const m = validFixture();
    delete (m.chunks[0] as unknown as Record<string, unknown>)['provenance'];
    const result = validateManifest(m);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === 'chunks[0].provenance')).toBe(true);
  });

  it('enforces the provenance enum on ranking signals', () => {
    const m = validFixture();
    (m.chunks[0]!.signals[0] as unknown as Record<string, unknown>)['provenance'] = 'bogus';
    const result = validateManifest(m);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === 'chunks[0].signals[0].provenance')).toBe(true);
  });

  it('enforces the signal kind label (precise | heuristic)', () => {
    const m = validFixture();
    (m.chunks[0]!.signals[0] as unknown as Record<string, unknown>)['kind'] = 'sorta-precise';
    const result = validateManifest(m);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === 'chunks[0].signals[0].kind')).toBe(true);
  });

  it('tolerates unknown future enrichment fields and does NOT drop them', () => {
    const m = validFixture() as unknown as Record<string, unknown>;
    // Unknown top-level and nested enrichment fields (as a later phase might add).
    m['intentLedger'] = { note: 'from a future phase' };
    (m['chunks'] as Chunk[])[0]!.decision = {
      provenance: 'authored',
      chosen: 'Rewrite the validator',
      // @ts-expect-error deliberately unknown future field
      roleLens: 'security',
    };
    (m['chunks'] as Record<string, unknown>[])[1]!['futureScore'] = 0.42;

    const result = validateManifest(m);
    expect(result.valid).toBe(true);
    if (result.valid) {
      // Unknown fields survive on the returned (same) object.
      expect((result.manifest as unknown as Record<string, unknown>)['intentLedger']).toEqual({
        note: 'from a future phase',
      });
      expect(
        (result.manifest.chunks[0]!.decision as unknown as Record<string, unknown>)['roleLens'],
      ).toBe('security');
      expect(
        (result.manifest.chunks[1] as unknown as Record<string, unknown>)['futureScore'],
      ).toBe(0.42);
    }
  });

  it('accepts a manifest with no chunks and empty sequences', () => {
    const m: NarrativeManifest = {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      pr: { owner: 'o', repo: 'r', number: 1, headSha: 'sha' },
      chunks: [],
      sequence: { causalOrder: [], commitOrder: [] },
      verdicts: [],
    };
    expect(validateManifest(m).valid).toBe(true);
  });

  it('rejects a sequence referencing an unknown chunk id', () => {
    const m = validFixture();
    m.sequence.causalOrder = ['chunk-a', 'ghost'];
    const result = validateManifest(m);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === 'sequence.causalOrder[1]')).toBe(true);
  });

  it('validates verdict shape and enum', () => {
    const m = validFixture();
    m.verdicts = [
      { chunkId: 'chunk-a', chunkContentHash: 'sha256:aaa', kind: 'approve' },
      // @ts-expect-error bad kind
      { chunkId: 'chunk-b', chunkContentHash: 'sha256:bbb', kind: 'lgtm' },
    ];
    const result = validateManifest(m);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === 'verdicts[1].kind')).toBe(true);
  });
});

describe('confidence field', () => {
  it('is optional (absent validates)', () => {
    expect(validateManifest(validFixture()).valid).toBe(true);
  });

  it('round-trips a valid confidence on an inferred decision node', () => {
    const m = validFixture();
    m.chunks[0]!.decision = {
      provenance: 'inferred-retroactive',
      chosen: 'Add a guard clause',
      confidence: 0.8,
    };
    const result = validateManifest(m);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.manifest.chunks[0]!.decision?.confidence).toBe(0.8);
    }
  });

  it('rejects an out-of-range confidence', () => {
    const m = validFixture();
    m.chunks[0]!.confidence = 1.5;
    const result = validateManifest(m);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === 'chunks[0].confidence')).toBe(true);
  });

  it('isValidConfidence guards bounds and type', () => {
    expect(isValidConfidence(undefined)).toBe(true);
    expect(isValidConfidence(0)).toBe(true);
    expect(isValidConfidence(1)).toBe(true);
    expect(isValidConfidence(0.5)).toBe(true);
    expect(isValidConfidence(-0.1)).toBe(false);
    expect(isValidConfidence(1.1)).toBe(false);
    expect(isValidConfidence(Number.NaN)).toBe(false);
    expect(isValidConfidence('0.5')).toBe(false);
  });
});

describe('isProvenance', () => {
  it('accepts the three enum members and rejects anything else', () => {
    expect(isProvenance('structural')).toBe(true);
    expect(isProvenance('inferred-retroactive')).toBe(true);
    expect(isProvenance('authored')).toBe(true);
    expect(isProvenance('other')).toBe(false);
    expect(isProvenance(undefined)).toBe(false);
    expect(isProvenance(1)).toBe(false);
  });
});

describe('resolveField (KTD8 precedence)', () => {
  it('returns undefined for no candidates', () => {
    expect(resolveField([])).toBeUndefined();
  });

  it('authored beats inferred-retroactive beats structural for semantic fields', () => {
    const winner = resolveField(
      [
        { value: 'structural choice', provenance: 'structural' },
        { value: 'inferred choice', provenance: 'inferred-retroactive' },
        { value: 'authored choice', provenance: 'authored' },
      ],
      true,
    );
    expect(winner?.value).toBe('authored choice');
    expect(winner?.provenance).toBe('authored');
  });

  it('inferred-retroactive wins over structural when no authored present', () => {
    const winner = resolveField(
      [
        { value: 'structural', provenance: 'structural' },
        { value: 'inferred', provenance: 'inferred-retroactive' },
      ],
      true,
    );
    expect(winner?.value).toBe('inferred');
  });

  it('structural is authoritative for structural signals (semantic=false)', () => {
    const winner = resolveField(
      [
        { value: 'structural fact', provenance: 'structural' },
        { value: 'authored override', provenance: 'authored' },
      ],
      false,
    );
    expect(winner?.value).toBe('structural fact');
    expect(winner?.provenance).toBe('structural');
  });

  it('later candidate wins on a precedence tie (recency)', () => {
    const winner = resolveField(
      [
        { value: 'first authored', provenance: 'authored' },
        { value: 'second authored', provenance: 'authored' },
      ],
      true,
    );
    expect(winner?.value).toBe('second authored');
  });

  it('precedence ordering constant is monotonic', () => {
    expect(PROVENANCE_PRECEDENCE.authored).toBeGreaterThan(
      PROVENANCE_PRECEDENCE['inferred-retroactive'],
    );
    expect(PROVENANCE_PRECEDENCE['inferred-retroactive']).toBeGreaterThan(
      PROVENANCE_PRECEDENCE.structural,
    );
  });
});

describe('resolveNode (structural + simulated authored)', () => {
  it('resolves a decision node with structural + authored values per precedence', () => {
    // v1 produced a structural (empty-semantic) decision node; a later phase
    // authored a chosen approach + rationale for the same node.
    const structural: DecisionNode = {
      provenance: 'structural',
      blastRadius: 'src/auth/** (computed from path)',
    };
    const authored: DecisionNode = {
      provenance: 'authored',
      chosen: 'Rewrite the validator with a guard clause',
      rationale: 'Original branch mishandled expired tokens.',
      reversibility: 'reversible',
      confidence: 0.95,
    };

    // blastRadius is a structural fact -> structural stays authoritative.
    const resolved = resolveNode<DecisionNode>([structural, authored], ['blastRadius']);
    expect(resolved).toBeDefined();
    // Semantic fields take the authored value.
    expect(resolved?.chosen).toBe('Rewrite the validator with a guard clause');
    expect(resolved?.rationale).toBe('Original branch mishandled expired tokens.');
    expect(resolved?.reversibility).toBe('reversible');
    // Structural fact preserved from the structural rung.
    expect(resolved?.blastRadius).toBe('src/auth/** (computed from path)');
    // Node-level provenance reflects the winning (authored) rung + its confidence.
    expect(resolved?.provenance).toBe('authored');
    expect(resolved?.confidence).toBe(0.95);
  });

  it('returns the single candidate unchanged', () => {
    const only: DecisionNode = { provenance: 'structural', blastRadius: 'x' };
    expect(resolveNode([only])).toBe(only);
  });

  it('returns undefined for no candidates', () => {
    expect(resolveNode<DecisionNode>([])).toBeUndefined();
  });
});

describe('assertValidManifest', () => {
  it('returns the narrowed manifest on success', () => {
    const m = assertValidManifest(validFixture());
    expect(m.chunks).toHaveLength(2);
  });

  it('throws with enumerated issues on failure', () => {
    expect(() => assertValidManifest({ schemaVersion: MANIFEST_SCHEMA_VERSION })).toThrowError(
      /Invalid narrative manifest/,
    );
  });
});

describe('findChunk', () => {
  it('finds a chunk by id and returns undefined for a miss', () => {
    const m = validFixture();
    expect(findChunk(m, 'chunk-a')?.path).toBe('src/auth/session.ts');
    expect(findChunk(m, 'nope')).toBeUndefined();
  });
});
