/**
 * U1 — Narrative manifest validation + precedence resolution.
 *
 * Two responsibilities:
 *  1. `validateManifest` — reject malformed manifests, enforce the provenance
 *     enum and required core fields, WHILE tolerating unknown enrichment fields
 *     (forward-compat; later phases add fields without a schema bump).
 *  2. `resolveNode` / `resolveField` — implement the KTD8 precedence rule for
 *     when multiple provenance rungs populate the same field:
 *       authored > inferred-retroactive > structural   (semantic fields)
 *     while structural facts stay authoritative for structural signals.
 */

import {
  MANIFEST_SCHEMA_VERSION,
  PROVENANCE_PRECEDENCE,
  PROVENANCE_VALUES,
  type Chunk,
  type Confidence,
  type NarrativeManifest,
  type Provenance,
  type ProvenanceCandidate,
} from './schema.js';

/** A single validation problem, with a dotted path to the offending location. */
export interface ValidationIssue {
  /** Dotted path, e.g. `chunks[2].provenance`. */
  path: string;
  /** Human-readable description of the problem. */
  message: string;
}

/**
 * Result of validating a manifest. On success, `manifest` is the input value
 * narrowed to `NarrativeManifest` (unknown enrichment fields preserved). On
 * failure, `issues` is non-empty and `manifest` is undefined.
 */
export type ValidationResult =
  | { valid: true; manifest: NarrativeManifest; issues: [] }
  | { valid: false; manifest: undefined; issues: ValidationIssue[] };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isNonEmptyString = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0;

/** True if `v` is a valid member of the `Provenance` enum. */
export function isProvenance(v: unknown): v is Provenance {
  return typeof v === 'string' && (PROVENANCE_VALUES as readonly string[]).includes(v);
}

/** True if `v` is a valid optional confidence: absent, or a number in [0, 1]. */
export function isValidConfidence(v: unknown): v is Confidence | undefined {
  if (v === undefined) return true;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
}

function validateProvenanceField(
  container: Record<string, unknown>,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!('provenance' in container)) {
    issues.push({ path: `${path}.provenance`, message: 'provenance is required' });
  } else if (!isProvenance(container['provenance'])) {
    issues.push({
      path: `${path}.provenance`,
      message: `provenance must be one of ${PROVENANCE_VALUES.join(' | ')}`,
    });
  }
  if ('confidence' in container && !isValidConfidence(container['confidence'])) {
    issues.push({
      path: `${path}.confidence`,
      message: 'confidence must be a number in [0, 1] when present',
    });
  }
}

function validateChunk(value: unknown, path: string, issues: ValidationIssue[]): void {
  if (!isRecord(value)) {
    issues.push({ path, message: 'chunk must be an object' });
    return;
  }
  // Required core chunk fields.
  if (!isNonEmptyString(value['id'])) {
    issues.push({ path: `${path}.id`, message: 'id is required and must be a non-empty string' });
  }
  if (!isNonEmptyString(value['contentHash'])) {
    issues.push({
      path: `${path}.contentHash`,
      message: 'contentHash is required and must be a non-empty string',
    });
  }
  if (!isNonEmptyString(value['path'])) {
    issues.push({ path: `${path}.path`, message: 'path is required and must be a non-empty string' });
  }
  if (!isNonEmptyString(value['title'])) {
    issues.push({
      path: `${path}.title`,
      message: 'title is required and must be a non-empty string',
    });
  }
  if (!Array.isArray(value['signals'])) {
    issues.push({ path: `${path}.signals`, message: 'signals is required and must be an array' });
  } else {
    value['signals'].forEach((signal, i) => {
      const signalPath = `${path}.signals[${i}]`;
      if (!isRecord(signal)) {
        issues.push({ path: signalPath, message: 'signal must be an object' });
        return;
      }
      if (!isNonEmptyString(signal['id'])) {
        issues.push({ path: `${signalPath}.id`, message: 'signal id is required' });
      }
      if (signal['kind'] !== 'precise' && signal['kind'] !== 'heuristic') {
        issues.push({
          path: `${signalPath}.kind`,
          message: 'signal kind must be "precise" or "heuristic"',
        });
      }
      if (!isNonEmptyString(signal['reason'])) {
        issues.push({ path: `${signalPath}.reason`, message: 'signal reason is required' });
      }
      validateProvenanceField(signal, signalPath, issues);
    });
  }
  // Provenance enum + optional confidence on the chunk itself.
  validateProvenanceField(value, path, issues);

  // Optional sub-containers: validate provenance only if present.
  if ('noise' in value && value['noise'] !== undefined) {
    if (!isRecord(value['noise'])) {
      issues.push({ path: `${path}.noise`, message: 'noise must be an object when present' });
    } else {
      validateProvenanceField(value['noise'], `${path}.noise`, issues);
    }
  }
  if ('decision' in value && value['decision'] !== undefined) {
    if (!isRecord(value['decision'])) {
      issues.push({ path: `${path}.decision`, message: 'decision must be an object when present' });
    } else {
      validateProvenanceField(value['decision'], `${path}.decision`, issues);
    }
  }
  // NOTE: unknown fields on the chunk are intentionally NOT rejected
  // (forward-compat with later enrichment phases — KTD8).
}

