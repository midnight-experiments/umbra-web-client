/**
 * The prover of ZKIR v3 circuits, the npm package `@midnightntwrk/zkir-v3` (`docs/library.md`), instantiated here from
 * the module's bytes or a response that streams them, past the package's own entries, so that its memory can be
 * measured: the page's prover worker gives it the bundled module's URL, a test the file read from the installed
 * package. The bindings hold one module per realm, so the first instance is kept and given to every later caller.
 */

import * as bindings from "@zkir-v3/midnight_zkir_wasm_bg.js";
import type { CircuitRuntime } from "./circuit-runtime.js";

let loaded: Promise<CircuitRuntime> | undefined;

export function loadZkirV3(source: () => Promise<Response | BufferSource>): Promise<CircuitRuntime> {
  loaded ??= (async () => {
    const imports = { "./midnight_zkir_wasm_bg.js": bindings as unknown as WebAssembly.ModuleImports };
    const from = await source();
    const { instance } = from instanceof Response ? await WebAssembly.instantiateStreaming(from, imports) : await WebAssembly.instantiate(from, imports);
    bindings.__wbg_set_wasm(instance.exports);
    (instance.exports.__wbindgen_start as () => void)();
    const memory = instance.exports.memory as WebAssembly.Memory;
    return {
      check: (preimage, provider) => bindings.check(preimage, provider),
      prove: (preimage, provider, overwriteBindingInput) => bindings.prove(preimage, provider, overwriteBindingInput ?? undefined),
      rows: (ir) => {
        const zkir = bindings.Zkir.deserialize(ir);
        try {
          return zkir.getK();
        } finally {
          (zkir as unknown as { free(): void }).free();
        }
      },
      memoryBytes: () => memory.buffer.byteLength,
    };
  })();
  loaded.catch(() => (loaded = undefined));
  return loaded;
}
