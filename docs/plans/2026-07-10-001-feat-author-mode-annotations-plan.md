---
title: "feat: Author-mode annotations (importance + notes)"
status: active
date: 2026-07-10
origin: docs/brainstorms/2026-07-10-author-mode-annotations-requirements.md
---

# feat: Author-Mode Annotations (Importance + Notes)

## Summary

Let the PR author add judgment the structural ranker can't infer — mark chunks
**important**, and attach freeform **notes** at the whole-PR and per-chunk level —
from either `/pr-pilot-capture` or a new in-extension **author mode**. Everything
lands in the committed `docs/intent/<branch>.json`, merges onto the manifest with
`authored` provenance, and drives the reviewer's read: important chunks pin above
the safe stop (overriding rank and noise), the PR note shows as a banner, chunk
notes render beside the code.

---

## Problem Frame

PR Pilot ranks chunks structurally and already lets the author record *structured*
decisions (chosen / rationale / alternatives / reversibility / blast-radius) via
the capture skill, merged onto chunks as `authored` `DecisionNode`s. But an author
routinely knows things the ranker cannot derive and that don't fit the decision
shape: "this three-line change is the point of the PR," "ignore the test churn,"
"this file is a temporary shim." Today that context lives in the PR description or
scattered inline comments — surfaces the reviewer reads out of band and never
anchored to the ranked walk. There is no lightweight "this matters" signal, no
freeform aside separate from a decision, and no whole-PR annotation surface at
all. The reviewer's attention budget is spent purely on the machine's ranking,
with the author's cheapest, highest-signal guidance left on the floor.

This plan builds directly on the existing Mode 2 intent-file contract
(`src/manifest-model/intent.ts`), the offscreen merge that lifts authored content
onto chunks (`src/analysis/enrich.ts`), and the `authored` provenance rung
(`src/manifest-model/schema.ts`).

---

## Key Technical Decisions

- **Importance is its own chunk field, enforced at read time — not a score bump
  and not a noise clear.** The merge deliberately guards `score`, `noise`, and
  `signals` against authored overwrites (`STRUCTURAL_FACT_KEYS` in
  `src/analysis/enrich.ts`), so importance cannot ride on the numeric score or
  clear a noise classification at merge time. Instead importance is a dedicated,
  un-guarded boolean lifted onto the chunk with `authored` provenance; the budget
  partition and the reader projection consult it directly to pin the chunk above
  the safe stop and pull it out of the noise pile. The structural ranker is left
  untouched (see origin: Key Decisions).

- **Read-time enforcement lives in two existing pure functions.** Pinning is a
  change to `planBudget` (`src/content/ui/budget.ts`): important chunks are always
  within-budget, so the budget becomes a floor, not a ceiling, when importance
  exceeds K. Noise-override and important-first ordering are a change to
  `projectManifest` (`src/content/ui/model.ts`): important chunks join the main
  walk even when classified noise, and sort ahead of structural chunks.

- **The PR-whole note is a new top-level manifest field.** `enrichWithIntent`
  maps entries→chunks only; the intent file's root-level note is carried onto
  `NarrativeManifest.note` during assembly (`src/offscreen/index.ts`), with
  `authored` provenance semantics, and rendered as a banner mirroring the re-entry
  recap pattern (`src/content/ui/recap.ts`).

- **Notes are a freeform layer distinct from the structured decision.** A chunk
  `note` is plain prose with no chosen/rationale scaffolding, rendered beside the
  code separately from any `DecisionNode`. Both render via `textContent` only,
  preserving the U6 escaping guarantee for attacker-controlled PR/author strings.

- **The two-writer reconcile is a file-level concern in the authoring/export
  path, not the offscreen merge.** Both the capture skill and the in-extension
  export write `docs/intent/<branch>.json`. Each writer unions its entries into
  the existing file by anchor identity (path + optional symbol/line-range) so
  neither clobbers the other; same-anchor edits are last-writer-wins per touched
  field. The reviewer-side merge (`enrichWithIntent`) is unchanged — it already
  unions entries by resolved chunk id.

- **Author-mode edits are local until exported.** The in-extension editor
  persists to `chrome.storage.local` keyed by branch/PR; the content script never
  writes the repo or touches GitHub/the token (KTD1/KTD2). Export serializes an
  intent-file JSON the author commits (download + clipboard), with a capture-skill
  ingest as the apply path.

