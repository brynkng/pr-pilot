---
date: 2026-07-10
topic: author-mode-annotations
---

# Author-Mode Annotations — Requirements

## Summary

Let the PR author add judgment the structural ranker can't infer — mark chunks
**important**, and attach freeform **notes** at both the whole-PR and per-chunk
level — from either `/pr-pilot-capture` or a new in-extension **author mode**.
All annotations land in the committed `docs/intent/<branch>.json`, merge in with
`authored` provenance, and shape the reviewer's read: important chunks pin above
the safe stop, the PR note shows as a banner, chunk notes render beside the code.

## Problem Frame

PR Pilot ranks chunks structurally and lets the author record *structured*
decisions (chosen / rationale / alternatives / reversibility / blast-radius) via
the capture skill. But an author routinely knows things the ranker cannot derive
and that don't fit the decision shape: "this three-line change is the actual
point of the PR," "ignore the test churn," "this file is a temporary shim, the
real fix is in the follow-up." Today that context lives in the PR description or
scattered inline comments — surfaces the reviewer reads out of band, if at all,
and never anchored to the ranked walk. There is no lightweight "this matters"
signal, no freeform aside separate from a full decision, and no whole-PR
annotation surface at all. The result: the reviewer's attention budget is spent
purely on the machine's ranking, with the author's cheapest, highest-signal
guidance left on the floor.

## Key Decisions

- **Committed intent file is the single source of truth.** Both writers target
  `docs/intent/<branch>.json`; the extension (which cannot write the repo)
  produces the JSON via an export/apply handoff the author commits. Annotations
  travel with the PR, are versioned and auditable, and the "content script never
  touches GitHub or the token" invariant is preserved.

- **Importance overrides the ranker, not just nudges it.** An authored-important
  chunk is pinned above the safe stop and sorts to the top of the walk
  regardless of structural score or budget tightness — the human's judgment
  wins. It also overrides noise demotion (an important chunk is pulled out of the
  mechanical-noise pile).

- **Notes are a freeform layer, distinct from structured decisions.** A note is
  plain prose with no chosen/rationale scaffolding, available at chunk level and
  as a single whole-PR note. Structured `decision` content is unchanged and
  continues to exist alongside notes.

- **Two writers reconcile by anchor identity.** Because the skill and the
  extension both write the same file, a merge step keys entries by their anchor
  (path + optional symbol/line-range) so neither writer clobbers the other's
  entries; same-anchor edits are last-writer-wins on the touched fields.

- **Author mode is an explicit, ungated, local-until-export toggle.** The author
  turns it on in the panel; edits persist locally (keyed by branch/PR) until
  exported; it is available on any PR, not restricted to branches the user can
  push to.

## Actors

- A1. **Author** — writes annotations (importance, notes) via the capture skill
  or in-extension author mode; exports and commits the intent file.
- A2. **Reviewer** — reads the resulting manifest; sees pinned-important chunks,
  the PR banner, and chunk notes, all badged as authored.

## Key Flows

- F1. **Capture-skill authoring.**
  **Trigger:** author runs `/pr-pilot-capture`.
  The skill offers, alongside decision capture, marking any anchored section
  important and attaching a note to it, plus writing a single whole-PR note. It
  writes/updates `docs/intent/<branch>.json` and the author commits it.

- F2. **In-extension author-mode authoring.**
  **Trigger:** author toggles author mode in the panel while viewing their PR.
  For the current chunk they can toggle important and type a note; they can also
  edit the whole-PR note. Edits persist locally as they go. An **export** action
  emits the intent-file JSON; an **apply** path lands it at
  `docs/intent/<branch>.json` (download or copy + a skill-side ingest) for the
  author to commit.

- F3. **Reviewer consumption.**
  **Trigger:** reviewer opens the PR with the intent file present.
  The merge lifts importance + notes onto the manifest. Important chunks pin
  above the safe stop with an authored "why" row; the PR note renders as a banner
  at the top of the reader; each chunk note renders beside that chunk's code with
  an authored badge.

## Requirements

**Data model & round-trip**

- R1. The intent-file contract gains, per entry: an **importance** flag and a
  freeform **note**, both optional, both distinct from the existing `decision`.
- R2. The intent-file root gains an optional **whole-PR note** (freeform prose).
- R3. Validation tolerates the new fields on old readers and old files on new
  readers (same forward/backward-compatible posture as today's manifest and
  intent validation).
