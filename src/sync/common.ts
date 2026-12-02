/** What both modules' syncs share: the options, the context, the tree hash, and the loops around a moving server. */

import type { WalletKeys } from "../keys.js";
import type { Kernel } from "../../vendor/universal-client/scan/web/kernel.ts";
import { type DateMap, dateMapDay, degrade, type Manifest, type TreeHash } from "../lib/umbradb.js";
import { type ModuleClient, MovedOn, Refusal } from "../net/http.js";
import type { Meter } from "../net/meter.js";
import type { Padding } from "../pir/reader.js";
import type { Platform } from "../platform/types.js";

export interface SyncOptions {
  /** The genesis the wallet expects; a manifest of another chain is refused. Absent: the server's is taken. */
  readonly expectedGenesis?: string;
  /** The wallet's start date, seconds since 1970-01-01 UTC; absent for a wallet with no date, read from entry 0. */
  readonly startDate?: number;
  /** The step back in days drawn for this first sync, one for every file of both modules. */
  readonly stepBackDays: number;
  /**
   * How the wallet pads each call of a sync (`Padding` in `../pir/reader.ts`). The documents recommend `full` at a
   * sync; the others send fewer dummies and show the server more of how many rows the wallet reads.
   */
  readonly padding: Padding;
  /**
   * The most calls a sync sends to `commitments` and to `first-coins` for its candidates' records. A second call to a
   * name at one height shows the server that the wallet reads more rows of one table than a call holds; candidates
   * beyond the calls sent wait for the next sync. The group tables (`paths` of both modules, `generation-paths`) get
   * one call a sync, whatever the wallet has to read.
   */
  readonly maxCalls: number;
  /** Whether a sync reads the shielded `paths` table: on the wallet's schedule (every sync), or never. */
  readonly readShieldedPaths: boolean;
}

export const DEFAULT_OPTIONS: SyncOptions = { stepBackDays: 0, padding: "pow2", maxCalls: 1, readShieldedPaths: true };

export interface SyncContext {
  readonly platform: Platform;
  readonly client: ModuleClient;
  readonly meter: Meter;
  readonly keys: WalletKeys;
  readonly options: SyncOptions;
  /** A line for the sync's log: never a key, a position's secret or anything a server could not see. */
  readonly log: (text: string) => void;
}

/** The ledger's tree hash from the scan kernel: Poseidon of two elements, and a leaf as its value's bytes 0 to 30. */
export function kernelTreeHash(kernel: Kernel): TreeHash {
  return { leaf: degrade, node: (left, right) => kernel.hash2(left, right) };
}

/**
 * How a module runs its one path for an incremental update (`docs`: specification FR-012, FR-013): the files' missing
 * bytes by their tails, the scan of them, then the manifest and the files brought to its counts only when the scan left
 * something to read privately or the files must get in step with the topic, then the masks that changed and the calls
 * only when something is to be read privately. A sync is that path with the calls always (the user's request).
 */
export interface UpdateHow {
  /** A sync: the manifest, the masks and the calls at once, whatever the scan found and whatever the delay. */
  readonly sync: boolean;
  /** The files must end at a manifest's counts: the socket is up and they are out of step with the topic. */
  readonly inStep: boolean;
  /**
   * Whether the update reads the files' tails and scans them (steps 1 and 2). Not for a topic message in step: its
   * bytes were step 1, and the wallet scanned them as they came.
   */
  readonly tails: boolean;
  /**
   * The wallet's delay, in blocks: what the scan found is read (steps 3 and 4) once the height the wallet sees is at
   * least the height it was found at plus this. 0 (the default): at once.
   */
  readonly delay: number;
  /** The height the wallet sees, when the topic gave it; else the tails' `X-Umbra-Height` is the clock. */
  readonly height?: number;
}

/** The user's sync: the update with its calls forced at once. */
export const SYNC: UpdateHow = { sync: true, inStep: true, tails: true, delay: 0 };

/** Whether what a module found at height `foundAt` is due at height `now` after `delay` blocks. */
export function due(foundAt: number | undefined, now: number | undefined, delay: number): boolean {
  if (foundAt === undefined) return false;
  return now === undefined ? delay <= 0 : now >= foundAt + delay;
}

