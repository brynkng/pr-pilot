#!/usr/bin/env node
/**
 * Build pipeline.
 *
 * Established in Wave 0 (manifest selection), extended in U4 (offscreen bundle +
 * WASM assets), and completed in U2 (service-worker, content-script, options,
 * and offscreen HTML) so both `chrome` and `firefox` targets build:
 *
 *  - Build-time manifest selection (KTD7: Chrome `service_worker` vs Firefox
 *    `scripts`) → `dist/manifest.json`.
 *  - Bundle the offscreen analysis entry (`src/offscreen/index.ts`) as ESM →
 *    `dist/offscreen/index.js`, plus its `offscreen/index.html` page.
 *  - Bundle the service worker (`src/background/index.ts` → `dist/background/index.js`),
 *    the content script (`src/content/inject.ts` → `dist/content/inject.js`), and
 *    the options page (`src/options/index.ts` → `dist/options/index.js` + its
 *    `options/index.html`) — the exact paths the manifests reference.
 *  - Copy the per-language tree-sitter grammar `.wasm` files into
 *    `dist/offscreen/grammars/` — these are loaded at runtime via
 *    `chrome.runtime.getURL('offscreen/grammars/<lang>.wasm')` from
 *    `web_accessible_resources`. MV3 bans remote code, so grammars ship in the
 *    bundle rather than being fetched from a URL.
 *  - Copy the `web-tree-sitter` core runtime `web-tree-sitter.wasm` next to the
 *    offscreen bundle: `@ast-grep/wasm` calls `Parser.init()` (no options), so
 *    web-tree-sitter resolves its core wasm via `new URL('web-tree-sitter.wasm',
 *    import.meta.url)` — i.e. adjacent to the emitted offscreen module.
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
const backgroundDistDir = resolve(distDir, 'background');
const contentDistDir = resolve(distDir, 'content');
const optionsDistDir = resolve(distDir, 'options');
const iconsDistDir = resolve(distDir, 'icons');

await mkdir(grammarsDistDir, { recursive: true });
await mkdir(backgroundDistDir, { recursive: true });
await mkdir(contentDistDir, { recursive: true });
await mkdir(optionsDistDir, { recursive: true });
await mkdir(iconsDistDir, { recursive: true });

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

// 3b. Copy the ast-grep core wasm next to the offscreen bundle. We instantiate it
// manually at runtime (see src/analysis/astgrep.ts) because @ast-grep/wasm's own
// entry — a wasm-bindgen "bundler"-target module — throws under esbuild.
await copyFile(
  resolve(projectRoot, 'node_modules/@ast-grep/wasm/wasm_bg.wasm'),
  resolve(offscreenDistDir, 'wasm_bg.wasm'),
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

// 4. Bundle the offscreen analysis entry (ESM) — carries the WASM analysis graph.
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

/**
 * 5a. Bundle the ES-module entries: the service worker and the options page.
 * Both are loaded AS modules — the manifest declares `"background": { …, "type":
 * "module" }` and `options/index.html` uses `<script type="module">` — so ESM is
 * correct here (and required if they use `import`/`export`). They import
 * `webextension-polyfill` (pure JS — no WASM), and the SW imports the
 * SW↔offscreen contract from the light `offscreen/contract.ts` (NOT
 * `offscreen/index.ts`), so neither drags in the tree-sitter/ast-grep WASM graph.
 */
const moduleEntries = [
  { in: 'src/background/index.ts', out: resolve(backgroundDistDir, 'index.js') },
  { in: 'src/options/index.ts', out: resolve(optionsDistDir, 'index.js') },
];

for (const bundle of moduleEntries) {
  await esbuild.build({
    entryPoints: [resolve(projectRoot, bundle.in)],
    outfile: bundle.out,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'info',
  });
}

/**
 * 5b. Bundle the content scripts as IIFEs — NOT ESM. Content scripts injected via
 * the manifest's `content_scripts` run as CLASSIC scripts: a top-level
 * `import`/`export` is a fatal `Uncaught SyntaxError: Unexpected token 'export'`
 * at load, and the whole script never runs. Both scripts `export` helpers for
 * their unit tests, so an ESM bundle emits a top-level `export {}` and fails to
 * load. An IIFE is self-contained (side effects only), which is exactly what a
 * content script needs.
 */
const contentScripts = [
  { in: 'src/content/inject.ts', out: resolve(contentDistDir, 'inject.js') },
  // The device-page autofill content script (zero-typing connect) — matched to
  // github.com/login/device* in the manifests, emitted as content/device-autofill.js.
  { in: 'src/content/device-autofill.ts', out: resolve(contentDistDir, 'device-autofill.js') },
];

for (const bundle of contentScripts) {
  await esbuild.build({
    entryPoints: [resolve(projectRoot, bundle.in)],
    outfile: bundle.out,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'info',
  });
}

/**
 * 6. Copy the static HTML pages the manifests / offscreen host reference. The
 * options page is the manifest's `options_ui` + `action` popup; the offscreen
 * page is loaded by `chrome.offscreen.createDocument('offscreen/index.html')`.
 */
const htmlCopies = [
  { from: 'src/options/index.html', to: resolve(optionsDistDir, 'index.html') },
  { from: 'src/offscreen/index.html', to: resolve(offscreenDistDir, 'index.html') },
];
for (const { from, to } of htmlCopies) {
  await copyFile(resolve(projectRoot, from), to);
}

// 6b. Copy the extension icons (manifest `icons` + `action.default_icon`, and
// the options-page favicon) into dist/icons/.
for (const size of [16, 32, 48, 128]) {
  await copyFile(
    resolve(projectRoot, `src/icons/icon-${size}.png`),
    resolve(iconsDistDir, `icon-${size}.png`),
  );
}

console.log(`[build] Selected ${manifestFile} -> dist/manifest.json (target=${target}).`);
console.log('[build] Bundled offscreen, background (SW), content, and options entries.');
console.log('[build] Copied options/index.html + offscreen/index.html into dist/.');
console.log(
  `[build] Staged ${grammarCopies.length} grammar wasm + web-tree-sitter core into dist/offscreen/.`,
);
