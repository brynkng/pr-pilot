---
name: author-intent
description: Capture author-time PR intent — the "why" behind decisions made while writing code — by mining git signals (reverts, reflog dead-ends, deleted-then-rewritten blocks, "instead of/switched to" phrasing, TODO/HACK), verifying them with the author in a fast confirm/correct gate, and emitting docs/intent/<branch>.json for the PR Narrative Reader extension to ingest at review time. Use when the user asks to "capture intent", "record the why for this PR", "run author-intent", or before opening a PR whose branch has a real design reversal, rejected alternative, or non-obvious rationale worth carrying into review.
---

# Author-intent capture (Mode 2)

Harvest the "why" behind this branch's decisions **while it's still fresh** —
then let the author verify it — and emit a committed
`docs/intent/<head-branch-slug>.json` file the PR Narrative Reader extension
merges onto the structural diff at review time (upgrading a chunk's
provenance from `structural` to `authored`; see
`pr-narrative-reader/src/manifest-model/schema.ts` and
`pr-narrative-reader/src/analysis/enrich.ts`).

This skill only ever **writes the intent file**. It does not open the PR, run
review, or touch anything else in the working tree.

## When to run it

- Before opening a PR, on the feature branch, once the implementation has
  settled (so signals like reverts/reflog dead-ends are already in the branch
  history).
- Again later on the same branch if new commits land — re-running MERGES with
  the existing file rather than duplicating entries (see Step 4).

## Step 1 — Detect signals

Work from the CURRENT branch's diff against its base (usually `main`/`master`
— confirm with the user if ambiguous) and its own commit history. Mine, in
this order:

1. **Reverts** — `git log --grep='^Revert'` and any commit whose message
   or diff undoes a prior commit on this branch.
2. **Reflog dead-ends** — `git reflog show <branch>` for abandoned commits
   (present in reflog, absent from the final branch history) — evidence of an
   approach tried and abandoned.
3. **Deleted-then-rewritten blocks** — a file/region added in one commit and
   substantially rewritten or removed in a later commit on the same branch
   (`git log -p -- <path>` on files touched more than once).
4. **Decision phrasing in commit messages** — "instead of", "switched to",
   "actually", "rather than", "reverting to", "on second thought". These are
   the strongest free-text signal of a real decision.
5. **In-code markers** — `TODO` / `HACK` / `NOTE` comments added or modified
   by this branch's diff (not pre-existing ones the branch merely touches).
6. **Plan correlation** — if a `docs/plans/*.md` file describes this work
   (check for one matching the branch's feature name), correlate each
   candidate decision to its implementation-unit id (e.g. `U3`) for the
   entry's informational `unit` field. This is NEVER used for anchoring
   (KTD-M2) — anchoring is always path + symbol/line-range.

See `references/signal-catalog.md` for the concrete git commands and what
each signal is/isn't good evidence of.

## Step 2 — Draft candidate decisions

For each signal (or cluster of related signals), draft one candidate entry:

- **`anchor`** — `{ path, symbol?, lines? }`. Derive `path` and `lines` from
  the hunk(s) the decision lives in (the current, POST-change state — anchors
  are snapshot-pinned to `headSha`, never a prior/abandoned state). Derive
  `symbol` best-effort from the enclosing declaration name if easily
  determined from the diff context; a heuristic (grep the enclosing
  `function`/`class`/`const` name) is fine — see `references/signal-catalog.md`
  for the resolved Open Question on this. A file-level anchor (`{ path }`
  only) is valid when no narrower anchor is warranted.
- **`decision.chosen`** — the approach that WON, in the author's terms.
- **`decision.alternativesRejected`** — `[{ description, reason? }]` for each
  rejected path a revert/reflog dead-end/phrasing signal points to.
- **`decision.rationale`** — why, if a signal or commit message states it.
- **`decision.reversibility`** / **`decision.blastRadius`** — only when
  genuinely evident (e.g. a migration or a public-API change); leave both
  unset otherwise. Never fabricate.
- **`confidence`** — your honest estimate in `[0, 1]` of how well the signals
  support this draft. Lower confidence for inferred rationale, higher for a
  literal "instead of X, did Y because Z" commit message.
- **`unit`** — the correlated plan unit id, if Step 1.6 found one.

Resolve `capturedAgainst`: `owner`/`repo` (from the git remote), `baseSha`
(merge-base with the PR's target branch), `headSha` (current `HEAD`), and
`headBranch` (current branch name).

## Step 3 — HITL verification gate (never skip)

**Never write anything to disk before this gate.** Unverified AI-guessed
intent is the whole credibility problem this skill exists to solve — the
gate is what converts a guess into something the author signed off on.

Present the drafted entries as a **compact confirm/correct list** — target
under ~30 seconds of the author's attention. For each entry, show only:
the anchor (path + line range/symbol), the one-line `chosen`, and (if
present) the rejected alternative. Ask, per entry:

- **Keep as-is** — ships unchanged.
- **Correct** — the author edits any field inline; use their correction
  verbatim, do not "improve" it further.
- **Drop** — the entry is discarded, not written.

If the author aborts/rejects the whole gate, **write nothing** — leave any
existing `docs/intent/<branch>.json` untouched. See
`references/verification-gate.md` for the exact presentation format and
wording.

## Step 4 — Emit / update the intent file

Build the `IntentFile` (schema in
`pr-narrative-reader/src/manifest-model/intent.ts`):

```jsonc
{
  "schemaVersion": 1,
  "capturedAgainst": { "owner": "...", "repo": "...", "baseSha": "...", "headSha": "...", "headBranch": "..." },
  "entries": [ /* verified entries from Step 3 */ ]
}
```

- Derive the filename with the SAME slug rule the extension uses
  (`branchToSlug` in `intent.ts`: lowercase, non-alphanumeric runs collapsed
  to a single `-`): `docs/intent/<slug>.json`.
- **If the file already exists for this branch**, merge rather than
  overwrite: keep prior entries whose anchors still make sense, replace
  entries whose anchor now matches a newly-drafted one (same `path` +
  overlapping `lines`/`symbol`), and append genuinely new ones. Re-running
  the skill on the same branch should converge, not duplicate.
- Write the file, then **validate it** with `parseIntentFile` /
  `validateIntentFile` from
  `pr-narrative-reader/src/manifest-model/intent-validate.ts` as the
  correctness check — a skill run is NOT done until the emitted file
  round-trips through the validator with zero issues. If it doesn't, fix the
  file, don't loosen the check.
- Do not stage, commit, or open a PR. That is the author's (or a separate
  skill's) call.

## What this skill does NOT do

- It does not open a PR or run any review.
- It does not infer intent for someone else's PR — it operates on the
  current author's own branch.
- It does not retry indefinitely to find signals — a branch with no decision
  reversals may legitimately produce zero or very few entries. An empty
  `entries` array is a valid, honest output; do not manufacture content.
- It does not touch `docs/intent/` files for OTHER branches.
