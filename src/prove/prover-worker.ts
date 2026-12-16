/// <reference lib="webworker" />
/**
 * The prover in the page: a worker that holds the ledger's own prover compiled to WebAssembly (`vendor/zkir-mt`, the
 * threaded build) and its pool of threads, and the prover of ZKIR v3 circuits (`@midnightntwrk/zkir-v3`, one thread), loaded
 * when a dApp's circuit first needs it. The wallet's worker starts it, hands it one proof's input at a time and takes
 * the proof back; the two share nothing but bytes. Its messages are `./prover-loop.ts`'s.
 *
 * - The pool is started from inside this worker, once: another size needs another worker. While a proof runs this
 *   worker's own thread waits for the pool, so it answers nothing else until the proof ends.
 * - The proving material is asked of the wallet's worker file by file (`need`), which reads each from its store and
 *   checks its hash; a file is kept here until `forget`, sent before each transaction. A dApp's key material comes with
 *   its request and is not kept after it.
 * - An error anywhere here or in the pool, a trap for lack of memory among them, is reported as `error`: the worker
 *   is not used again after one.
 */

import init, { check, initThreadPool, prove, Zkir } from "../../vendor/zkir-mt/midnight_zkir_wasm_mt.js";
import wasmUrl from "../../vendor/zkir-mt/midnight_zkir_wasm_mt_bg.wasm?url";
import v3Url from "@zkir-v3/midnight_zkir_wasm_bg.wasm?url";
import { type FromProver, type ProverScope, serveProver } from "./prover-loop.js";

export type { FromProver, ToProver } from "./prover-loop.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const describe = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));
const post = (message: FromProver): void => scope.postMessage(message);

serveProver(scope as unknown as ProverScope, {
  start: async (threads) => {
    const instance = await init({ module_or_path: new URL(wasmUrl, self.location.href) });
    await initThreadPool(threads);
    const memory = instance.memory;
    return {
      check: (preimage, source) => check(preimage, source),
      prove: (preimage, source, overwriteBindingInput) => prove(preimage, source, overwriteBindingInput),
      rows: (ir) => {
        const zkir = Zkir.deserialize(ir);
        try {
          return zkir.getK();
        } finally {
          zkir.free();
        }
      },
      memoryBytes: () => memory.buffer.byteLength,
    };
  },
  v3: async () => (await import("./zkir-v3.js")).loadZkirV3(() => fetch(new URL(v3Url, self.location.href))),
  now: () => performance.now(),
});
// A trap inside the prover or its pool shows only here.
scope.addEventListener("error", (event) => post({ type: "error", error: `the prover failed: ${event.message}` }));
scope.addEventListener("unhandledrejection", (event) => post({ type: "error", error: `the prover failed: ${describe(event.reason)}` }));
