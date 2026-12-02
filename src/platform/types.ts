import type * as LedgerV9 from "@midnightntwrk/ledger-v9";

import type { Kernel } from "../../vendor/universal-client/scan/web/kernel.ts";
import type { IpirClient } from "../lib/umbradb.js";
import type { PageProver } from "../prove/page-prover.js";
import type { Storage } from "../storage/storage.js";

/** The ledger package of the chain's ledger (ledger 9), as the wallet uses it. */
export type Ledger = typeof LedgerV9;

/** A WebSocket as the wallet uses one (the browser's, and Node's global one). */
export interface SocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

/** A pass over entries of `file/commitments`: the indexes, relative to `entries`, that match the secret's pad 0. */
export type Scanner = (entries: Uint8Array, secret: Uint8Array, progress?: (done: number, total: number) => void) => Promise<number[]>;

/** What the wallet's code is given by the place it runs in: Node (tests, headless runs) or a browser's Web Worker. */
export interface Platform {
  readonly ledger: Ledger;
  readonly kernel: Kernel;
  readonly ipir: IpirClient;
  readonly storage: Storage;
  readonly fetch: typeof fetch;
  /** The scan of the commitments file; how the last one ran (the CPU's threads, or WebGPU) is `scannerName`. */
  readonly scan: Scanner;
  readonly scannerName: string;
  /** Every way this platform can scan, for measurements: the GPU where there is one, and the CPU's threads. */
  readonly scanners?: readonly { readonly name: string; readonly scan: Scanner }[];
  readonly openSocket: (url: string) => SocketLike;
  /** The prover inside the page, where there is one (a browser): a transfer is proved here unless a proof server is set. */
  readonly prover?: PageProver;
  /** Milliseconds, monotonic. */
  readonly now: () => number;
}
