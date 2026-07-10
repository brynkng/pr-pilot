#!/usr/bin/env node
// PreToolUse gate: block `gh pr create` until author-intent has been captured
// for the current branch (docs/intent/<slug>.json exists). The slug rule mirrors
// branchToSlug() in src/manifest-model/intent.ts so the hook and the extension
// agree on the filename. Exit 2 blocks the tool call and returns stderr to Claude.
import { readFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';

let data = {};
try {
  data = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {
  process.exit(0); // malformed input — don't block
}

const cmd = data?.tool_input?.command ?? '';
// Only gate PR creation. Everything else passes untouched.
if (!/\bgh\s+pr\s+create\b/.test(cmd)) process.exit(0);

const branchToSlug = (b) =>
  b.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

let branch = '';
try {
  branch = execSync('git rev-parse --abbrev-ref HEAD', { encoding: 'utf8' }).trim();
} catch {
  process.exit(0); // not a git repo / detached — nothing to enforce
}
if (!branch || branch === 'HEAD') process.exit(0);

const intentPath = `docs/intent/${branchToSlug(branch)}.json`;
if (existsSync(intentPath)) process.exit(0);

process.stderr.write(
  `Author-intent not captured for branch "${branch}".\n` +
  `Expected ${intentPath} before opening a PR.\n\n` +
  `Run the /pr-pilot-capture skill first. It mines this branch's decision signals, ` +
  `runs the HITL confirm/correct gate, and emits the intent file for the PR Pilot ` +
  `extension to ingest. An empty entries array is a valid, honest result for a ` +
  `branch with no real design reversals — but the skill must run so that's an ` +
  `explicit decision, not a silent skip.\n`
);
process.exit(2);
