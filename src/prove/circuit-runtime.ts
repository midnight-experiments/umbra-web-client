/**
 * What the prover's worker does with one request, apart from the worker itself, so that it runs outside a browser too:
 * which prover takes a circuit, and the key material that prover is given.
 *
 * - **The wallet's own circuits** (`CIRCUITS`) take their keys from the proving material, asked file by file, and are
 *   proved by the threaded prover: they are ZKIR v2.
 * - **A dApp's circuit** comes with its ZKIR, and for a proof its prover and verifier keys; nothing of it is kept here
 *   after the request. Its ZKIR's header chooses the prover: ZKIR v3 (Compact 0.36 and later) goes to the v3 prover,
 *   anything else to the threaded one, whose refusal names what it was given.
 * - **Parameters** of any size are asked for by name (`bls_midnight_2p<k>`), as the circuit's rows need them.
 * - **A check** needs the ZKIR only: the provers read the three keys of a location but use only its ZKIR for a check, so
 *   the two keys are given empty and a large prover key is not copied into the prover's memory for it.
 */

import { CIRCUITS } from "./material.js";

/** A dApp's key material for one key location: the ZKIR always, the two keys for a proof. */
export interface CircuitMaterial {
  readonly ir: Uint8Array;
  readonly proverKey?: Uint8Array | undefined;
  readonly verifierKey?: Uint8Array | undefined;
}

/** What a prover reads key material from: the ledger's `KeyMaterialProvider` of its WebAssembly provers. */
export interface KeyMaterialSource {
  lookupKey(keyLocation: string): Promise<{ proverKey: Uint8Array; verifierKey: Uint8Array; ir: Uint8Array } | undefined>;
  getParams(k: number): Promise<Uint8Array>;
}

/** One of the ledger's WebAssembly provers. */
export interface CircuitRuntime {
  check(preimage: Uint8Array, source: KeyMaterialSource): Promise<unknown[]>;
  prove(preimage: Uint8Array, source: KeyMaterialSource, overwriteBindingInput?: bigint | null): Promise<Uint8Array>;
  /** The circuit's rows as a power of two (its `k`), read from its ZKIR. */
  rows(ir: Uint8Array): number;
  /** The size of the prover's WebAssembly memory now, in bytes. */
  memoryBytes(): number;
}

const V3_HEADER = new TextEncoder().encode("midnight:ir-source[v3-generic]:");

/** Whether a serialized ZKIR is ZKIR v3. */
export const isZkirV3 = (ir: Uint8Array): boolean => ir.length >= V3_HEADER.length && V3_HEADER.every((byte, i) => ir[i] === byte);

export const paramsPath = (k: number): string => `bls_midnight_2p${k}`;

export interface CircuitRuntimes {
  /** The threaded prover of ZKIR v2: the wallet's own circuits. */
  readonly v2: () => Promise<CircuitRuntime>;
  /** The prover of ZKIR v3, loaded when a circuit first needs it. */
  readonly v3: () => Promise<CircuitRuntime>;
  /** A file of the proving material, by its path. */
  readonly file: (path: string) => Promise<Uint8Array>;
}

const EMPTY = new Uint8Array(0);

export class CircuitProvers {
  readonly #runtimes: CircuitRuntimes;
  #v3: CircuitRuntime | undefined;
  #v2: CircuitRuntime | undefined;

  constructor(runtimes: CircuitRuntimes) {
    this.#runtimes = runtimes;
  }

  /** Both provers' memory, those loaded, in bytes. */
  memoryBytes(): number {
    return (this.#v2?.memoryBytes() ?? 0) + (this.#v3?.memoryBytes() ?? 0);
  }

  async #runtime(ir: Uint8Array | undefined): Promise<CircuitRuntime> {
    if (ir !== undefined && isZkirV3(ir)) return (this.#v3 ??= await this.#runtimes.v3());
    return (this.#v2 ??= await this.#runtimes.v2());
  }

  /** The prover and its key material for a request: the wallet's own files, or the dApp's material given with it. */
  async #setup(keyLocation: string, circuit: CircuitMaterial | undefined, forCheck: boolean): Promise<{ runtime: CircuitRuntime; source: KeyMaterialSource }> {
    const own = CIRCUITS[keyLocation];
    const getParams = (k: number): Promise<Uint8Array> => this.#runtimes.file(paramsPath(k));
    if (own !== undefined) {
      const file = this.#runtimes.file;
      const source: KeyMaterialSource = {
        async lookupKey(location) {
          const files = CIRCUITS[location];
          if (files === undefined) return undefined;
          const [proverKey, verifierKey, ir] = await Promise.all([file(`${files}.prover`), file(`${files}.verifier`), file(`${files}.bzkir`)]);
          return { proverKey, verifierKey, ir };
        },
        getParams,
      };
      return { runtime: await this.#runtime(undefined), source };
    }
    if (circuit === undefined) throw new Error(`no key material was given for ${keyLocation}`);
    const material = { ir: circuit.ir, proverKey: forCheck ? EMPTY : (circuit.proverKey ?? EMPTY), verifierKey: forCheck ? EMPTY : (circuit.verifierKey ?? EMPTY) };
    if (!forCheck && (circuit.proverKey === undefined || circuit.verifierKey === undefined)) throw new Error(`the prover and verifier keys of ${keyLocation} were not given`);
    return {
      runtime: await this.#runtime(circuit.ir),
      source: { lookupKey: async (location) => (location === keyLocation ? material : undefined), getParams },
    };
  }

  /** The circuit's rows as a power of two, read from its ZKIR. */
  async rows(ir: Uint8Array): Promise<number> {
    return (await this.#runtime(ir)).rows(ir);
  }

  async check(preimage: Uint8Array, keyLocation: string, circuit?: CircuitMaterial): Promise<(bigint | undefined)[]> {
    const { runtime, source } = await this.#setup(keyLocation, circuit, true);
    return (await runtime.check(preimage, source)) as (bigint | undefined)[];
  }

  async prove(preimage: Uint8Array, keyLocation: string, overwriteBindingInput: bigint | undefined, circuit?: CircuitMaterial): Promise<Uint8Array> {
    const { runtime, source } = await this.#setup(keyLocation, circuit, false);
    return runtime.prove(preimage, source, overwriteBindingInput);
  }
}
