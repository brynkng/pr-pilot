#!/usr/bin/env node
/**
 * Build pipeline.
 *
 * Established in Wave 0 (manifest selection) and extended in U4 to bundle the
 * offscreen document and stage its WASM assets:
 *
 *  - Build-time manifest selection (KTD7: Chrome `service_worker` vs Firefox
 *    `scripts`) → `dist/manifest.json`.
 *  - Bundle the offscreen analysis entry (`src/offscreen/index.ts`) as ESM →
 *    `dist/offscreen/index.js`.
 *  - Copy the per-language tree-sitter grammar `.wasm` files into
 *    `dist/offscreen/grammars/` — these are loaded at runtime via
 *    `chrome.runtime.getURL('offscreen/grammars/<lang>.wasm')` from
 *    `web_accessible_resources`. MV3 bans remote code, so grammars ship in the
 *    bundle rather than being fetched from a URL.
 *  - Copy the `web-tree-sitter` core runtime `web-tree-sitter.wasm` next to the
 *    offscreen bundle: `@ast-grep/wasm` calls `Parser.init()` (no options), so
 *    web-tree-sitter resolves its core wasm via `new URL('web-tree-sitter.wasm',
 *    import.meta.url)` — i.e. adjacent to the emitted offscreen module.
 *
 * The content-script and service-worker bundles remain U2's responsibility;
 * this build does not emit them yet.
 */
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const target = process.env.TARGET ?? process.argv[2] ?? 'chrome';
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const manifestByTarget = {
  chrome: 'manifest.chrome.json',
  firefox: 'manifest.firefox.json',
};

const manifestFile = manifestByTarget[target];
if (!manifestFile) {
  console.error(`Unknown build target "${target}". Use "chrome" or "firefox".`);
  process.exit(1);
}

const distDir = resolve(projectRoot, 'dist');
const offscreenDistDir = resolve(distDir, 'offscreen');
const grammarsDistDir = resolve(offscreenDistDir, 'grammars');

await mkdir(grammarsDistDir, { recursive: true });

// 1. Manifest selection.
await copyFile(resolve(projectRoot, manifestFile), resolve(distDir, 'manifest.json'));

/**
 * The bounded v1 grammar set, staged into `dist/offscreen/grammars/`. Kept in
 * sync with `BUNDLED_GRAMMARS` in `src/offscreen/index.ts`. Each source lives
 * in an installed `tree-sitter-*` package.
 */
const grammarCopies = [
  {
    from: 'node_modules/tree-sitter-javascript/tree-sitter-javascript.wasm',
    to: 'tree-sitter-javascript.wasm',
  },
  {
    from: 'node_modules/tree-sitter-typescript/tree-sitter-typescript.wasm',
    to: 'tree-sitter-typescript.wasm',
  },
  {
    from: 'node_modules/tree-sitter-typescript/tree-sitter-tsx.wasm',
    to: 'tree-sitter-tsx.wasm',
  },
  { from: 'node_modules/tree-sitter-json/tree-sitter-json.wasm', to: 'tree-sitter-json.wasm' },
];

// 2. Copy grammar `.wasm` files into dist/offscreen/grammars/.
for (const { from, to } of grammarCopies) {
  await copyFile(resolve(projectRoot, from), resolve(grammarsDistDir, to));
}

// 3. Copy the web-tree-sitter core runtime next to the offscreen bundle.
await copyFile(
  resolve(projectRoot, 'node_modules/web-tree-sitter/web-tree-sitter.wasm'),
  resolve(offscreenDistDir, 'web-tree-sitter.wasm'),
);

/**
 * `web-tree-sitter` ships a dual (Node + browser) bundle whose ESM entry
 * statically imports Node built-ins (`fs/promises`, `module`) for a code path
 * guarded at runtime by `ENVIRONMENT_IS_NODE`. In the offscreen document only
 * the browser path runs, so we stub those built-ins to empty modules; leaving
 * them unresolved fails the browser bundle, and bundling real Node polyfills
 * would be dead weight (and MV3-hostile).
 */
const stubNodeBuiltins = {
  name: 'stub-node-builtins',
  setup(build) {
    const stubbed = /^(node:)?(fs|fs\/promises|module|path|url|worker_threads|crypto)$/;
    build.onResolve({ filter: stubbed }, (args) => ({
      path: args.path,
      namespace: 'node-stub',
    }));
    build.onLoad({ filter: /.*/, namespace: 'node-stub' }, () => ({
      contents: 'export default {}; export const createRequire = () => () => ({});',
      loader: 'js',
    }));
  },
};

// 4. Bundle the offscreen analysis entry (ESM).
await esbuild.build({
  entryPoints: [resolve(projectRoot, 'src/offscreen/index.ts')],
  outfile: resolve(offscreenDistDir, 'index.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  // The ast-grep core wasm is imported as an ESM module; emit it as a file
  // asset so the browser instantiates it from the extension origin (no remote
  // code — MV3). Grammar + web-tree-sitter core wasm are staged above.
  loader: { '.wasm': 'file' },
  plugins: [stubNodeBuiltins],
  logLevel: 'info',
});

console.log(`[build] Selected ${manifestFile} -> dist/manifest.json (target=${target}).`);
console.log('[build] Bundled src/offscreen/index.ts -> dist/offscreen/index.js.');
console.log(
  `[build] Staged ${grammarCopies.length} grammar wasm + web-tree-sitter core into dist/offscreen/.`,
);
console.log('[build] Content-script / service-worker bundling is U2 (not emitted here).');
