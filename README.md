# PR Narrative Reader

A greenfield Chrome (MV3) browser extension that turns a bare GitHub PR into a prioritized, navigable narrative — walk it end-to-end or skip to the ranked-important chunks, each with a legible structural "why," collapse rename/generated noise, and submit an approve/request-changes/comment review without leaving the page. v1 runs entirely client-side on computable signals (no AI, no backend), stores a user-supplied GitHub token, and produces a versioned, provenance-badged **narrative manifest** that later phases (AI authoring, retroactive AI, Intent Ledger) populate without reshaping the Reader.

## Status

Wave 0 (foundation): project scaffold + U1 narrative manifest model & validation. See `docs/plans/2026-07-01-001-feat-pr-narrative-reader-plan.md` (in the plan's originating repo) for the full plan.

## Toolchain

- TypeScript (strict, ES2022, ESM), `moduleResolution: bundler`.
- [Vitest](https://vitest.dev/) for tests: `npm test`.
- Type checking: `npm run typecheck`.
- Bundler: [esbuild](https://esbuild.github.io/). `npm run build` selects the per-browser manifest and bundles every entry, choosing format by **load mode**: the service worker, options page, and offscreen document as **ESM** (loaded as modules), and the manifest-injected **content scripts as IIFE** — a content script runs as a classic script, where a top-level `import`/`export` is a fatal `Uncaught SyntaxError: Unexpected token 'export'` at load. See `build/build.mjs`.
- Cross-browser via `webextension-polyfill` (`browser.*`) + build-time manifest selection (`manifest.chrome.json` vs `manifest.firefox.json`).

## Layout

- `src/manifest-model/` — the narrative manifest: versioned types, provenance model, precedence rule, validation. The single versioned seam between analysis and UI.
- `manifest.chrome.json` / `manifest.firefox.json` — MV3 manifest stubs (Chrome `service_worker` background + `offscreen`; Firefox `scripts` background + `gecko.id`).
- `build/` — manifest selection + esbuild bundling (ESM for module contexts, IIFE for content scripts) + grammar/WASM copy.
- `test/` — mirrors `src/`.
