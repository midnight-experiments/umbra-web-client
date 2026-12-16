/**
 * Checks and proofs a dApp asks of the wallet through the DApp Connector's proving provider: any key location, made
 * where the wallet chooses, unseen by the dApp.
 *
 * - **Key material**: the wallet's own key locations (`CIRCUITS`) are proved from its own material, and nothing a dApp
 *   gave is ever used for them. Any other location is proved from the dApp's ZKIR, prover key and verifier key, given
 *   once per proving provider (`key`) and location and kept until `forget` (the connection's end).
 * - **Where**: with Config's proof server chosen, there. Otherwise in the page, when its prover can run here (the
 *   page is cross-origin isolated) and the circuit's rows are within Config's limit; when it cannot, or fails, the
 *   proof server set in Config takes it instead, and the record says so. With no proof server set, such a call fails
 *   naming what the page lacked.
 * - **Records**: each proof is logged (`log`) with its location, its rows when known, where it was made, whether that
 *   was a fallback, its time, and the page prover's memory after it.
 */

import type { ProvingKeyMaterial } from "@midnightntwrk/ledger-v9";

import type { CircuitMaterial } from "./circuit-runtime.js";
import { CIRCUITS } from "./material.js";
import { type PageProver, ProofStopped } from "./page-prover.js";

/** What a dApp's key material provider answers. */
export type MaterialCall = "getZKIR" | "getProverKey" | "getVerifierKey";

/** Config's proving settings, read at each call. */
export interface CircuitSettings {
  /** `page`: the page's prover, the proof server as its fallback; `server`: the proof server. */
  readonly choice: "page" | "server";
  /** The proof server's base URL; empty for none. */
  readonly server: string;
  /** The largest circuit the page proves, as a power of two of rows. */
  readonly pageRows: number;
}

export interface CircuitRequest {
  /** The proving provider the dApp got: its material is kept under this key. */
  readonly key: string;
  readonly location: string;
  readonly preimage: Uint8Array;
}

/** One proof as the wallet made it. */
export interface ProofRecord {
  readonly location: string;
  /** The circuit's rows as a power of two; null when not read. */
  readonly rows: number | null;
  readonly path: "page" | "server";
  /** Why the page's prover did not make it, when the proof server did instead; null for none. */
  readonly fallback: string | null;
  readonly ms: number;
  /** The page prover's WebAssembly memory after the proof, in bytes; null for a proof server's. */
  readonly heapBytes: number | null;
}

/** The proof server's side of a check or a proof, given what is sent of the key location. */
export interface ServerProver {
  check(base: string, preimage: Uint8Array, location: string, ir: Uint8Array | undefined): Promise<(bigint | undefined)[]>;
  prove(base: string, preimage: Uint8Array, location: string, overwriteBindingInput: bigint | undefined, keys: ProvingKeyMaterial | undefined): Promise<Uint8Array>;
}

/** A refusal with the DApp Connector error code the connector gives the dApp. */
export class CircuitRefusal extends Error {
  constructor(
    readonly code: "InvalidRequest" | "InternalError",
    message: string,
  ) {
    super(message);
    this.name = "CircuitRefusal";
  }
}

export interface CircuitProverOptions {
  /** The page's prover; undefined on a platform without one. */
  readonly page: () => PageProver | undefined;
  readonly server: ServerProver;
  readonly now: () => number;
  readonly log?: (record: ProofRecord) => void;
}

const NAMES: Readonly<Record<MaterialCall, string>> = { getZKIR: "ZKIR", getProverKey: "prover key", getVerifierKey: "verifier key" };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Why the page's prover did not make a proof: it could not run, or it failed. */
class PageUnable extends Error {}

export class CircuitProver {
  readonly #options: CircuitProverOptions;
  /** The dApps' key material, by proving provider and key location. */
  readonly #material = new Map<string, Map<string, { -readonly [K in keyof CircuitMaterial]?: CircuitMaterial[K] }>>();
  /** Each circuit's rows once read, by its ZKIR's key location and proving provider. */
  readonly #rows = new Map<string, number>();
  readonly records: ProofRecord[] = [];

  constructor(options: CircuitProverOptions) {
    this.#options = options;
  }

  /** Whether a key location is one of the wallet's own, proved from its own material. */
  static own(location: string): boolean {
    return CIRCUITS[location] !== undefined;
  }

  /** Keeps a piece of a dApp's key material; refused for the wallet's own key locations. */
  give(key: string, location: string, call: MaterialCall, bytes: Uint8Array): void {
    if (CircuitProver.own(location)) throw new CircuitRefusal("InvalidRequest", `${location} is one of the wallet's own circuits: its key material is the wallet's`);
    let held = this.#material.get(key);
    if (held === undefined) this.#material.set(key, (held = new Map()));
    const entry = held.get(location) ?? {};
    if (call === "getZKIR") entry.ir = bytes;
    else if (call === "getProverKey") entry.proverKey = bytes;
    else entry.verifierKey = bytes;
    held.set(location, entry);
  }

  /** Drops every dApp's key material. */
  forget(): void {
    this.#material.clear();
    this.#rows.clear();
  }

