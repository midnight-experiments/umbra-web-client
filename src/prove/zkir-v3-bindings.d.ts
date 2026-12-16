// The installed `@midnightntwrk/zkir-v3`'s bindings and module, reached past its `exports` through the `@zkir-v3/`
// alias (`vite.config.ts`): the package's own types, and the call that hands the bindings the instantiated module.
declare module "@zkir-v3/midnight_zkir_wasm_bg.js" {
  export const check: typeof import("@midnightntwrk/zkir-v3").check;
  export const prove: typeof import("@midnightntwrk/zkir-v3").prove;
  export const Zkir: typeof import("@midnightntwrk/zkir-v3").Zkir;
  export function __wbg_set_wasm(exports: WebAssembly.Exports): void;
}

declare module "@zkir-v3/midnight_zkir_wasm_bg.wasm?url" {
  const url: string;
  export default url;
}
