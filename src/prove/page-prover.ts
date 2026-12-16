/**
 * The prover in the page, as the wallet's worker holds it: it starts the prover's worker (`./prover-worker.ts`) when a
 * proof is first asked for, hands it one proof's input at a time, answers its requests for the proving material from
 * the store (`./material.ts`), and ends it when a proof is stopped, fails or runs past its time.
 *
 * - One proof at a time, in the order asked: a transfer's proofs peak lower in memory that way, and take about as
 *   long.
 * - A proof cannot be interrupted from inside: stopping one ends the worker and its pool, and the next proof starts a
 *   new one.
 * - The pool's size is fixed when the worker starts: a change of `threads` takes effect with the next worker, started
 *   before the next proof.
 */

import type { ProvingProvider } from "@midnightntwrk/ledger-v9";

import type { ProofCall } from "../send/prove.js";
import type { CircuitMaterial } from "./circuit-runtime.js";
import type { MaterialStore } from "./material.js";
import type { FromProver, ToProver } from "./prover-loop.js";

/** How long the prover's worker has to start, and one proof to end. */
const START_MS = 60_000;
const PROOF_MS = 15 * 60_000;
/** A dApp's circuit may have 2^17 rows, proved on one thread when it is ZKIR v3. */
const CIRCUIT_PROOF_MS = 60 * 60_000;

/**
 * The prover's memory above which its worker is ended once no proof waits: a WebAssembly memory never shrinks, and a
 * large circuit's proof would otherwise keep its peak held in the page.
 */
export const RELEASE_BYTES = 1024 * 1024 * 1024;

/** Thrown by a proof that was stopped (`stop`): nothing was kept of it. */
export class ProofStopped extends Error {
  override readonly name = "ProofStopped";
}

