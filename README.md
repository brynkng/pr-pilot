# PR Narrative Reader

A greenfield Chrome (MV3) browser extension that turns a bare GitHub PR into a prioritized, navigable narrative — walk it end-to-end or skip to the ranked-important chunks, each with a legible structural "why," collapse rename/generated noise, and submit an approve/request-changes/comment review without leaving the page. v1 runs entirely client-side on computable signals (no AI, no backend), stores a user-supplied GitHub token, and produces a versioned, provenance-badged **narrative manifest** that later phases (AI authoring, retroactive AI, Intent Ledger) populate without reshaping the Reader.

## Status

Wave 0 (foundation): project scaffold + U1 narrative manifest model & validation. See `docs/plans/2026-07-01-001-feat-pr-narrative-reader-plan.md` (in the plan's originating repo) for the full plan.

## Toolchain

- TypeScript (strict, ES2022, ESM), `moduleResolution: bundler`.
- [Vitest](https://vitest.dev/) for tests: `npm test`.
- Type checking: `npm run typecheck`.
- Bundler: [esbuild](https://esbuild.github.io/) (MV3-friendly; emits ESM). `npm run build` is a Wave 0 placeholder — it selects the per-browser manifest and is not yet a full bundle.
- Cross-browser via `webextension-polyfill` (`browser.*`) + build-time manifest selection (`manifest.chrome.json` vs `manifest.firefox.json`).

## Layout

- `src/manifest-model/` — the narrative manifest: versioned types, provenance model, precedence rule, validation. The single versioned seam between analysis and UI.
- `manifest.chrome.json` / `manifest.firefox.json` — MV3 manifest stubs (Chrome `service_worker` background + `offscreen`; Firefox `scripts` background + `gecko.id`).
- `build/` — manifest selection + bundling + grammar copy (placeholder in Wave 0).
- `test/` — mirrors `src/`.