function validatePrRef(value: unknown, issues: ValidationIssue[]): void {
  if (!isRecord(value)) {
    issues.push({ path: 'pr', message: 'pr is required and must be an object' });
    return;
  }
  if (!isNonEmptyString(value['owner'])) {
    issues.push({ path: 'pr.owner', message: 'pr.owner is required' });
  }
  if (!isNonEmptyString(value['repo'])) {
    issues.push({ path: 'pr.repo', message: 'pr.repo is required' });
  }
  if (typeof value['number'] !== 'number' || !Number.isInteger(value['number'])) {
    issues.push({ path: 'pr.number', message: 'pr.number is required and must be an integer' });
  }
  if (!isNonEmptyString(value['headSha'])) {
    issues.push({ path: 'pr.headSha', message: 'pr.headSha is required' });
  }
}

function validateSequence(
  value: unknown,
  chunkIds: ReadonlySet<string>,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    issues.push({ path: 'sequence', message: 'sequence is required and must be an object' });
    return;
  }
  for (const key of ['causalOrder', 'commitOrder'] as const) {
    const order = value[key];
    if (!Array.isArray(order)) {
      issues.push({ path: `sequence.${key}`, message: `sequence.${key} must be an array` });
      continue;
    }
    order.forEach((id, i) => {
      if (typeof id !== 'string') {
        issues.push({ path: `sequence.${key}[${i}]`, message: 'chunk id must be a string' });
      } else if (chunkIds.size > 0 && !chunkIds.has(id)) {
        issues.push({
          path: `sequence.${key}[${i}]`,
          message: `references unknown chunk id "${id}"`,
        });
      }
    });
  }
}

function validateVerdicts(value: unknown, issues: ValidationIssue[]): void {
  if (!Array.isArray(value)) {
    issues.push({ path: 'verdicts', message: 'verdicts is required and must be an array' });
    return;
  }
  value.forEach((verdict, i) => {
    const vp = `verdicts[${i}]`;
    if (!isRecord(verdict)) {
      issues.push({ path: vp, message: 'verdict must be an object' });
      return;
    }
    if (!isNonEmptyString(verdict['chunkId'])) {
      issues.push({ path: `${vp}.chunkId`, message: 'verdict chunkId is required' });
    }
    if (!isNonEmptyString(verdict['chunkContentHash'])) {
      issues.push({ path: `${vp}.chunkContentHash`, message: 'verdict chunkContentHash is required' });
    }
    if (
      verdict['kind'] !== 'approve' &&
      verdict['kind'] !== 'request-changes' &&
      verdict['kind'] !== 'comment'
    ) {
      issues.push({
        path: `${vp}.kind`,
        message: 'verdict kind must be "approve", "request-changes", or "comment"',
      });
    }
  });
}

/**
 * Validate an unknown value as a `NarrativeManifest`.
 *
 * Enforces: schema version presence + match, required PR ref, required core
 * chunk fields, the provenance enum on every provenance-bearing element, valid
 * optional confidence, well-formed sequence (referencing known chunk ids), and
 * well-formed verdicts.
 *
 * Tolerates: unknown enrichment fields anywhere (forward-compat, KTD8). They
 * are preserved on the returned object, never dropped.
 */
export function validateManifest(input: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];

  if (!isRecord(input)) {
    return {
      valid: false,
      manifest: undefined,
      issues: [{ path: '', message: 'manifest must be an object' }],
    };
  }

  // Schema version present and matching.
  if (!('schemaVersion' in input)) {
    issues.push({ path: 'schemaVersion', message: 'schemaVersion is required' });
  } else if (input['schemaVersion'] !== MANIFEST_SCHEMA_VERSION) {
    issues.push({
      path: 'schemaVersion',
      message: `unsupported schemaVersion; expected ${MANIFEST_SCHEMA_VERSION}`,
    });
  }

  validatePrRef(input['pr'], issues);

  const chunkIds = new Set<string>();
  if (!Array.isArray(input['chunks'])) {
    issues.push({ path: 'chunks', message: 'chunks is required and must be an array' });
  } else {
    input['chunks'].forEach((chunk, i) => {
      if (isRecord(chunk) && isNonEmptyString(chunk['id'])) chunkIds.add(chunk['id']);
      validateChunk(chunk, `chunks[${i}]`, issues);
    });
  }

  validateSequence(input['sequence'], chunkIds, issues);
  validateVerdicts(input['verdicts'], issues);

  if (issues.length > 0) {
    return { valid: false, manifest: undefined, issues };
  }
  // Safe: every checked field passed. Unknown fields ride along untouched.
  return { valid: true, manifest: input as unknown as NarrativeManifest, issues: [] };
}