/** The prover's worker as this class uses it: a browser's `Worker`. */
export interface ProverWorker {
  postMessage(message: ToProver, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<FromProver>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

/** One of the Prover section's test transactions, of made-up keys, as last proved here. */
export interface TestProof {
  readonly name: string;
  readonly label: string;
  readonly state: "waiting" | "running" | "done" | "failed" | "stopped";
  readonly proofs: number;
  readonly ms: number;
  readonly threads: number;
  /** The prover's shared memory after it, in bytes. */
  readonly memoryBytes: number;
  readonly hash: string | null;
  readonly bytes: number | null;
  readonly error: string;
}

/** A prover inside the page (`Platform.prover`). */
export interface PageProver {
  readonly material: MaterialStore;
  /** Why this page cannot prove; undefined when it can. */
  readonly unavailable: string | undefined;
  /** The pool's size for the next worker, from 1 to `maxThreads`. */
  threads: number;
  readonly maxThreads: number;
  /** The prover's shared memory after its last proof, in bytes; 0 before one. */
  readonly memoryBytes: number;
  /**
   * A provider that proves here; each proof's cost is added to `calls`, and `onProof` is told after each how many
   * are made of those asked for so far.
   */
  provider(calls: ProofCall[], onProof?: (made: number, asked: number) => void): ProvingProvider;
  /** Ends the proof under way, if any, with the worker that makes it. */
  stop(reason?: string): void;
  /** The two synthetic transactions of made-up keys the Prover section proves. */
  testTransactions(): Promise<readonly TestTransaction[]>;
  /** A circuit's rows as a power of two, read from its ZKIR. */
  rows(ir: Uint8Array): Promise<number>;
  /**
   * One check or one proof of any key location: the wallet's own from its material, any other from the dApp's
   * `circuit`. A proof's answer carries the prover's memory after it.
   */
  checkCircuit(preimage: Uint8Array, keyLocation: string, circuit?: CircuitMaterial): Promise<(bigint | undefined)[]>;
  proveCircuit(preimage: Uint8Array, keyLocation: string, overwriteBindingInput: bigint | undefined, circuit?: CircuitMaterial): Promise<{ readonly proof: Uint8Array; readonly memoryBytes: number }>;
  /**
   * The test transactions' last run, kept here so it outlives the wallet that asked for it: each one's result, whether
   * a run is under way, and the transactions as proved and bound, by name, for a verifier outside the page.
   */
  tests: readonly TestProof[];
  testing: boolean;
  readonly testProved: Map<string, Uint8Array>;
}

export interface TestTransaction {
  readonly name: string;
  readonly label: string;
  readonly bytes: Uint8Array;
}

interface Waiting {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface ThreadedProverOptions {
  readonly material: MaterialStore;
  readonly makeWorker: () => ProverWorker;
  readonly now: () => number;
  readonly maxThreads: number;
  readonly unavailable?: string | undefined;
  readonly testTransactions: () => Promise<readonly TestTransaction[]>;
  /** The memory above which the worker is ended after a proof (`RELEASE_BYTES` by default). */
  readonly releaseBytes?: number;
}

export class ThreadedProver implements PageProver {
  readonly material: MaterialStore;
  readonly unavailable: string | undefined;
  readonly maxThreads: number;
  threads: number;
  memoryBytes = 0;
  tests: readonly TestProof[] = [];
  testing = false;
  readonly testProved = new Map<string, Uint8Array>();
  readonly testTransactions: () => Promise<readonly TestTransaction[]>;
  readonly #make: () => ProverWorker;
  readonly #now: () => number;
  readonly #releaseBytes: number;
  #worker: ProverWorker | undefined;
  #started: Promise<void> | undefined;
  #startedThreads = 0;
  #failStart: ((error: Error) => void) | undefined;
  readonly #waiting = new Map<number, Waiting>();
  #queue: Promise<unknown> = Promise.resolve();
  #next = 1;

  constructor(options: ThreadedProverOptions) {
    this.material = options.material;
    this.unavailable = options.unavailable;
    this.maxThreads = Math.max(1, options.maxThreads);
    this.threads = this.maxThreads;
    this.testTransactions = options.testTransactions;
    this.#make = options.makeWorker;
    this.#now = options.now;
    this.#releaseBytes = options.releaseBytes ?? RELEASE_BYTES;
  }

  /** Ends the worker: every proof that waited fails with `error`. */
  #end(error: Error): void {
    const worker = this.#worker;
    this.#worker = undefined;
    this.#started = undefined;
    worker?.terminate();
    this.#failStart?.(error);
    this.#failStart = undefined;
    for (const waiting of this.#waiting.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }
    this.#waiting.clear();
  }

  stop(reason = "the proof was stopped"): void {
    if (this.#worker !== undefined) this.#end(new ProofStopped(reason));
  }

  /** The worker, started with the pool's size asked for now; a worker of another size is ended first. */
  #start(): Promise<void> {
    if (this.unavailable !== undefined) return Promise.reject(new Error(this.unavailable));
    const threads = Math.max(1, Math.min(this.maxThreads, Math.round(this.threads)));
    if (this.#worker !== undefined && this.#startedThreads !== threads && this.#waiting.size === 0) this.#end(new Error("the prover's pool changed size"));
    if (this.#started !== undefined) return this.#started;
    const worker = this.#make();
    this.#worker = worker;
    this.#startedThreads = threads;
    this.#started = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.#end(new Error(`the prover did not start within ${START_MS / 1000} s`)), START_MS);
      this.#failStart = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      worker.onerror = (event) => {
        if (worker === this.#worker) this.#end(new Error(`the prover failed: ${event.message}`));
      };
      worker.onmessage = ({ data }) => {
        if (worker !== this.#worker) return;
        switch (data.type) {
          case "loaded":
            worker.postMessage({ type: "init", threads });
            return;
          case "ready":
            clearTimeout(timer);
            this.#failStart = undefined;
            resolve();
            return;
          case "need":
            this.material.read(data.path).then(
              (bytes) => worker.postMessage({ type: "file", path: data.path, bytes }, [bytes.buffer]),
              (error: unknown) => worker.postMessage({ type: "file", path: data.path, error: error instanceof Error ? error.message : String(error) }),
            );
            return;
          case "done": {
            const waiting = this.#waiting.get(data.id);
            this.#waiting.delete(data.id);
            if (data.memoryBytes > 0) this.memoryBytes = data.memoryBytes;
            if (waiting !== undefined) {
              clearTimeout(waiting.timer);
              waiting.resolve(data.result);
            }
            // Ended once idle: the next request starts a worker whose memory begins small again.
            if (data.memoryBytes > this.#releaseBytes && this.#waiting.size === 0) this.#end(new ProofStopped("the prover's memory was released"));
            return;
          }
          case "failed": {
            const waiting = this.#waiting.get(data.id);
            this.#waiting.delete(data.id);
            if (waiting !== undefined) {
              clearTimeout(waiting.timer);
              waiting.reject(new Error(data.error));
            }
            return;
          }
          case "error":
            // A trap in the prover or its pool: this worker is not used again.
            this.#end(new Error(data.error));
            return;
        }
      };
    });
    // The one who waits for the start handles its failure; a later caller starts another worker.
    this.#started.catch(() => undefined);
    return this.#started;
  }

  rows(ir: Uint8Array): Promise<number> {
    return this.#ask<number>((id) => ({ type: "rows", id, ir }), false);
  }

  checkCircuit(preimage: Uint8Array, keyLocation: string, circuit?: CircuitMaterial): Promise<(bigint | undefined)[]> {
    return this.#ask<(bigint | undefined)[]>((id) => ({ type: "check", id, preimage, keyLocation, ...(circuit === undefined ? {} : { circuit }) }), false);
  }

  async proveCircuit(preimage: Uint8Array, keyLocation: string, overwriteBindingInput: bigint | undefined, circuit?: CircuitMaterial): Promise<{ readonly proof: Uint8Array; readonly memoryBytes: number }> {
    let memoryBytes = 0;
    const proof = await this.#ask<Uint8Array>(
      (id) => ({ type: "prove", id, preimage, keyLocation, overwriteBindingInput, ...(circuit === undefined ? {} : { circuit }) }),
      false,
      (bytes) => (memoryBytes = bytes),
      circuit === undefined ? PROOF_MS : CIRCUIT_PROOF_MS,
    );
    return { proof, memoryBytes };
  }

  /** One request to the worker, after those before it have ended; `onMemory` is told the prover's memory after it. */
  #ask<T>(message: (id: number) => ToProver, forget: boolean, onMemory?: (bytes: number) => void, limitMs = PROOF_MS): Promise<T> {
    const turn = this.#queue.then(async () => {
      await this.#start();
      const worker = this.#worker;
      if (worker === undefined) throw new ProofStopped("the proof was stopped");
      if (forget) worker.postMessage({ type: "forget" });
      const id = this.#next++;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => this.#end(new Error(`a proof did not end within ${limitMs / 60_000} minutes: the prover was ended`)), limitMs);
        this.#waiting.set(id, {
          resolve: (value) => {
            onMemory?.(this.memoryBytes);
            resolve(value as T);
          },
          reject,
          timer,
        });
        worker.postMessage(message(id));
      });
    });
    this.#queue = turn.catch(() => undefined);
    return turn;
  }

  provider(calls: ProofCall[], onProof?: (made: number, asked: number) => void): ProvingProvider {
    // The material is read and checked again for each transaction: the worker drops what it held at its first request.
    let first = true;
    let asked = 0;
    let made = 0;
    const forget = (): boolean => {
      const was = first;
      first = false;
      return was;
    };
    return {
      check: (preimage, keyLocation) => this.#ask<(bigint | undefined)[]>((id) => ({ type: "check", id, preimage, keyLocation }), forget()),
      prove: async (preimage, keyLocation, overwriteBindingInput) => {
        asked += 1;
        let started = 0;
        const proof = await this.#ask<Uint8Array>((id) => {
          started = this.#now();
          return { type: "prove", id, preimage, keyLocation, overwriteBindingInput };
        }, forget());
        calls.push({ circuit: keyLocation, up: preimage.length, down: proof.length, ms: this.#now() - started });
        made += 1;
        onProof?.(made, asked);
        return proof;
      },
      // The prover's worker finds a circuit's keys itself, by the input's key location.
      lookupKey: () => Promise.resolve(undefined),
    };
  }
}
