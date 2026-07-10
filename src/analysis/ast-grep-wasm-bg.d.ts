/**
 * `@ast-grep/wasm` ships type declarations only for its main entry (`wasm.js`),
 * not the `wasm_bg.js` glue we import directly for manual wasm instantiation
 * (see `astgrep.ts`). Map the subpath to the same public API, plus the internal
 * `__wbg_set_wasm` wiring hook we call during instantiation.
 */
declare module '@ast-grep/wasm/wasm_bg.js' {
  export * from '@ast-grep/wasm';
  export function __wbg_set_wasm(value: unknown): void;
}
