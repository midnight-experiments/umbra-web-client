/**
 * The prover worker's side of its messages with the wallet's worker (`./page-prover.ts`), apart from the worker's own
 * module so that a test runs it with the same provers outside a browser. `start` starts the threaded prover once, with
 * the pool's size asked for; the v3 prover is loaded when a dApp's circuit first needs it (`./circuit-runtime.ts`).
 *
 * In: `init`, `prove`, `check`, `rows`, `file`, `forget`. Out: `loaded`, `ready`, `need`, `done`, `failed`, `error`.
 */

import { type CircuitMaterial, CircuitProvers, type CircuitRuntime } from "./circuit-runtime.js";

export type ToProver =
  | { readonly type: "init"; readonly threads: number }
  | { readonly type: "prove"; readonly id: number; readonly preimage: Uint8Array; readonly keyLocation: string; readonly overwriteBindingInput?: bigint | undefined; readonly circuit?: CircuitMaterial }
  | { readonly type: "check"; readonly id: number; readonly preimage: Uint8Array; readonly keyLocation: string; readonly circuit?: CircuitMaterial }
  /** The rows of a circuit, as a power of two, from its ZKIR. */
  | { readonly type: "rows"; readonly id: number; readonly ir: Uint8Array }
  | { readonly type: "file"; readonly path: string; readonly bytes?: Uint8Array; readonly error?: string }
  | { readonly type: "forget" };

export type FromProver =
  | { readonly type: "loaded" }
  | { readonly type: "ready"; readonly threads: number; readonly startMs: number }
  | { readonly type: "need"; readonly path: string }
  | { readonly type: "done"; readonly id: number; readonly result: unknown; readonly memoryBytes: number }
  | { readonly type: "failed"; readonly id: number; readonly error: string }
  | { readonly type: "error"; readonly error: string };

/** The worker's scope as the loop uses it. */
export interface ProverScope {
  postMessage(message: FromProver): void;
  addEventListener(type: "message", listener: (event: { readonly data: ToProver }) => void): void;
}

export interface ProverLoopOptions {
  /** Starts the threaded prover with a pool of `threads`. */
  readonly start: (threads: number) => Promise<CircuitRuntime>;
  readonly v3: () => Promise<CircuitRuntime>;
  readonly now: () => number;
}

const describe = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

export function serveProver(scope: ProverScope, options: ProverLoopOptions): void {
  const post = (message: FromProver): void => scope.postMessage(message);
  /** The material's files as the wallet's worker gave them, and those asked for and not answered yet. */
  const files = new Map<string, Promise<Uint8Array>>();
  const asked = new Map<string, { resolve: (bytes: Uint8Array) => void; reject: (error: Error) => void }>();
  const file = (path: string): Promise<Uint8Array> => {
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
  };

  let threaded: CircuitRuntime | undefined;
  const provers = new CircuitProvers({
    v2: async () => {
      if (threaded === undefined) throw new Error("the prover has not started");
      return threaded;
    },
    v3: options.v3,
    file,
  });

  scope.addEventListener("message", ({ data }) => {
    switch (data.type) {
      case "init": {
        const started = options.now();
        options.start(data.threads).then(
          (runtime) => {
            threaded = runtime;
            post({ type: "ready", threads: data.threads, startMs: Math.round(options.now() - started) });
          },
          (error: unknown) => post({ type: "error", error: `the prover did not start: ${describe(error)}` }),
        );
        return;
      }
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
      case "check":
      case "rows": {
        if (threaded === undefined) {
          post({ type: "failed", id: data.id, error: "the prover has not started" });
          return;
        }
        const run: Promise<unknown> =
          data.type === "prove"
            ? provers.prove(data.preimage, data.keyLocation, data.overwriteBindingInput, data.circuit)
            : data.type === "check"
              ? provers.check(data.preimage, data.keyLocation, data.circuit)
              : provers.rows(data.ir);
        run.then(
          (result) => post({ type: "done", id: data.id, result, memoryBytes: provers.memoryBytes() }),
          (error: unknown) => post({ type: "failed", id: data.id, error: describe(error) }),
        );
        return;
      }
    }
  });
  post({ type: "loaded" });
}
