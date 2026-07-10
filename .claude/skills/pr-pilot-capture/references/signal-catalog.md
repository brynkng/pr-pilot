# Signal catalog (author-intent, Step 1)

Concrete commands + what each signal is (and isn't) good evidence of. Work
against the CURRENT feature branch, diffed against its base (confirm the base
with the user if `git merge-base` is ambiguous, e.g. multiple candidate
targets).

## 1. Reverts

```sh
git log --oneline --grep='^Revert' <base>..HEAD
git log --oneline <base>..HEAD | grep -iE 'revert|undo|roll ?back'
```

A revert commit is strong evidence: the reverted commit's diff describes the
REJECTED alternative; the commit(s) after it describe the CHOSEN approach.
Read both diffs to build `alternativesRejected[].description`.

## 2. Reflog dead-ends

```sh
git reflog show <branch>
```

Look for commit shas in the reflog that are NOT reachable from the branch's
final tip (`git merge-base --is-ancestor <sha> HEAD; echo $?` — non-zero means
abandoned). These are approaches the author tried locally and dropped before
ever pushing — often the ONLY trace of a rejected alternative, since it never
became a commit message. Treat with lower `confidence` unless the abandoned
diff clearly shows what was tried.

## 3. Deleted-then-rewritten blocks

```sh
git log --oneline <base>..HEAD -- <path>   # files touched more than once
git log -p <base>..HEAD -- <path>          # full history of just that file
```

For any file with more than one commit on the branch, check whether a
function/block added early was substantially rewritten or removed later.
This is evidence of an in-branch pivot even with no revert commit and no
explicit phrasing — the diff itself is the signal. Anchor to the FINAL
(post-change) location; describe the earlier form as the rejected
alternative.

## 4. Decision phrasing in commit messages

```sh
git log <base>..HEAD --format='%H %s%n%b' | grep -iE \
  'instead of|switched to|rather than|actually|on second thought|reverting to|changed .* to|went with'
```

The strongest signal — usually gives you `chosen`, `alternativesRejected`,
and often `rationale` directly from the author's own words. Quote/paraphrase
faithfully; do not embellish beyond what the message says. High `confidence`
when the message is explicit.

## 5. In-code markers (TODO/HACK/NOTE)

```sh
git diff <base>...HEAD -- '*.ts' '*.tsx' '*.js' '*.py' '*.rb' | grep -E '^\+.*\b(TODO|HACK|NOTE)\b'
```

Only markers ADDED or MODIFIED by this branch (leading `+` in the diff) — a
pre-existing marker the branch merely touches is not this branch's decision.
A `HACK` marker especially is worth surfacing as a `blastRadius`/
`reversibility` note even without a full decision narrative.

## 6. Plan correlation (informational only)

```sh
ls docs/plans/*.md 2>/dev/null
```

If a plan doc matching this branch's feature exists, skim its
"Implementation Units" for a unit whose `Files:` list overlaps the entry's
anchor path. Set `unit` to that id (e.g. `"U3"`). This is PURELY
informational (surfaced in tooling/future Intent Ledger correlation) — it is
never used for anchoring at review time (KTD-M2); anchoring is always
`path` + `symbol`/`lines`.

## Confidence guidance

| Signal source                                | Typical `confidence` |
|-----------------------------------------------|-----------------------|
| Explicit "instead of X, did Y because Z"      | 0.85–1.0              |
| Revert commit with a clear replacement        | 0.7–0.9               |
| Deleted-then-rewritten block, no message      | 0.4–0.6               |
| Reflog dead-end, no message                   | 0.3–0.5               |
| TODO/HACK marker alone (no rejected alt.)     | 0.3–0.5               |

These are starting points for the DRAFT only — the HITL gate (Step 3) is
where the author's own judgment, not this table, becomes the source of truth.
