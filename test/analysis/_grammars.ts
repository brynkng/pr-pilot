/// <reference types="node" />
/**
 * Test helper: a `GrammarLoader` that resolves the bundled grammar `.wasm`
 * files from `src/offscreen/grammars/` on the local filesystem. Mirrors what
 * the offscreen document does with `chrome.runtime.getURL`, but with fs paths
 * so the WASM analysis runs under vitest/Node. In Node, `Language.load` reads
 * `libraryPath` as a filesystem path (a `file://` URL is not accepted), hence
 * the node path resolution here.
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GrammarLoader, GrammarSource } from '../../src/analysis/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const grammarsDir = resolve(here, '../../src/offscreen/grammars');

/** Filesystem grammar loader for the bounded v1 language set. */
export const fsGrammarLoader: GrammarLoader = async () => {
  const sources: GrammarSource[] = [
    { language: 'javascript', libraryPath: resolve(grammarsDir, 'tree-sitter-javascript.wasm') },
    { language: 'typescript', libraryPath: resolve(grammarsDir, 'tree-sitter-typescript.wasm') },
    { language: 'tsx', libraryPath: resolve(grammarsDir, 'tree-sitter-tsx.wasm') },
    { language: 'json', libraryPath: resolve(grammarsDir, 'tree-sitter-json.wasm') },
  ];
  return sources;
};
