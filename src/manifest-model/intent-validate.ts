/**
 * U1 (Mode 2) — Intent-file validation.
 *
 * Mirrors `validate.ts`'s posture: reject malformed intent files with a
 * dotted-path issue list, while tolerating unknown fields everywhere
 * (forward-compat — the skill and the extension evolve independently once
 * shipped). `parseIntentFile` additionally JSON-parses defensively: malformed
 * or truncated input NEVER throws, it returns issues (KTD-M4 — a bad intent
 * file must never break the structural Reader).
 */

import { INTENT_SCHEMA_VERSION, type IntentFile } from './intent.js';

/** A single validation problem, with a dotted path to the offending location. */
export interface IntentValidationIssue {
  /** Dotted path, e.g. `entries[2].anchor.path`. */
  path: string;
  /** Human-readable description of the problem. */
  message: string;
}

/**
 * Result of validating an already-parsed value as an intent file. On
 * success, `intent` is the input narrowed to `IntentFile` (unknown fields
 * preserved, same object). On failure, `issues` is non-empty.
 */
export type IntentValidationResult =
  | { valid: true; intent: IntentFile; issues: [] }
  | { valid: false; intent: undefined; issues: IntentValidationIssue[] };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

const isOptionalString = (v: unknown): boolean => v === undefined || typeof v === 'string';

/** True if `v` is absent, or a finite number in [0, 1]. */
function isValidConfidence(v: unknown): boolean {
  if (v === undefined) return true;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
}

/** True if `v` is absent, or `[start, end]` non-negative integers with `end >= start`. */
function isValidLines(v: unknown): boolean {
  if (v === undefined) return true;
  if (!Array.isArray(v) || v.length !== 2) return false;
  const [start, end] = v as unknown[];
  return (
    typeof start === 'number' &&
    Number.isInteger(start) &&
    start >= 0 &&
    typeof end === 'number' &&
    Number.isInteger(end) &&
    end >= start
  );
}

function validateAnchor(value: unknown, path: string, issues: IntentValidationIssue[]): void {
  if (!isRecord(value)) {
    issues.push({ path, message: 'anchor is required and must be an object' });
    return;
  }
  if (!isNonEmptyString(value['path'])) {
    issues.push({ path: `${path}.path`, message: 'anchor.path is required and must be a non-empty string' });
  }
  if ('symbol' in value && !isOptionalString(value['symbol'])) {
    issues.push({ path: `${path}.symbol`, message: 'anchor.symbol must be a string when present' });
  }
  if ('lines' in value && value['lines'] !== undefined && !isValidLines(value['lines'])) {
    issues.push({
      path: `${path}.lines`,
      message: 'anchor.lines must be [start, end] non-negative integers with end >= start',
    });
  }
}

function validateRejectedAlternative(
  value: unknown,
  path: string,
  issues: IntentValidationIssue[],
): void {
  if (!isRecord(value)) {
    issues.push({ path, message: 'alternative must be an object' });
    return;
  }
  if (!isNonEmptyString(value['description'])) {
    issues.push({
      path: `${path}.description`,
      message: 'alternative.description is required and must be a non-empty string',
    });
  }
  if ('reason' in value && !isOptionalString(value['reason'])) {
    issues.push({ path: `${path}.reason`, message: 'alternative.reason must be a string when present' });
  }
}

function validateDecision(value: unknown, path: string, issues: IntentValidationIssue[]): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    issues.push({ path, message: 'decision must be an object when present' });
    return;
  }
  for (const field of ['chosen', 'rationale', 'reversibility', 'blastRadius'] as const) {
    if (field in value && !isOptionalString(value[field])) {
      issues.push({ path: `${path}.${field}`, message: `decision.${field} must be a string when present` });
    }
  }
  if ('alternativesRejected' in value && value['alternativesRejected'] !== undefined) {
    if (!Array.isArray(value['alternativesRejected'])) {
      issues.push({
        path: `${path}.alternativesRejected`,
        message: 'decision.alternativesRejected must be an array when present',
      });
    } else {
      value['alternativesRejected'].forEach((alt, i) =>
        validateRejectedAlternative(alt, `${path}.alternativesRejected[${i}]`, issues),
      );
    }
  }
}

