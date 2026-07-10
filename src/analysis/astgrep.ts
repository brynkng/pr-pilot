/**
 * Manual instantiation of `@ast-grep/wasm` for the offscreen document.
 *
 * `@ast-grep/wasm` is a wasm-bindgen **"bundler"-target** package: its entry
 * (`wasm.js`) does, at top level,
 *
 *     import * as wasm from './wasm_bg.wasm';
 *     __wbg_set_wasm(wasm);
 *     wasm.__wbindgen_start();
 *
 * which only works in bundlers that instantiate a `.wasm` as an ES module
 * (webpack). esbuild cannot, so that entry compiles to a dangling `(void 0)()`
 * that throws the instant the module loads — crashing the whole offscreen
 * document before it can register its message listener (the "Receiving end does
 * not exist" failure the service worker then reports).
 *
 * We bypass the broken entry: import the pure JS glue (`wasm_bg.js`, which only
 * pulls in `web-tree-sitter` and defines the `__wbg_*` import callbacks + the API
 * functions), fetch the packaged `wasm_bg.wasm`, and instantiate it ourselves
 * with the glue as its import object (the wasm imports from module `./wasm_bg.js`
 * — verified via `WebAssembly.Module.imports`). Then wire the instance in via
 * `__wbg_set_wasm` and run `__wbindgen_start()`. All wasm is packaged with the
 * extension (MV3: no remote code) and fetched from `chrome.runtime.getURL`.
 *
 * The API functions (`parse`, etc.) close over the glue's module-internal `wasm`
 * binding, so they work once {@link initAstGrep} has resolved. Callers MUST await
 * `initAstGrep()` before the first `parse`/`initializeTreeSitter` call.
 */

import * as astGrep from '@ast-grep/wasm/wasm_bg.js';

export type { SgNode } from '@ast-grep/wasm/wasm_bg.js';

/** The ast-grep core wasm, copied next to the offscreen bundle by `build/build.mjs`. */
const AST_GREP_WASM_PATH = 'offscreen/wasm_bg.wasm';

/** Resolve the packaged wasm URL from the extension runtime (offscreen context). */
function resolveWasmUrl(): string {
  const runtime = (globalThis as { chrome?: { runtime?: { getURL?(p: string): string } } }).chrome
    ?.runtime;
  if (runtime?.getURL) return runtime.getURL(AST_GREP_WASM_PATH);
  // Fallback: resolve relative to the offscreen page (offscreen/index.html).
  const base = (globalThis as { location?: { href?: string } }).location?.href;
  return base ? new URL('wasm_bg.wasm', base).href : 'wasm_bg.wasm';
}

let ready: Promise<void> | undefined;

/** How the wasm bytes are obtained. Browser default = fetch the packaged binary. */
let loadWasmBytes: () => Promise<ArrayBuffer> = () =>
  fetch(resolveWasmUrl()).then((r) => r.arrayBuffer());

/**
 * Test-only seam: override how the ast-grep core wasm bytes are sourced (e.g.
 * read from `node_modules` under vitest, where there is no `fetch`/runtime URL).
 * Sets the source only if the wasm has NOT yet been instantiated — the wasm/
 * tree-sitter runtime must be instantiated exactly once per process (re-
 * instantiating corrupts its shared memory), so we never reset `ready`.
 */
export function __setAstGrepWasmBytesLoaderForTests(loader: () => Promise<ArrayBuffer>): void {
  if (!ready) loadWasmBytes = loader;
}

/**
 * Instantiate the ast-grep wasm exactly once (idempotent; safe to await from
 * many call sites). Rejects if the wasm can't be fetched/instantiated — callers
 * treat that as "structural parsing unavailable" and fall back to text handling.
 */
export function initAstGrep(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      const bytes = await loadWasmBytes();
      const { instance } = await WebAssembly.instantiate(bytes, {
        // The wasm imports its JS callbacks from this module name (wasm-bindgen
        // bundler target). The glue namespace supplies every `__wbg_*` function.
        './wasm_bg.js': astGrep as unknown as WebAssembly.ModuleImports,
      });
      (astGrep as unknown as { __wbg_set_wasm(v: unknown): void }).__wbg_set_wasm(instance.exports);
      (instance.exports as unknown as { __wbindgen_start(): void }).__wbindgen_start();
    })();
  }
  return ready;
}

// The wasm-bindgen API functions — re-exported so callers import from here (not
// the broken `@ast-grep/wasm` entry). They read the glue's internal `wasm`
// binding, which `initAstGrep()` populates.
export const parse = astGrep.parse;
export const initializeTreeSitter = astGrep.initializeTreeSitter;
export const registerDynamicLanguage = astGrep.registerDynamicLanguage;
