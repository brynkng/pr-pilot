/**
 * U1 (Mode 2) test scenarios (plan §Implementation Units / U1):
 *  - a well-formed intent file with one full decision validates and round-trips
 *  - a file-level anchor ({ path } only) validates
 *  - missing schemaVersion / capturedAgainst.headSha is rejected with a specific issue
 *  - an entry missing anchor.path is rejected
 *  - unknown future fields (root + entry) are tolerated and preserved, not dropped
 *  - non-JSON / truncated input returns issues rather than throwing
 *  - lines with end < start, negative, or non-integer values is rejected
 *  - confidence outside [0, 1] is rejected; absent confidence is valid
 */
import { describe, expect, it } from 'vitest';
import { branchToSlug, INTENT_SCHEMA_VERSION, intentFilePath, type IntentFile } from '../../src/manifest-model/intent.js';
import { parseIntentFile, validateIntentFile } from '../../src/manifest-model/intent-validate.js';

/** A minimal, well-formed intent file fixture with one fully-populated entry. */
function validFixture(): IntentFile {
  return {
    schemaVersion: INTENT_SCHEMA_VERSION,
    capturedAgainst: {
      owner: 'chartbeat',
      repo: 'chartbeat',
      baseSha: 'base123',
      headSha: 'head456',
      headBranch: 'feat/narrative-mode2-intent',
    },
    entries: [
      {
        anchor: { path: 'src/auth/session.ts', symbol: 'validate', lines: [10, 22] },
        title: 'Guard against expired tokens',
        summary: 'Rewrote validation to reject expired tokens explicitly.',
        decision: {
          chosen: 'Add an explicit expiry guard clause',
          alternativesRejected: [
            { description: 'Rely on the JWT library default', reason: 'silently accepted expired tokens' },
          ],
          rationale: 'Original code mishandled expired tokens.',
          reversibility: 'reversible',
          blastRadius: 'src/auth/** only',
        },
        confidence: 0.9,
        unit: 'U3',
      },
    ],
  };
}

describe('validateIntentFile', () => {
  it('validates a well-formed intent file with one full decision and round-trips it', () => {
    const fixture = validFixture();
    const result = validateIntentFile(fixture);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.intent.schemaVersion).toBe(INTENT_SCHEMA_VERSION);
      expect(result.intent.entries).toHaveLength(1);
      expect(result.intent.entries[0]?.decision?.chosen).toBe('Add an explicit expiry guard clause');
      expect(result.intent.entries[0]?.anchor.lines).toEqual([10, 22]);
    }
  });

  it('validates a file-level anchor with only { path } (no symbol/lines)', () => {
    const fixture = validFixture();
    fixture.entries[0]!.anchor = { path: 'src/auth/session.ts' };
    const result = validateIntentFile(fixture);
    expect(result.valid).toBe(true);
  });

  it('rejects a missing schemaVersion', () => {
    const fixture = validFixture() as unknown as Record<string, unknown>;
    delete fixture['schemaVersion'];
    const result = validateIntentFile(fixture);
    expect(result.valid).toBe(false);
    expect(result.issues.map((i) => i.path)).toContain('schemaVersion');
  });

  it('rejects a missing capturedAgainst.headSha', () => {
    const fixture = validFixture();
    delete (fixture.capturedAgainst as unknown as Record<string, unknown>)['headSha'];
    const result = validateIntentFile(fixture);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === 'capturedAgainst.headSha')).toBe(true);
  });

  it('rejects an entry missing anchor.path', () => {
    const fixture = validFixture();
    fixture.entries[0]!.anchor = {} as unknown as IntentFile['entries'][number]['anchor'];
    const result = validateIntentFile(fixture);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === 'entries[0].anchor.path')).toBe(true);
  });

  it('tolerates unknown future fields at the root and on an entry, without dropping them', () => {
    const fixture = validFixture() as unknown as Record<string, unknown>;
    fixture['intentLedgerHint'] = { note: 'from a future phase' };
    (fixture['entries'] as Record<string, unknown>[])[0]!['futureField'] = 'keep me';

    const result = validateIntentFile(fixture);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect((result.intent as unknown as Record<string, unknown>)['intentLedgerHint']).toEqual({
        note: 'from a future phase',
      });
      expect(
        (result.intent.entries[0] as unknown as Record<string, unknown>)['futureField'],
      ).toBe('keep me');
    }
  });

  it('rejects lines with end < start, negative values, or non-integers', () => {
    for (const lines of [
      [10, 5],
      [-1, 5],
      [1.5, 5],
      [1, 5.5],
    ] as const) {
      const fixture = validFixture();
      fixture.entries[0]!.anchor.lines = lines as unknown as [number, number];
      const result = validateIntentFile(fixture);
      expect(result.valid).toBe(false);
      expect(result.issues.some((i) => i.path === 'entries[0].anchor.lines')).toBe(true);
    }
  });

  it('rejects confidence outside [0, 1]; absent confidence is valid', () => {
    const tooHigh = validFixture();
    tooHigh.entries[0]!.confidence = 1.1;
    expect(validateIntentFile(tooHigh).valid).toBe(false);

    const tooLow = validFixture();
    tooLow.entries[0]!.confidence = -0.1;
    expect(validateIntentFile(tooLow).valid).toBe(false);

    const absent = validFixture();
    delete (absent.entries[0] as unknown as Record<string, unknown>)['confidence'];
    expect(validateIntentFile(absent).valid).toBe(true);
  });

  it('rejects a non-object input', () => {
    for (const bad of [null, undefined, 42, 'nope', []]) {
      expect(validateIntentFile(bad).valid).toBe(false);
    }
  });
});