---

## High-Level Technical Design

Two writers feed one committed file; the reviewer side is a single read path where
importance and notes change behavior at projection/budget time, not at merge time.

```mermaid
flowchart TD
  subgraph Authoring["Authoring (writers)"]
    skill["/pr-pilot-capture<br/>(skill, in-repo)"]
    authmode["Extension author mode<br/>(local edits → export)"]
  end
  file["docs/intent/&lt;branch&gt;.json<br/>entries[] + root note<br/>(committed, union-by-anchor)"]
  skill --> file
  authmode -->|export: download + clipboard| file

  subgraph Analysis["Offscreen pipeline (runAnalysis)"]
    seg[segment] --> noise[classify noise] --> rank[rank/score] --> enrich["enrich: lift important + note<br/>onto chunks (authored);<br/>lift root note onto manifest"]
  end
  file -->|input.intent string| seg
  enrich --> manifest["NarrativeManifest<br/>chunk.important, chunk.note,<br/>manifest.note"]

  subgraph Reviewer["Reader (read-time enforcement)"]
    proj["projectManifest:<br/>important overrides noise +<br/>sorts first"]
    budget["planBudget:<br/>important pinned above safe stop"]
    render["render: importance marker,<br/>chunk note, PR-note banner"]
  end
  manifest --> proj --> budget --> render
```

Key point: the structural-fact guard in `enrichWithIntent` means `score`/`noise`
survive the merge intact. `important` is a NEW, un-guarded field, so it merges
cleanly; its *effect* (pin, noise-override) is applied downstream by `planBudget`
and `projectManifest`, never by mutating the guarded structural facts.

---

## Requirements Traceability

Origin requirements (`docs/brainstorms/2026-07-10-author-mode-annotations-requirements.md`):

- Data model & round-trip (R1–R4) → U1, U2, U11
- Merge & provenance (R5–R6) → U3, U4, U11
- Importance behavior (R7–R9) → U5, U6, U7
- Notes behavior (R10–R12) → U7, U8
- Authoring surfaces (R13–R15) → U9, U10, U11

---

## Implementation Units