- R4. The extension's author mode can serialize the full current annotation set
  to intent-file JSON (export) and there is a defined path to land that JSON at
  `docs/intent/<branch>.json` (apply) without the content script writing the repo
  or touching GitHub/the token.

**Merge & provenance**

- R5. Importance, chunk notes, and the PR note merge onto the manifest with
  `authored` provenance and render with the authored badge, consistent with
  existing authored decisions.
- R6. When the skill-authored file and an extension export both exist, entries
  reconcile by anchor identity: distinct anchors union; the same anchor merges
  field-wise (last writer wins per touched field) without dropping the other
  writer's untouched fields.

**Importance behavior**

- R7. An authored-important chunk is always above the safe stop, regardless of
  structural score or the active attention budget.
- R8. Authored importance overrides noise demotion: an important chunk classified
  as mechanical noise is promoted back into the main walk.
- R9. The reviewer sees why a chunk is above the line — an authored "why" row
  stating the author marked it important (plus the note, when present).

**Notes behavior**

- R10. A chunk note renders beside that chunk's code, visually distinct from
  structured decision content, badged authored.
- R11. The whole-PR note renders as a banner at the top of the reader,
  distinct from the re-entry recap banner.
- R12. Notes are freeform text rendered as inert text (the existing
  `textContent`-only escaping discipline for all PR/author-derived strings).

**Authoring surfaces**

- R13. `/pr-pilot-capture` can set importance and a note on any anchored section
  and set the whole-PR note, writing them into the intent file.
- R14. The extension author mode is an explicit in-panel toggle; when on, the
  author can toggle importance and edit the note for the current chunk and edit
  the whole-PR note; edits persist locally until exported.
- R15. Author mode is visibly distinct from the reviewer experience so the author
  always knows which mode they're in.

## Acceptance Examples

- AE1. **Covers R7.** Budget = "Top 5"; author marked 8 chunks important. All 8
  important chunks are above the safe stop; the budget acts as a floor, not a
  ceiling, when importance exceeds it.
- AE2. **Covers R8.** A `pnpm-lock.yaml` change is classified as generated noise
  but the author marked it important → it appears in the main walk, not the noise
  pile.
- AE3. **Covers R6.** The skill wrote an entry for `src/render/Scene.tsx` with a
  decision; the author later, in the extension, marks that same file important
  and adds a note, then exports → the merged file keeps the decision AND gains
  importance + note; neither writer's fields are lost.
- AE4. **Covers R6.** Extension export contains an entry for `src/a.ts`; the
  committed file already has an entry for `src/b.ts` from the skill → the applied
  file contains both.
- AE5. **Covers R11, R12.** Whole-PR note contains markup-looking text (e.g.
  `<script>`) → it renders as literal, inert text in the banner.
- AE6. **Covers R14.** Author toggles importance on a chunk in author mode, then
  navigates away and back before exporting → the local edit is still present.

## Scope Boundaries

- **Sharing without a commit** (backend, gist, or GitHub PR-comment sync so
  reviewers see annotations without the author committing a file) — rejected;
  it would add a mutable shared store and network/auth surface the project has
  deliberately avoided.
- **Reviewer-side importance marking** — reviewers already have verdicts
  (approve / request-changes / comment); importance is an author-side signal.
- **Graded importance / weights** — importance is a boolean for v1; no priority
  levels or numeric weights.

## Dependencies / Assumptions

- Builds directly on the existing Mode 2 intent-file contract, the offscreen
  merge that lifts authored content onto chunks, and the `authored` provenance
  rung — all already present.
- Assumes the apply/handoff step is acceptable friction (author commits the
  exported file); this is the cost of keeping a single committed source of truth.
- Assumes the reviewer's attention-budget "above the line" set becomes the union
  of authored-important chunks and the top-K structural chunks.

## Outstanding Questions

**Resolve before planning**

- Q1. Apply mechanism: does export download a file the author saves to the intent
  path, copy JSON to the clipboard for a skill-side ingest command, or both? (The
  round-trip shape is decided; the exact mechanism is not.)

**Deferred to planning**

- Q2. Exact merge tie-break when the same anchor's *same* field is edited by both
  writers (default assumption: last-writer-wins per field).
- Q3. Where the author-mode toggle and per-chunk controls sit within the current
  panel layout, and how the local-edit store is keyed.
- Q4. Whether a chunk note without a decision should still render the authored
  "Decision" affordance or a lighter note-only treatment.