  /** What is held for a dApp's key location, checked complete for the use; undefined for the wallet's own. */
  #circuit(request: CircuitRequest, use: "check" | "prove"): CircuitMaterial | undefined {
    if (CircuitProver.own(request.location)) return undefined;
    const held = this.#material.get(request.key)?.get(request.location);
    const needed: MaterialCall[] = use === "check" ? ["getZKIR"] : ["getZKIR", "getProverKey", "getVerifierKey"];
    const field = { getZKIR: "ir", getProverKey: "proverKey", getVerifierKey: "verifierKey" } as const;
    const missing = needed.filter((call) => held?.[field[call]] === undefined);
    if (missing.length > 0) throw new CircuitRefusal("InternalError", `the wallet holds no ${missing.map((c) => NAMES[c]).join(", ")} of ${request.location}`);
    return { ir: held!.ir!, proverKey: held!.proverKey, verifierKey: held!.verifierKey };
  }

  /** The page's prover if it can take this circuit, or why not. */
  async #page(request: CircuitRequest, circuit: CircuitMaterial | undefined, settings: CircuitSettings): Promise<{ page: PageProver; rows: number | null }> {
    const page = this.#options.page();
    if (page === undefined) throw new PageUnable("this platform has no prover of its own");
    if (page.unavailable !== undefined) throw new PageUnable(page.unavailable);
    if (circuit === undefined) return { page, rows: null };
    const known = `${request.key}\n${request.location}`;
    let rows = this.#rows.get(known);
    if (rows === undefined) {
      try {
        rows = await page.rows(circuit.ir);
      } catch (error) {
        throw new PageUnable(`the page's prover could not read the circuit: ${message(error)}`);
      }
      this.#rows.set(known, rows);
    }
    if (rows > settings.pageRows) throw new PageUnable(`the circuit has 2^${rows} rows, above the page prover's limit of 2^${settings.pageRows}`);
    return { page, rows };
  }

  /**
   * Runs `inPage` or `atServer` as the settings and the page allow. Answers with the result, where it was made, why
   * the page did not make it, and the circuit's rows when read.
   */
  async #route<T>(
    request: CircuitRequest,
    circuit: CircuitMaterial | undefined,
    settings: CircuitSettings,
    inPage: (page: PageProver) => Promise<T>,
    atServer: (base: string) => Promise<T>,
  ): Promise<{ result: T; path: "page" | "server"; fallback: string | null; rows: number | null }> {
    const server = settings.server.trim();
    const viaServer = async (fallback: string | null, rows: number | null) => {
      try {
        return { result: await atServer(server), path: "server" as const, fallback, rows };
      } catch (error) {
        const why = `the proof server at ${server} failed for ${request.location}: ${message(error)}`;
        throw new CircuitRefusal("InternalError", fallback === null ? why : `the page's prover could not prove ${request.location} (${fallback}), and ${why}`);
      }
    };
    if (settings.choice === "server") {
      if (server === "") throw new CircuitRefusal("InternalError", "Config chooses a proof server, and none is set");
      return viaServer(null, null);
    }
    let rows: number | null = null;
    try {
      const chosen = await this.#page(request, circuit, settings);
      rows = chosen.rows;
      try {
        return { result: await inPage(chosen.page), path: "page", fallback: null, rows };
      } catch (error) {
        if (error instanceof ProofStopped) throw new CircuitRefusal("InternalError", `the proof of ${request.location} was stopped: ${error.message}`);
        throw new PageUnable(`the page's prover failed: ${message(error)}`);
      }
    } catch (error) {
      if (!(error instanceof PageUnable)) throw error;
      if (server === "") throw new CircuitRefusal("InternalError", `the page's prover cannot prove ${request.location}: ${error.message}; no proof server is set in Config to prove it instead`);
      return viaServer(error.message, rows);
    }
  }

  async check(request: CircuitRequest, settings: CircuitSettings): Promise<(bigint | undefined)[]> {
    const circuit = this.#circuit(request, "check");
    const { result } = await this.#route(
      request,
      circuit,
      settings,
      (page) => page.checkCircuit(request.preimage, request.location, circuit),
      (base) => this.#options.server.check(base, request.preimage, request.location, circuit?.ir),
    );
    return result;
  }

  async prove(request: CircuitRequest & { readonly overwriteBindingInput?: bigint | undefined }, settings: CircuitSettings): Promise<{ proof: Uint8Array; record: ProofRecord }> {
    const circuit = this.#circuit(request, "prove");
    const started = this.#options.now();
    let heapBytes: number | null = null;
    const { result, path, fallback, rows } = await this.#route(
      request,
      circuit,
      settings,
      async (page) => {
        const made = await page.proveCircuit(request.preimage, request.location, request.overwriteBindingInput, circuit);
        heapBytes = made.memoryBytes;
        return made.proof;
      },
      (base) =>
        this.#options.server.prove(
          base,
          request.preimage,
          request.location,
          request.overwriteBindingInput,
          circuit === undefined ? undefined : { ir: circuit.ir, proverKey: circuit.proverKey!, verifierKey: circuit.verifierKey! },
        ),
    );
    const record: ProofRecord = { location: request.location, rows, path, fallback, ms: Math.round(this.#options.now() - started), heapBytes: path === "page" ? heapBytes : null };
    this.records.push(record);
    if (this.records.length > 100) this.records.shift();
    this.#options.log?.(record);
    return { proof: result, record };
  }
}