Grouped into three phases: **A — data & merge** (U1–U4), **B — reviewer
experience** (U5–U8), **C — authoring** (U9–U11). Phase B depends on A; Phase C
depends on A (and B for the in-panel editor's live preview).

### U1. Schema additions: importance + notes fields

**Goal:** Add the data-model fields the whole feature hangs off, on both the
intent-file contract and the manifest.
**Requirements:** R1, R2 (partial R5).
**Dependencies:** none.
**Files:** `src/manifest-model/intent.ts`, `src/manifest-model/schema.ts`.
**Approach:** On `IntentEntry` add optional `important?: boolean` and
`note?: string` (distinct from `decision`). On `IntentFile` add optional
`note?: string` (the whole-PR note). On `Chunk` add optional `important?: boolean`
and `note?: string`. On `NarrativeManifest` add optional `note?: string`. Document
that `important`/`note` carry `authored` provenance semantics via the chunk's
existing `provenance` field (no per-field provenance struct — consistent with how
`decision` works today). Do NOT bump `MANIFEST_SCHEMA_VERSION` or
`INTENT_SCHEMA_VERSION` — these are additive optional fields and validation
tolerates unknown fields (forward-compat, per both schema headers).
**Patterns to follow:** the existing optional-field style on `Chunk` and the
`DecisionNode` container comments in `src/manifest-model/schema.ts`.
**Test scenarios:** Test expectation: none — pure type additions, exercised by
U2 (validation) and U3 (merge) tests.
**Verification:** `npm run typecheck` passes with the new fields referenced by
U2/U3.

### U2. Validate the new intent-file fields

**Goal:** Accept and range-check the new fields; keep the tolerant, unknown-field
posture.
**Requirements:** R3.
**Dependencies:** U1.
**Files:** `src/manifest-model/intent-validate.ts`,
`test/manifest-model/intent-validate.test.ts`.
**Approach:** In `validateEntry`, when present, require `important` to be a boolean
and `note` to be a string, pushing a dotted-path issue otherwise
(`entries[N].important`, `entries[N].note`). In the root validator, when present,
require the file-level `note` to be a string (`note`). Preserve the existing
"unknown fields intentionally NOT rejected" behavior and the same-object
narrowing so unknown fields ride along.
**Patterns to follow:** existing `if ('field' in value)` guards and
`IntentValidationIssue` dotted-path messages in the same file.
**Test scenarios:**
- Valid `important: true` + `note: "..."` on an entry → `valid: true`, values
  preserved.
- Root-level `note` string → `valid: true`, preserved.
- `important: "yes"` (string) → `valid: false`, issue path `entries[0].important`.
- `note: 42` on entry and on root → `valid: false`, correct issue paths.
- Unknown extra field alongside the new fields → still `valid: true` (tolerated).
- `parseIntentFile` on malformed JSON → `valid: false`, never throws (regression).
**Verification:** validation test file passes; malformed input still degrades to
`valid: false`.

### U3. Merge importance + chunk note onto chunks

**Goal:** Lift `entry.important` and `entry.note` onto the matched chunk with
`authored` provenance, without disturbing guarded structural facts.
**Requirements:** R5 (chunk-level), part of R8/R9 data.
**Dependencies:** U1.
**Files:** `src/analysis/enrich.ts`, `test/analysis/enrich.test.ts`.
**Approach:** In `mergeEntryOntoChunk`/`buildDecisionNode` neighborhood, extend the
authored candidate to carry `important` and `note` from the entry. Ensure
`important` and `note` are NOT added to `STRUCTURAL_FACT_KEYS` (they must be
mergeable). Confirm `resolveNode` still guards `score`/`noise`/`signals` so an
authored entry cannot alter ranking or demotion. Keep the existing `mergedById`
behavior (later entry wins for the same resolved chunk).
**Patterns to follow:** `buildDecisionNode` and `resolveNode` usage already in
`src/analysis/enrich.ts`; mirror how `decision` is lifted.
**Test scenarios:**
- `Covers AE3.` Entry with `important: true` + `note` on a path → matched chunk
  has `important === true`, `note` set, `provenance === 'authored'`, AND its
  pre-existing `decision` (from another entry on the same anchor) is retained.
- Authored entry does NOT overwrite the chunk's `score` or `noise` (guard holds).
- Entry with only `note` (no `important`) → `note` set, `important` undefined.
- Entry anchor path absent from diff → entry lands in `issues`, no chunk mutated
  (existing behavior unchanged).
**Verification:** enrich tests pass; structural-fact guard assertions green.

### U4. Carry the PR-whole note onto the manifest

**Goal:** Surface the intent file's root note on `NarrativeManifest.note`.
**Requirements:** R5 (PR-level).
**Dependencies:** U1, U2.
**Files:** `src/offscreen/index.ts`, `test/offscreen/pipeline.test.ts`.
**Approach:** In `runAnalysis` after the enrich step, when a valid intent file was
parsed, set `manifest.note` from the intent file's root `note`. Prefer extending
`enrichIntentInto` to return `{ chunks, note }` (or read the parsed note in
`runAnalysis`) so the single parse is reused. When intent is absent or invalid,
`manifest.note` stays undefined (the existing KTD-M4 warn-and-continue posture is
preserved).
**Patterns to follow:** the existing `enrichIntentInto` gating and
`parseIntentFile` warn-and-continue in `src/offscreen/index.ts`.
**Test scenarios:**
- Intent file with root `note` → assembled `manifest.note` equals it.
- No intent input → `manifest.note` undefined.
- Invalid intent JSON → `manifest.note` undefined, no throw, chunks unchanged.
**Verification:** pipeline test asserts `manifest.note` across the three cases.

### U5. Pin important chunks above the safe stop

**Goal:** Important chunks are always within budget; the budget becomes a floor,
not a ceiling.
**Requirements:** R7.
**Dependencies:** U1 (field), independent of merge for unit testing.
**Files:** `src/content/ui/budget.ts`, `test/content/ui/budget.test.ts`,
`test/content/ui/reader-budget.test.ts`.
**Approach:** In `planBudget`, mark every chunk with `important === true` as
`withinBudget` regardless of the top-K cutoff; the above-line set is the union of
important chunks and the top-K structural chunks. Keep `cutoffScore` describing
the structural boundary. `count` reflects the union size. Reader consumption via
`#recomputeWalk` needs no change beyond consuming the updated plan.
**Patterns to follow:** the existing ranked-sort + `withinIndices` construction in
`planBudget`.
**Test scenarios:**
- `Covers AE1.` 8 important chunks, budget `count: 5` → all 8 above the line;
  `count === 8`; below-line excludes all important.
- No important chunks → behavior identical to today (regression across existing
  `planBudget` cases).
- One important chunk that also ranks in the top-K → not double-counted.
- Reader integration: important chunk below structural cutoff still appears in the
  walk after `setBudget`.
**Verification:** budget + reader-budget tests pass, including existing cases
unchanged.

### U6. Importance overrides noise demotion + orders first

**Goal:** An important chunk joins the main walk even when classified noise, and
sorts ahead of structural chunks.
**Requirements:** R8, and the ordering half of R7.
**Dependencies:** U1.
**Files:** `src/content/ui/model.ts`, `test/content/ui/model.test.ts`,
`test/content/ui/navigation.test.ts`.
**Approach:** In `projectManifest`, treat `important === true` as forcing the
chunk into `main` even if `chunk.noise` is set, and exclude such chunks from the
`noise` pile. Within `main`, stable-sort important chunks ahead of the rest while
preserving existing relative order inside each group (do not disturb the
`causalOrder`/`commitOrder`-derived order among non-important chunks).
**Patterns to follow:** the existing `seen`/bucket construction and stable append
in `projectManifest`.
**Test scenarios:**
- `Covers AE2.` Chunk with `noise` + `important: true` → present in `main`, absent
  from `noise` pile.
- Non-important noise chunk → still in `noise` pile (regression).
- Two important chunks → appear first in `main`, in their original relative order.
- Order toggle (causal↔commit) keeps important-first invariant.
**Verification:** model + navigation tests pass; existing noise/order cases green.

### U7. Reviewer rendering: importance marker + chunk note

**Goal:** Show the author's importance and note beside the chunk, badged authored,
distinct from the structured decision.
**Requirements:** R9, R10, R12.
**Dependencies:** U1, U6.
**Files:** `src/content/ui/view.ts`, `src/content/ui/overlay.ts` (CSS),
`test/content/ui/navigation.test.ts`, `test/content/ui/decision-render.test.ts`.
**Approach:** In `renderChunkCard`, when `chunk.important`, render an authored
importance marker in the meta line (e.g., a star + "Author: important") and add an
authored why-row explaining the chunk is above the line by author judgment. When
`chunk.note` is set, render it beside the code as a distinct authored note block
(not inside the `DecisionNode` treatment). All author strings via `textContent`.
Add CSS within the existing token system.
**Patterns to follow:** `provenanceBadge`/authored badge styling and the
`decisionSection` render structure in `src/content/ui/view.ts`; escaping
discipline throughout the module.
**Test scenarios:**
- `chunk.note` containing markup (`<script>`) → renders inert text (escaping).
- `chunk.important` → importance marker present with authored provenance attr.
- Chunk with a note but no decision → note renders; no empty decision scaffolding.
- Chunk with both a decision and a note → both render, visually separable.
**Verification:** render tests pass; escaping test extended for notes.

### U8. Reviewer rendering: PR-whole note banner

**Goal:** Render `manifest.note` as a banner at the top of the reader.
**Requirements:** R11, R12.
**Dependencies:** U4.
**Files:** new `src/content/ui/pr-note.ts` (or a function beside
`src/content/ui/recap.ts`), `src/content/inject.ts`, `src/content/ui/overlay.ts`
(CSS), `test/content/ui/pr-note.test.ts`.
**Approach:** Add a render function that returns a banner element for a non-empty
`manifest.note` (and `undefined` otherwise, mirroring `renderRecap`). Mount it in
`renderManifest` at the top of the panel body, distinct from the recap banner
(different `part` name, e.g., `pr-note`). Text via `textContent`.
**Patterns to follow:** `renderRecap` in `src/content/ui/recap.ts` (return-
undefined-when-empty, `part` hook, `textContent`).
**Test scenarios:**
- `Covers AE5.` `manifest.note` with markup → inert text in the banner.
- No `manifest.note` → no banner mounted.
- Banner carries a stable `part` distinct from `recap`.
**Verification:** new pr-note test passes; inject wiring renders banner when
present.

### U9. Capture-skill authoring of importance + notes

**Goal:** `/pr-pilot-capture` can mark a section important, attach a chunk note,
and set the whole-PR note, writing them into the intent file.
**Requirements:** R13.
**Dependencies:** U1, U2 (the file it writes must validate).
**Files:** `.claude/skills/pr-pilot-capture/SKILL.md`,
`.claude/skills/pr-pilot-capture/references/signal-catalog.md` (if importance
belongs in the catalog), `.claude/skills/pr-pilot-capture/references/verification-gate.md`.
**Approach:** Extend the skill's capture and emit steps so an anchored section can
be flagged `important` and given a `note`, and a root-level `note` can be set. The
emitted JSON must union into any existing `docs/intent/<branch>.json` by anchor
(the reconcile rule formalized in U11), not overwrite it. Keep the
confirm/correct verification gate.
**Patterns to follow:** the existing entry-emission and verification-gate
structure already in the skill.
**Test scenarios:** Test expectation: none — the skill is prompt-driven markdown
with no executable unit; the emitted file is covered by U2 validation and U11
reconcile tests.
**Verification:** a hand-run of the skill on a sample branch produces a
`docs/intent/<branch>.json` that passes `validateIntentFile` and carries
importance + notes.

### U10. In-extension author mode: editor + local store

**Goal:** An explicit in-panel author mode to toggle importance, edit a chunk
note, and edit the PR note, persisted locally.
**Requirements:** R14, R15.
**Dependencies:** U1; renders alongside U7/U8 surfaces.
**Files:** new `src/content/ui/author-mode.ts`, `src/content/inject.ts` (wire the
toggle), `src/content/ui/overlay.ts` (CSS), `test/content/ui/author-mode.test.ts`,
`src/config.ts` (storage key, following the spotlight-pref pattern).
**Approach:** Add an explicit author-mode toggle in the panel, visually distinct
from the reviewer experience (R15). When on, the current chunk gains an importance
toggle and a note field, and a PR-note field is editable. Edits persist to
`chrome.storage.local` keyed by branch/PR (mirroring the spotlight-enabled pref in
`src/config.ts`). Keyboard note fields must stay excluded from the reader's
navigation shortcuts (the existing keydown guard already skips INPUT/TEXTAREA).
Author-mode edits update local state only — no repo write here (export is U11).
**Patterns to follow:** `BudgetController`/`VerdictController` controller shape and
`loadSpotlightEnabled`/storage-change wiring in `src/content/inject.ts` and
`src/config.ts`; the keydown guard in `src/content/ui/reader.ts`.
**Test scenarios:**
- `Covers AE6.` Toggle importance on a chunk, re-render (navigate away/back)
  before export → local edit still present.
- Typing in the note field does not trigger reader navigation shortcuts.
- Author mode renders a visibly distinct affordance from reviewer mode.
- PR-note edit persists to the local store keyed by branch/PR.
**Verification:** author-mode tests pass; storage round-trips under the stub.

### U11. Export + apply + two-writer reconcile

**Goal:** Serialize the local author-mode edits into an intent-file JSON the author
commits, unioned with the existing file so neither writer clobbers the other.
**Requirements:** R4, R6.
**Dependencies:** U10 (edits to serialize), U2 (output must validate),
U9 (skill is the other writer this reconciles against).
**Files:** `src/content/ui/author-mode.ts` (export/serialize), `src/content/inject.ts`
(the intent the manifest was built from, for the reconcile base),
`test/content/ui/author-mode.test.ts`.
**Approach:** Build an `IntentFile` from local edits: each edited chunk becomes/
updates an entry keyed by anchor (path + symbol/line-range derived from the
chunk), carrying `important`/`note`; the PR note becomes the root `note`. Union
against the intent the extension already received for this PR (the SW-provided
`input.intent`) so committed skill-authored entries and untouched fields survive;
same-anchor edits are last-writer-wins per touched field. Export offers **download**
(a file the author saves to `docs/intent/<branch>.json`) **and copy-to-clipboard**;
document a capture-skill ingest as the "apply" path. No GitHub/token access — the
content script only produces text (KTD1/KTD2).
**Patterns to follow:** `branchToSlug`/`intentFilePath` in
`src/manifest-model/intent.ts` for the target path; `enrichWithIntent`'s
anchor-matching semantics as the reconcile key definition.
**Test scenarios:**
- `Covers AE3.` Local edit marks an existing skill-authored anchor important +
  adds a note; export → merged file keeps the skill's decision AND gains
  importance + note; no field lost.
- `Covers AE4.` Export entry for one path; existing file has an entry for a
  different path → merged file contains both.
- Exported JSON passes `validateIntentFile`.
- Clipboard and download paths emit identical JSON.
- Reconcile with no pre-existing file → export is just the local edits.
**Verification:** export tests pass; round-trip JSON validates and reconciles
without clobber.

---

## Scope Boundaries

**In scope:** everything in the origin requirements — schema, validation, merge,
PR-note assembly, reviewer rendering (pin, banner, badges), capture-skill
authoring, in-extension author mode, and the export/apply reconcile.

**Out of scope (origin non-goals):**
- Sharing annotations without a commit (backend / gist / GitHub PR-comment sync) —
  rejected to preserve the "content script never touches GitHub/token" invariant.
- Reviewer-side importance marking — reviewers already have verdicts.
- Graded importance / weights — importance is boolean for v1.

### Deferred to Follow-Up Work

- Auto-writing `docs/intent/<branch>.json` from the extension (would need a native
  messaging host or a companion CLI) — the download + clipboard + skill-ingest path
  ships first.
- A dedicated note-only render treatment vs. reusing decision affordances beyond
  what U7 needs (origin Q4).

---

## Risks & Dependencies

- **Merge guard regression.** If `important`/`note` were accidentally added to
  `STRUCTURAL_FACT_KEYS`, importance would silently never merge. U3 explicitly
  asserts the field merges AND that `score`/`noise` remain guarded.
- **Ordering churn.** Sorting important-first in `projectManifest` must not
  reshuffle the existing order among non-important chunks or destabilize the
  order-toggle; U6 covers this with regression cases.
- **Two-writer divergence.** The reconcile base is the intent the extension
  received at build time, which may be staler than what's committed if the author
  committed skill output after the page loaded. Mitigation: reconcile unions by
  anchor (additive), and the author reviews the diff before committing; noted as
  an assumption below.
- **Dependency:** builds on the existing Mode 2 contract, offscreen merge, and
  `authored` provenance — all present in the repo.

---

## Assumptions

- The apply/handoff friction (author commits the exported file) is acceptable —
  the cost of a single committed source of truth (origin: Dependencies).
- The reviewer's above-the-line set is the union of authored-important chunks and
  the top-K structural chunks.
- Export's reconcile base is the SW-provided `input.intent` for the current PR.

---

## Open Questions (Deferred to Implementation)

- Q1 (export mechanism) — resolved by decision: download **and** clipboard, with a
  capture-skill ingest as apply. Revisit only if a single path proves simpler.
- Same-anchor same-field tie-break beyond last-writer-wins (origin Q2) — settle
  when the reconcile code meets real data.
- Exact placement of the author-mode toggle and per-chunk controls in the current
  panel layout, and the precise local-store key shape (origin Q3).
- Whether a note without a decision should reuse the "Decision" affordance or a
  lighter treatment (origin Q4).

---

## Sources & Research

- Origin requirements: `docs/brainstorms/2026-07-10-author-mode-annotations-requirements.md`.
- Intent contract: `src/manifest-model/intent.ts`, `src/manifest-model/intent-validate.ts`.
- Manifest model + provenance precedence: `src/manifest-model/schema.ts`.
- Offscreen merge + structural-fact guard: `src/analysis/enrich.ts`
  (`enrichWithIntent`, `mergeEntryOntoChunk`, `buildDecisionNode`,
  `STRUCTURAL_FACT_KEYS`, `resolveNode`).
- Pipeline assembly: `src/offscreen/index.ts` (`runAnalysis`, `enrichIntentInto`).
- Ranking + ordering: `src/analysis/rank.ts` (`aggregateScore`, `buildCausalOrder`).
- Noise classification: `src/analysis/noise.ts` (`classifyFiles`, `classifyMovedChunks`).
- Read-time surfaces: `src/content/ui/budget.ts` (`planBudget`),
  `src/content/ui/model.ts` (`projectManifest`), `src/content/ui/view.ts`
  (`renderChunkCard`), `src/content/ui/recap.ts` (banner pattern),
  `src/content/inject.ts` (`renderManifest`).
- Capture skill: `.claude/skills/pr-pilot-capture/SKILL.md` (+ `references/`),
  `.claude/hooks/require-author-intent.mjs`.
- Local-pref/storage pattern: `src/config.ts` (spotlight-enabled).