/**
 * Throwing variant of {@link validateManifest}. Returns the narrowed manifest
 * or throws an `Error` whose message enumerates the issues.
 */
export function assertValidManifest(input: unknown): NarrativeManifest {
  const result = validateManifest(input);
  if (!result.valid) {
    const detail = result.issues.map((i) => `${i.path || '<root>'}: ${i.message}`).join('; ');
    throw new Error(`Invalid narrative manifest: ${detail}`);
  }
  return result.manifest;
}

/**
 * Build a {@link ProvenanceCandidate}, only setting `confidence` when defined.
 * (Required under `exactOptionalPropertyTypes`: an optional field must be
 * omitted rather than explicitly set to `undefined`.)
 */
function makeCandidate<T>(
  value: T,
  provenance: Provenance,
  confidence: Confidence | undefined,
): ProvenanceCandidate<T> {
  return confidence === undefined ? { value, provenance } : { value, provenance, confidence };
}

/**
 * Resolve a single field populated by one or more provenance rungs, per the
 * KTD8 precedence rule.
 *
 * `semantic` selects the ordering:
 *  - `true`  (semantic field): authored > inferred-retroactive > structural.
 *  - `false` (structural signal): structural is authoritative — a structural
 *    candidate always wins if present; otherwise fall back to precedence order
 *    among the remaining rungs.
 *
 * Ties at the same precedence rank resolve to the LAST candidate provided
 * (later writers win), which lets callers order candidates by recency.
 * Returns `undefined` when no candidates are supplied.
 */
export function resolveField<T>(
  candidates: ReadonlyArray<ProvenanceCandidate<T>>,
  semantic = true,
): ProvenanceCandidate<T> | undefined {
  if (candidates.length === 0) return undefined;

  if (!semantic) {
    // Structural facts are authoritative for structural signals.
    const structural = candidates.filter((c) => c.provenance === 'structural');
    if (structural.length > 0) return structural[structural.length - 1];
  }

  let best: ProvenanceCandidate<T> | undefined;
  let bestRank = -Infinity;
  for (const candidate of candidates) {
    const rank = PROVENANCE_PRECEDENCE[candidate.provenance];
    if (rank >= bestRank) {
      best = candidate;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Given the same logical node as computed by different provenance rungs (e.g.
 * a structural chunk plus a later authored enrichment of it), merge them
 * field-by-field per the KTD8 precedence rule and return the resolved node.
 *
 * For each key present in any candidate, semantic fields take the highest
 * provenance rung; the node-level `provenance`/`confidence` reflect the winning
 * rung for the node as a whole. `structuralFacts` lists keys that must be
 * treated as structural signals (structural wins) rather than semantic.
 */
export function resolveNode<T extends { provenance: Provenance; confidence?: Confidence }>(
  candidates: ReadonlyArray<T>,
  structuralFacts: ReadonlyArray<keyof T> = [],
): T | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];

  const structuralFactSet = new Set<keyof T>(structuralFacts);
  const keys = new Set<keyof T>();
  for (const candidate of candidates) {
    for (const key of Object.keys(candidate) as Array<keyof T>) keys.add(key);
  }

  // Determine the winning node-level provenance (semantic ordering).
  const nodeWinner = resolveField(
    candidates.map((c) => makeCandidate(c, c.provenance, c.confidence)),
    true,
  );

  const resolved = {} as Record<keyof T, unknown>;
  for (const key of keys) {
    if (key === 'provenance' || key === 'confidence') continue;
    const semantic = !structuralFactSet.has(key);
    const fieldCandidates: Array<ProvenanceCandidate<unknown>> = [];
    for (const candidate of candidates) {
      if (candidate[key] !== undefined) {
        fieldCandidates.push(makeCandidate(candidate[key], candidate.provenance, candidate.confidence));
      }
    }
    const winner = resolveField(fieldCandidates, semantic);
    if (winner !== undefined) resolved[key] = winner.value;
  }

  // Node-level provenance/confidence follow the semantic winner.
  resolved['provenance' as keyof T] = nodeWinner ? nodeWinner.value.provenance : candidates[0]!.provenance;
  if (nodeWinner?.value.confidence !== undefined) {
    resolved['confidence' as keyof T] = nodeWinner.value.confidence;
  }

  return resolved as T;
}

/**
 * Convenience: look up a chunk by id in a validated manifest.
 */
export function findChunk(manifest: NarrativeManifest, chunkId: string): Chunk | undefined {
  return manifest.chunks.find((c) => c.id === chunkId);
}
