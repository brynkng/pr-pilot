# HITL verification gate (author-intent, Step 3)

**The rule this whole skill exists to enforce: nothing is written to
`docs/intent/` before the author has seen and confirmed it.** An AI-drafted
decision that ships unverified is exactly the "the AI guessed" credibility
problem this feature is meant to solve, not the "I signed off" trust it's
meant to build.

## Presentation format

Show ALL drafted entries as ONE compact list — not one prompt per entry
(that would blow the ~30-second budget). For each entry, show only:

```
[1] src/auth/session.ts:118-142 (validate)
    Chosen: Add an explicit expiry guard clause
    Rejected: Rely on the JWT library default — silently accepted expired tokens
    Confidence: 0.85

[2] src/queue/worker.ts (file-level)
    Chosen: Process retries with exponential backoff
    Confidence: 0.5

[3] src/render/Scene.tsx:40-58 (renderFrame)
    ★ Important — this is the actual point of the PR
    Note: everything else in this diff is mechanical churn from the rename
```

Do NOT show the full rationale/blastRadius/reversibility text in this
summary view — those are for the reviewer's extension later, not for the
author's confirm pass. If the author wants to see more before deciding, show
the full entry for just that one on request; don't default to it.

After the numbered list, ask ONE more question (not per-entry): "Any
whole-PR note for reviewers?" — a single freeform line or two, or "no". This
becomes the intent file's root `note` (no anchor, no per-entry action);
skip writing it if the author declines.

## Per-entry actions

Ask, in one pass, for a decision on EACH numbered entry:

- **keep** — ships exactly as drafted.
- **edit `<field>`: `<new value>`** — the author's correction replaces that
  field verbatim. Common edits: tightening `chosen`, adding a rejected
  alternative the signals missed, correcting a wrong anchor, toggling
  `important`, or adding/editing a `note`.
- **drop** — discarded; never written, not even as a low-confidence entry.

A single free-form reply covering multiple entries (e.g. "keep 1, drop 2,
edit 3's chosen to '...'") is fine — parse it rather than forcing one
question per entry.

## Abort semantics

If the author aborts the gate entirely (declines to review, says "not now",
etc.):

- Write NOTHING. Do not partially write "the ones they seemed fine with."
- Leave any pre-existing `docs/intent/<branch>.json` for this branch
  untouched — an aborted re-run must not regress a file from a prior run.
- Report that no file was written and why (aborted at the gate), so the
  author isn't left thinking intent was captured when it wasn't.

## Why this can't be skipped or "streamlined away"

The gate is the ONLY thing that distinguishes this feature's output from a
retroactive AI guess (a separate, later-phase provenance rung —
`inferred-retroactive` — that the manifest model already reserves precisely
so it is never confused with `authored`). Skipping the gate to save time
converts every entry this skill produces into something the extension would
be WRONG to badge "Authored" — so don't shortcut it even under time pressure;
shorten the PRESENTATION (Step 3's format above) instead.