/** What a module's update did. */
export interface ModuleUpdate<Summary> {
  /** What it did at a manifest's height; undefined when it read no manifest (nothing to read privately, no step). */
  readonly summary: Summary | undefined;
  /**
   * The height the topic's files are at after it: the manifest's when they hold exactly its counts, null when they are
   * at no known height (they gained entries with no manifest, or are past a manifest behind them), undefined when it
   * changed nothing the topic's files hold.
   */
  readonly filesAt: number | null | undefined;
  /** What it found to read privately, which sent its masks and calls (empty for none, as for a sync that found none). */
  readonly reasons: readonly string[];
  /** The highest height it saw: the manifest's, or the tails' `X-Umbra-Height`. */
  readonly height: number | undefined;
}

/** How long after a manifest was read the wallet still starts its calls at that manifest's height. */
export const MANIFEST_FRESH_MS = 45_000;

/** A sync that must start again from the manifest: the chain or the era changed, or the server moved past the height. */
export class Restart extends Error {
  override readonly name = "Restart";
  constructor(
    readonly why: "genesis" | "era" | "height",
    message: string,
  ) {
    super(message);
  }
}

/** Checks a manifest serves the chain the wallet expects. */
export function checkGenesis(manifest: Manifest, expected: string | undefined): void {
  if (expected !== undefined && manifest.genesis !== expected) {
    throw new Error(`the server serves the chain of genesis ${manifest.genesis}, not ${expected}: nothing of it is used`);
  }
}

/**
 * Runs `body` with the latest manifest until it completes without a file having moved on: a `412` reads the manifest
 * again and runs `body` again, which goes on from what the wallet holds. Returns the manifest `body` completed with.
 */
export async function withCurrentManifest(client: ModuleClient, manifest: Manifest, body: (manifest: Manifest) => Promise<void>): Promise<Manifest> {
  let m = manifest;
  for (let attempt = 0; ; attempt++) {
    try {
      await body(m);
      return m;
    } catch (error) {
      if (!(error instanceof MovedOn) || attempt >= 8) throw error;
      m = await client.latestManifest();
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs one sync of a module, again when the server refuses its height (`height-gone`, `height-ahead`), is not ready
 * yet, or the chain or era changed (after `reset`). A refusal names nothing of the wallet: retrying shows the server
 * only that a call was refused.
 */
export async function withRestarts<T>(reset: (why: "genesis" | "era") => Promise<void>, once: () => Promise<T>, log: (text: string) => void): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await once();
    } catch (error) {
      if (attempt >= 5) throw error;
      if (error instanceof Restart) {
        log(`starting again: ${error.message}`);
        if (error.why !== "height") await reset(error.why);
        continue;
      }
      if (!(error instanceof Refusal)) throw error;
      if (error.code === "chain-changed") await reset("genesis");
      else if (error.code === "era-changed") await reset("era");
      else if (error.code === "not-ready" || error.code === "height-ahead") await sleep(Math.min(10, error.retryAfterSeconds ?? 2) * 1000);
      else if (error.code !== "height-gone") throw error;
      log(`the server answered ${error.code}: reading the manifest again`);
    }
  }
}

/** The day a wallet of `date` starts from in a date map, after the step back: never below day 0. */
export function startPointer(map: DateMap, date: number, stepBackDays: number): readonly [number, number] {
  const day = Math.max(0, dateMapDay(map, date) - stepBackDays);
  return map.pointers[day] ?? [0, 0];
}

/** A whole number of days from 0 to `most`, uniformly, from the platform's cryptographic source. */
export function drawStepBack(most = 30): number {
  const word = new Uint32Array(1);
  const bound = most + 1;
  const limit = 2 ** 32 - (2 ** 32 % bound);
  for (;;) {
    crypto.getRandomValues(word);
    if (word[0]! < limit) return word[0]! % bound;
  }
}

/** `bytes` grown by `more` at its end. */
export function appended(bytes: Uint8Array, more: Uint8Array): Uint8Array {
  if (more.length === 0) return bytes;
  const out = new Uint8Array(bytes.length + more.length);
  out.set(bytes);
  out.set(more, bytes.length);
  return out;
}
