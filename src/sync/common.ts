/** What both modules' syncs share: the options, the context, the tree hash, and the loops around a moving server. */

import type { WalletKeys } from "../keys.js";
import type { Kernel } from "../../vendor/universal-client/scan/web/kernel.ts";
import { type DateMap, dateMapDay, degrade, type Manifest, type TreeHash } from "../lib/umbradb.js";
import { heightAheadWait, type ModuleClient, MovedOn, Refusal, TargetAhead } from "../net/http.js";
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
   * beyond the calls sent wait for the next sync (but Dust's in the sync a spend runs for its paths). The group tables
   * (`paths` of both modules, `generation-paths`) get one call a sync, whatever the wallet has to read, but in the sync a
   * spend runs for its paths (`UpdateHow.allPaths`).
   */
  readonly maxCalls: number;
  /**
   * Whether a sync reads the shielded `paths` table: on the wallet's schedule (every sync), or only in the sync a spend
   * runs for the paths of the shielded coins it uses (`UpdateHow.allPaths`).
   */
  readonly readShieldedPaths: boolean;
  /** The first wait before asking again for a manifest of a height the server has not reached (`409`), in ms. */
  readonly heightAheadMs?: number;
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
 * How a module runs its one path for an incremental update (specification FR-012, FR-013, FR-018, FR-020): every
 * file's missing bytes as of one target height T, the scan of them, then the manifest of T and the masks and calls at T
 * only when the scan left something to read privately (after the wallet's delay) or the wallet has no genesis yet (its
 * files' etags need the manifest's genesis and era). A sync is that path with its calls at once, whatever was found.
 */
export interface UpdateHow {
  /** A sync: the manifest, the masks and the calls at once, whatever the scan found and whatever the delay. */
  readonly sync: boolean;
  /**
   * Whether the update reads the files' missing bytes and scans them (steps 1 and 2). Not for a topic message in
   * step: its bytes were step 1, at its height T, and the wallet scanned them as they came.
   */
  readonly tails: boolean;
  /** The wallet's delay, in blocks: what the scan found is read once T is at least the height it was found at plus this. */
  readonly delay: number;
  /** The target height T: every file is read as of it, and the manifest and the calls are T's. */
  readonly target: number;
  /**
   * Whether the module may make its private read (the manifest, the masks, the calls). False for a module that made it
   * earlier in the same run, at a target height the other module's refusal then moved: its files move to T as in an
   * update that found nothing, so the server sees one set of calls a module a run, whatever it refused.
   */
  readonly privateRead: boolean;
  /**
   * The sync a spend runs before its draft, for the paths of the coins it uses (Decision 8 of spec 00105), set for each
   * module with something not synced: its group tables' calls (`paths`, and Dust's `generation-paths`) read every group
   * the wallet lacks, and Dust's `first-coins` call every candidate's record, in as many padded calls as they take, in
   * place of one call whose rows beyond it wait for the next sync.
   */
  readonly allPaths?: boolean;
}

/** The user's sync at T: the update with its calls forced at once. */
export const syncAt = (target: number): UpdateHow => ({ sync: true, tails: true, delay: 0, target, privateRead: true });

/** Whether what a module found at height `foundAt` is due at height `now` after `delay` blocks. */
export function due(foundAt: number | undefined, now: number | undefined, delay: number): boolean {
  if (foundAt === undefined) return false;
  return now === undefined ? delay <= 0 : now >= foundAt + delay;
}

/**
 * The target height T is no longer served as the update needs it: it left the server's window (`410 height-gone`), a
 * file's bytes of T are gone (`spends`, `generation-paths` changed since), or the server has no room to prepare T's
 * tables again (`503 height-busy`). The whole update, both modules, starts again at a newer T, every file read as of it.
 */
export class TargetGone extends Error {
  override readonly name = "TargetGone";
  constructor(
    readonly target: number,
    /** The latest height the refusal named, when it named one: for `ahead`, the server's committed height. */
    readonly latest: number | undefined,
    message: string,
    /** T was above the server's committed height ({@link TargetAhead}): the update takes the server's height instead. */
    readonly ahead = false,
  ) {
    super(message);
  }
}

/** Whether a refusal of a read as of T means T is no longer served (see {@link TargetGone}). */
export function targetGone(error: unknown, target: number): TargetGone | undefined {
  if (error instanceof TargetGone) return error;
  if (error instanceof TargetAhead) return new TargetGone(target, error.served, error.message, true);
  if (error instanceof MovedOn) return new TargetGone(target, undefined, `${error.message}: its bytes of height ${target} changed between two answers`);
  if (!(error instanceof Refusal)) return undefined;
  // `503 server-busy` holds at every height: a newer one is refused as this one is.
  if (error.code === "height-ahead" || error.code === "not-ready" || error.code === "chain-changed" || error.code === "era-changed" || error.code === "server-busy") return undefined;
  // `410 height-gone`, and `410 file-changed`: a file rewritten since T (`spends`, `generation-paths`), whose bytes of T
  // are not kept, refused naming the latest height. `503 height-busy`: the server would have to prepare the tables of an
  // older height again and has no room to, which the latest never needs. Any other refusal naming a latest height is
  // taken the same way.
  if (error.status === 410 || error.code === "height-gone" || error.latest !== null) return new TargetGone(target, error.latest ?? undefined, `height ${target}: ${error.message}`);
  return undefined;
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The manifest of the height an update's files were read at (`GET /<area>/<height>/manifest`, specification FR-018).
 * A height the server has not reached yet (`409 height-ahead`: a server behind the one that answered the files) is
 * asked again until it is served, after 1, 2, 4 and 8 times the first wait, then every 10; `note` says what it waits
 * for. A client that does not wait beyond the server's committed height (a missed topic message's height) throws
 * {@link TargetAhead} for a refusal whose `X-Umbra-Height` is below the height asked. A height gone from the window
 * (`410 height-gone`) is thrown, as a `Refusal`, for the update to read its tails again.
 */
export async function manifestOfHeight(ctx: SyncContext, height: number, note: (text: string) => void, genesis?: string): Promise<Manifest> {
  const first = ctx.options.heightAheadMs ?? 1000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await ctx.client.manifestAt(height, genesis);
    } catch (error) {
      if (!(error instanceof Refusal) || error.status !== 409 || error.code !== "height-ahead") throw error;
      if (!ctx.client.waitsBeyondCommitted && error.served !== undefined && error.served < height) throw new TargetAhead(height, error.served);
      const wait = heightAheadWait(first, attempt);
      note(`waiting for the server to reach height ${height}${error.latest === null ? "" : ` (it serves ${error.latest})`}: asking again in ${(wait / 1000).toFixed(wait < 1000 ? 2 : 0)} s`);
      ctx.log(`the manifest of height ${height}: 409 height-ahead${error.latest === null ? "" : `, the server at ${error.latest}`}; asking again`);
      await sleep(wait);
    }
  }
}

/**
 * Runs one update of a module, again when the server is not ready yet or refuses a height ahead, or the chain or era
 * changed (after `reset`). A target height no longer served is thrown as {@link TargetGone}: the wallet takes a newer
 * one for both modules. A refusal names nothing of the wallet: retrying shows the server only that a call was refused.
 */
export async function withRestarts<T>(reset: (why: "genesis" | "era") => Promise<void>, once: () => Promise<T>, log: (text: string) => void, target?: number): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await once();
    } catch (error) {
      const gone = target === undefined ? undefined : targetGone(error, target);
      if (gone !== undefined) throw gone;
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
      log(`the server answered ${error.code}: reading the files' tails again`);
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
