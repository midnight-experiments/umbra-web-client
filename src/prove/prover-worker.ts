/// <reference lib="webworker" />
/**
 * The prover in the page: a worker that holds the ledger's own prover compiled to WebAssembly (`vendor/zkir-mt`, the
 * threaded build) and its pool of threads. The wallet's worker starts it, hands it one proof's input at a time and
 * takes the proof back; the two share nothing but bytes.
 *
 * - The pool is started from inside this worker, once: another size needs another worker. While a proof runs this
 *   worker's own thread waits for the pool, so it answers nothing else until the proof ends.
 * - The proving material is asked of the wallet's worker file by file (`need`), which reads each from its store and
 *   checks its hash; a file is kept here until `forget`, sent before each transaction.
 * - An error anywhere here or in the pool, a trap for lack of memory among them, is reported as `error`: the worker
 *   is not used again after one.
 *
 * In: `init`, `prove`, `check`, `file`, `forget`. Out: `loaded`, `ready`, `need`, `done`, `failed`, `error`.
 */

import init, { initThreadPool, provingProvider } from "../../vendor/zkir-mt/midnight_zkir_wasm_mt.js";
import wasmUrl from "../../vendor/zkir-mt/midnight_zkir_wasm_mt_bg.wasm?url";
import { CIRCUITS } from "./material.js";

export type ToProver =
  | { readonly type: "init"; readonly threads: number }
  | { readonly type: "prove"; readonly id: number; readonly preimage: Uint8Array; readonly keyLocation: string; readonly overwriteBindingInput?: bigint | undefined }
  | { readonly type: "check"; readonly id: number; readonly preimage: Uint8Array; readonly keyLocation: string }
  | { readonly type: "file"; readonly path: string; readonly bytes?: Uint8Array; readonly error?: string }
  | { readonly type: "forget" };

export type FromProver =
  | { readonly type: "loaded" }
  | { readonly type: "ready"; readonly threads: number; readonly startMs: number }
  | { readonly type: "need"; readonly path: string }
  | { readonly type: "done"; readonly id: number; readonly result: unknown; readonly memoryBytes: number }
  | { readonly type: "failed"; readonly id: number; readonly error: string }
  | { readonly type: "error"; readonly error: string };

const scope = self as unknown as DedicatedWorkerGlobalScope;
const post = (message: FromProver, transfer: Transferable[] = []): void => scope.postMessage(message, transfer);
const describe = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

let memory: WebAssembly.Memory | undefined;
let prover: ReturnType<typeof provingProvider> | undefined;

/** The material's files as the wallet's worker gave them, and those asked for and not answered yet. */
const files = new Map<string, Promise<Uint8Array>>();
const asked = new Map<string, { resolve: (bytes: Uint8Array) => void; reject: (error: Error) => void }>();

function file(path: string): Promise<Uint8Array> {
  let held = files.get(path);
  if (held === undefined) {
    held = new Promise<Uint8Array>((resolve, reject) => {
      asked.set(path, { resolve, reject });
      post({ type: "need", path });
    });
    files.set(path, held);
    held.catch(() => files.delete(path));
  }
  return held;
}

/** What the prover asks its key material of: the circuits' files under the ledger's key locations, and the parameters. */
const keyMaterial = {
  async lookupKey(keyLocation: string): Promise<{ proverKey: Uint8Array; verifierKey: Uint8Array; ir: Uint8Array } | undefined> {
    const circuit = CIRCUITS[keyLocation];
    if (circuit === undefined) return undefined;
    const [proverKey, verifierKey, ir] = await Promise.all([file(`${circuit}.prover`), file(`${circuit}.verifier`), file(`${circuit}.bzkir`)]);
    return { proverKey: proverKey!, verifierKey: verifierKey!, ir: ir! };
  },
  getParams: (k: number): Promise<Uint8Array> => file(`bls_midnight_2p${k}`),
};

async function start(threads: number): Promise<void> {
  const started = performance.now();
  const instance = await init({ module_or_path: new URL(wasmUrl, self.location.href) });
  memory = instance.memory;
  await initThreadPool(threads);
  prover = provingProvider(keyMaterial);
  post({ type: "ready", threads, startMs: Math.round(performance.now() - started) });
}

scope.addEventListener("message", ({ data }: MessageEvent<ToProver>) => {
  switch (data.type) {
    case "init":
      start(data.threads).catch((error: unknown) => post({ type: "error", error: `the prover did not start: ${describe(error)}` }));
      return;
    case "file": {
      const waiting = asked.get(data.path);
      asked.delete(data.path);
      if (data.bytes !== undefined) waiting?.resolve(data.bytes);
      else waiting?.reject(new Error(data.error ?? `${data.path} was not given`));
      return;
    }
    case "forget":
      files.clear();
      return;
    case "prove":
    case "check": {
      if (prover === undefined) {
        post({ type: "failed", id: data.id, error: "the prover has not started" });
        return;
      }
      const run: Promise<unknown> = data.type === "prove" ? prover.prove(data.preimage, data.keyLocation, data.overwriteBindingInput) : prover.check(data.preimage, data.keyLocation);
      run.then(
        (result) => post({ type: "done", id: data.id, result, memoryBytes: memory?.buffer.byteLength ?? 0 }),
        (error: unknown) => post({ type: "failed", id: data.id, error: describe(error) }),
      );
      return;
    }
  }
});
// A trap inside the prover or its pool shows only here.
scope.addEventListener("error", (event) => post({ type: "error", error: `the prover failed: ${event.message}` }));
scope.addEventListener("unhandledrejection", (event) => post({ type: "error", error: `the prover failed: ${describe(event.reason)}` }));
post({ type: "loaded" });