function validateEntry(value: unknown, path: string, issues: IntentValidationIssue[]): void {
  if (!isRecord(value)) {
    issues.push({ path, message: 'entry must be an object' });
    return;
  }
  if (!('anchor' in value)) {
    issues.push({ path: `${path}.anchor`, message: 'anchor is required' });
  } else {
    validateAnchor(value['anchor'], `${path}.anchor`, issues);
  }
  if ('title' in value && !isOptionalString(value['title'])) {
    issues.push({ path: `${path}.title`, message: 'title must be a string when present' });
  }
  if ('summary' in value && !isOptionalString(value['summary'])) {
    issues.push({ path: `${path}.summary`, message: 'summary must be a string when present' });
  }
  if ('decision' in value) {
    validateDecision(value['decision'], `${path}.decision`, issues);
  }
  if ('confidence' in value && !isValidConfidence(value['confidence'])) {
    issues.push({ path: `${path}.confidence`, message: 'confidence must be a number in [0, 1] when present' });
  }
  if ('unit' in value && !isOptionalString(value['unit'])) {
    issues.push({ path: `${path}.unit`, message: 'unit must be a string when present' });
  }
  if ('important' in value && value['important'] !== undefined && typeof value['important'] !== 'boolean') {
    issues.push({ path: `${path}.important`, message: 'important must be a boolean when present' });
  }
  if ('note' in value && !isOptionalString(value['note'])) {
    issues.push({ path: `${path}.note`, message: 'note must be a string when present' });
  }
  // NOTE: unknown fields on the entry are intentionally NOT rejected (forward-compat).
}

function validateCapturedAgainst(value: unknown, issues: IntentValidationIssue[]): void {
  if (!isRecord(value)) {
    issues.push({ path: 'capturedAgainst', message: 'capturedAgainst is required and must be an object' });
    return;
  }
  if (!isNonEmptyString(value['owner'])) {
    issues.push({ path: 'capturedAgainst.owner', message: 'capturedAgainst.owner is required' });
  }
  if (!isNonEmptyString(value['repo'])) {
    issues.push({ path: 'capturedAgainst.repo', message: 'capturedAgainst.repo is required' });
  }
  if (!isNonEmptyString(value['baseSha'])) {
    issues.push({ path: 'capturedAgainst.baseSha', message: 'capturedAgainst.baseSha is required' });
  }
  if (!isNonEmptyString(value['headSha'])) {
    issues.push({ path: 'capturedAgainst.headSha', message: 'capturedAgainst.headSha is required' });
  }
  if ('headBranch' in value && !isOptionalString(value['headBranch'])) {
    issues.push({
      path: 'capturedAgainst.headBranch',
      message: 'capturedAgainst.headBranch must be a string when present',
    });
  }
}

/**
 * Validate an already-parsed value as an {@link IntentFile}. Enforces:
 * schema version presence + match, required `capturedAgainst` identity fields,
 * required `anchor.path` on every entry, well-formed `lines`/`confidence`
 * when present. Tolerates unknown fields anywhere (forward-compat), preserved
 * on the returned object, never dropped.
 */
export function validateIntentFile(input: unknown): IntentValidationResult {
  const issues: IntentValidationIssue[] = [];

  if (!isRecord(input)) {
    return { valid: false, intent: undefined, issues: [{ path: '', message: 'intent file must be an object' }] };
  }

  if (!('schemaVersion' in input)) {
    issues.push({ path: 'schemaVersion', message: 'schemaVersion is required' });
  } else if (input['schemaVersion'] !== INTENT_SCHEMA_VERSION) {
    issues.push({
      path: 'schemaVersion',
      message: `unsupported schemaVersion; expected ${INTENT_SCHEMA_VERSION}`,
    });
  }

  validateCapturedAgainst(input['capturedAgainst'], issues);

  if (!Array.isArray(input['entries'])) {
    issues.push({ path: 'entries', message: 'entries is required and must be an array' });
  } else {
    input['entries'].forEach((entry, i) => validateEntry(entry, `entries[${i}]`, issues));
  }

  if ('note' in input && !isOptionalString(input['note'])) {
    issues.push({ path: 'note', message: 'note must be a string when present' });
  }

  if (issues.length > 0) {
    return { valid: false, intent: undefined, issues };
  }
  // Safe: every checked field passed. Unknown fields ride along untouched.
  return { valid: true, intent: input as unknown as IntentFile, issues: [] };
}

/**
 * Defensively JSON-parse `raw` and validate it as an {@link IntentFile}.
 * NEVER throws: non-JSON, truncated, or otherwise malformed input returns
 * `{ valid: false, issues: [...] }` rather than propagating a parse error
 * (KTD-M4 — a bad intent file must never break the structural Reader).
 */
export function parseIntentFile(raw: string): IntentValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      valid: false,
      intent: undefined,
      issues: [{ path: '', message: `invalid JSON: ${err instanceof Error ? err.message : String(err)}` }],
    };
  }
  return validateIntentFile(parsed);
}
