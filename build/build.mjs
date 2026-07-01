#!/usr/bin/env node
/**
 * Wave 0 placeholder build.
 *
 * The full Wave-2 build (U2) will: bundle the three execution contexts
 * (content script, service worker, offscreen document) with esbuild as ESM,
 * copy per-language grammar `.wasm` files into `dist/offscreen/grammars/`, and
 * select the correct manifest for the target browser.
 *
 * For now it only performs build-time manifest selection so the pipeline shape
 * (KTD7: Chrome `service_worker` vs Firefox `scripts`) is established. It does
 * NOT yet emit runnable extension bundles.
 */
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
await mkdir(distDir, { recursive: true });
await copyFile(resolve(projectRoot, manifestFile), resolve(distDir, 'manifest.json'));

console.log(`[build] Wave 0 placeholder: selected ${manifestFile} -> dist/manifest.json (target=${target}).`);
console.log('[build] Bundling of src/ contexts and grammar copy is not implemented yet (U2).');