describe('parseIntentFile', () => {
  it('parses and validates well-formed JSON text', () => {
    const result = parseIntentFile(JSON.stringify(validFixture()));
    expect(result.valid).toBe(true);
  });

  it('returns issues rather than throwing on non-JSON input', () => {
    expect(() => parseIntentFile('not json at all {')).not.toThrow();
    const result = parseIntentFile('not json at all {');
    expect(result.valid).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it('returns issues rather than throwing on truncated JSON', () => {
    const truncated = JSON.stringify(validFixture()).slice(0, 20);
    expect(() => parseIntentFile(truncated)).not.toThrow();
    expect(parseIntentFile(truncated).valid).toBe(false);
  });

  it('returns issues on empty input', () => {
    expect(parseIntentFile('').valid).toBe(false);
  });
});

describe('validateIntentFile — author-mode annotations (importance + notes)', () => {
  it('validates important: true + note on an entry, values preserved', () => {
    const fixture = validFixture();
    fixture.entries[0]!.important = true;
    fixture.entries[0]!.note = 'This is the actual point of the PR.';
    const result = validateIntentFile(fixture);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.intent.entries[0]?.important).toBe(true);
      expect(result.intent.entries[0]?.note).toBe('This is the actual point of the PR.');
    }
  });

  it('validates a root-level note string, preserved', () => {
    const fixture = validFixture();
    fixture.note = 'Ignore the test churn; the real fix is in the follow-up.';
    const result = validateIntentFile(fixture);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.intent.note).toBe('Ignore the test churn; the real fix is in the follow-up.');
    }
  });

  it('rejects important as a non-boolean (e.g. the string "yes")', () => {
    const fixture = validFixture() as unknown as Record<string, unknown>;
    (fixture['entries'] as Record<string, unknown>[])[0]!['important'] = 'yes';
    const result = validateIntentFile(fixture);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === 'entries[0].important')).toBe(true);
  });

  it('rejects note: 42 on an entry and on root, with correct issue paths', () => {
    const entryFixture = validFixture() as unknown as Record<string, unknown>;
    (entryFixture['entries'] as Record<string, unknown>[])[0]!['note'] = 42;
    const entryResult = validateIntentFile(entryFixture);
    expect(entryResult.valid).toBe(false);
    expect(entryResult.issues.some((i) => i.path === 'entries[0].note')).toBe(true);

    const rootFixture = validFixture() as unknown as Record<string, unknown>;
    rootFixture['note'] = 42;
    const rootResult = validateIntentFile(rootFixture);
    expect(rootResult.valid).toBe(false);
    expect(rootResult.issues.some((i) => i.path === 'note')).toBe(true);
  });

  it('tolerates an unknown extra field alongside the new fields', () => {
    const fixture = validFixture() as unknown as Record<string, unknown>;
    (fixture['entries'] as Record<string, unknown>[])[0]!['important'] = true;
    (fixture['entries'] as Record<string, unknown>[])[0]!['note'] = 'a note';
    (fixture['entries'] as Record<string, unknown>[])[0]!['somethingUnknown'] = 'ride along';
    fixture['note'] = 'root note';
    fixture['alsoUnknown'] = { nested: true };
    const result = validateIntentFile(fixture);
    expect(result.valid).toBe(true);
  });

  it('still degrades to valid: false on malformed JSON, never throws (regression)', () => {
    expect(() => parseIntentFile('{ this is not valid json')).not.toThrow();
    expect(parseIntentFile('{ this is not valid json').valid).toBe(false);
  });
});

describe('branchToSlug / intentFilePath', () => {
  it('lowercases and collapses non-alphanumeric runs to a single dash', () => {
    expect(branchToSlug('feat/narrative-mode2-intent')).toBe('feat-narrative-mode2-intent');
    expect(branchToSlug('Fix/Bug_123')).toBe('fix-bug-123');
    expect(branchToSlug('  spaced/out  ')).toBe('spaced-out');
  });

  it('builds the docs/intent path from a branch name', () => {
    expect(intentFilePath('feat/narrative-mode2-intent')).toBe(
      'docs/intent/feat-narrative-mode2-intent.json',
    );
  });
});
