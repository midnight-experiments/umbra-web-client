/**
 * The Dust half's one path for an incremental update against `mod-dust`, as the client documents give it; a sync is
 * the same path with its calls forced (the wallet user's request):
 *
 * 1. a wallet with no genesis yet (its first sync) reads the latest manifest first: its genesis and ledger era are part
 *    of each file's `etag`;
 * 2. the public files by their tails, at the same time, from the bytes held: the first-coins map, its change log (a
 *    returning wallet), the spend file from the start of the chunk holding its next entry (after that chunk's entry of
 *    `spends-chunks`), the group roots of the commitment tree; each copy held from byte 0 checked against the `ETag`
 *    of the answer that reached the file's end;
 * 3. the map scanned with the wallet's Dust public key (every match a candidate), the change log's entries of its own
 *    Night records applied, and each chain's last coin looked for in the spend entries: all on the device;
 * 4. only for a sync, something to read privately whose delay has passed (a candidate not read yet, a chain whose last
 *    coin a spend entry the last check did not see names, or whose next coins wait for a check, a change to its own
 *    Night records), or files to put in step with the topic: the latest manifest (genesis and ledger era checked: a new
 *    era drops everything held) and the files brought to its counts;
 * 5. only for a sync or something due to read privately, as a sync sends them: the generation tree's group roots read
 *    under the manifest's `etag`, the masks of every block served of `paths`, `first-coins` and `generation-paths` (a
 *    returning wallet: the blocks `changesSince` lists), one padded call to `first-coins` for the candidates' records,
 *    the walk (from each chain's coin through the spend file, every entry whose 4 bytes are the coin's nullifier's
 *    opening a branch), one padded call to `paths` for the groups of every coin the walk reached (each chain ends at the
 *    last coin whose slot holds the commitment the wallet computed, its path checked against the manifest's root), and
 *    one padded call to `generation-paths` for the groups of the chains' Night records.
 *
 * The three calls of step 5 go together, whatever the wallet found, so their number and time say nothing of which.
 *
 * The spend file is kept as its bytes, as read from the server, and decoded into memory at each start; the entries a
 * topic message brings are held in memory only, and the bytes kept change only by a read of the file.
 */

import type { DustGenerationInfo, DustParameters as LedgerDustParameters, QualifiedDustOutput } from "@midnightntwrk/ledger-v9";

import { bigIntToLe, equalBytes, fromHex, toHex } from "../lib/bytes.js";
import { etagOfBytes, type FileEtagContext } from "../lib/etag.js";
import {
  changesSince,
  decodeDateMap,
  decodeSpendChunks,
  FIRST_COIN_CHANGE_BYTES,
  FIRST_COIN_MAP_ENTRY_BYTES,
  FIRST_COIN_RECORD_BYTES,
  firstCoinChangesOf,
  firstCoinMatches,
  firstCoinRecordParts,
  generationValue,
  GROUP_SIZE,
  groupsOf,
  type LedgerHashFunctions,
  type Manifest,
  type MaskPart,
  masksToDownload,
  merklePath,
  NODE_BYTES,
  pathOf,
  requestsPerTable,
  servesTable,
  SPEND_CHUNK_ENTRIES,
  SPEND_INDEX_ENTRY_BYTES,
  type SpendChunk,
  spendChunkEnd,
  type TreeId,
  UpperMemo,
  withSpentTime,
} from "../lib/umbradb.js";
import { describeCalls, downloadMasks, type MaskStore, readRecords } from "../pir/reader.js";
import type { WalletKeys } from "../keys.js";
import type { Ledger } from "../platform/types.js";
import { FileShrank, MovedOn } from "../net/http.js";
import type { Storage } from "../storage/storage.js";
import { appended, checkGenesis, due, kernelTreeHash, MANIFEST_FRESH_MS, type ModuleUpdate, Restart, startPointer, type SyncContext, type UpdateHow, withCurrentManifest, withRestarts } from "./common.js";
import { EtagMismatch, type FileTask, type FilesRead, readFile, readFiles } from "./files.js";

/** A Dust coin of the wallet, as the ledger's `QualifiedDustOutput` without its owner (the wallet's key). */
export interface DustCoin {
  readonly initialValue: bigint;
  readonly nonce: bigint;
  readonly seq: number;
  /** Milliseconds since 1970. */
  readonly ctime: number;
  /** The Night output's initial nonce, hex. */
  readonly backingNight: string;
  /** Its position in the Dust commitment tree. */
  readonly mtIndex: number;
}

/** A chain of the wallet: a first coin and the coins its spends made. */
export interface DustChain {
  /** The first coin's map index, which is its generation index. */
  readonly index: number;
  /** The first-coin record, its spent time kept current from the change log. */
  record: Uint8Array;
  readonly first: DustCoin;
  /** The coin the chain ends at: the last one that passed the check. */
  last: DustCoin;
  /** Spends walked from the first coin to `last`. */
  steps: number;
  /**
   * `checked`: every coin after `last` was read and failed (or there was none); `waiting`: a coin after it did not fit
   * the sync's call; `not-checkable`: a coin after it lies past the tree's size at the height.
   */
  status: "checked" | "waiting" | "not-checkable";
  /** The height whose `paths` root the last coin's commitment path led to. */
  commitmentPathHeight?: number;
  /** The height whose `generation-paths` root the generation record's path led to. */
  generationPathHeight?: number;
  /** The last coin's 32 siblings at `commitmentPathHeight`: what a fee paid with it takes. */
  commitmentPath?: Uint8Array[];
  /** The Night record's 32 siblings at `generationPathHeight`. */
  generationPath?: Uint8Array[];
  /** The hash of a transaction this wallet sent whose fee `last` paid, until a sync walks past it. */
  sentIn?: string;
  /** The spend entries the last check of the chain saw: a spend entry of its last coin past them is new. */
  walkedTo?: number;
}

/** The layout of what a Dust wallet stores: a stored state of another is dropped, and the next sync starts from nothing. */
const DUST_STORE_VERSION = 2;

interface DustState {
  version: number;
  genesis: string;
  eraFirstHeight: number;
  manifest: Manifest | null;
  /** The first entry held of `spends` (a multiple of 4,096) and of `first-coins`. */
  start: [number, number];
  /** The byte of `file/spends` the bytes kept begin at: chunk `start[0] / 4,096`'s start (0 from the first entry). */
  spendsFrom: number;
  /** Entries of the map scanned, from the file's start. */
  scanned: number;
  /** Entries of the change log applied; undefined until the first read of the wallet's records. */
  changesHeld: number | undefined;
  /** Map indexes that matched the wallet's key and are not settled yet. */
  candidates: { index: number; tries: number }[];
  chains: DustChain[];
  /** The height at which the oldest thing still to read privately was found. */
  foundAt?: number | undefined;
  /** A change to one of the wallet's own Night records was applied since the last generation-paths call. */
  recordsChanged?: boolean;
}

const emptyState = (): DustState => ({
  version: DUST_STORE_VERSION,
  genesis: "",
  eraFirstHeight: -1,
  manifest: null,
  start: [0, 0],
  spendsFrom: 0,
  scanned: 0,
  changesHeld: undefined,
  candidates: [],
  chains: [],
});

/** The spend file's entries held, one column a value, from entry `first`. */
export interface SpendColumns {
  first: number;
  /** Each entry's 4-byte prefix as a little-endian word. */
  prefixes: Uint32Array;
  declaredTimes: Float64Array;
  positions: Float64Array;
  fees: bigint[];
}

const emptySpends = (first = 0): SpendColumns => ({ first, prefixes: new Uint32Array(0), declaredTimes: new Float64Array(0), positions: new Float64Array(0), fees: [] });

function grow<T extends Uint32Array | Float64Array>(held: T, count: number, more: ArrayLike<number>): T {
  const out = new (held.constructor as new (n: number) => T)(count + more.length);
  out.set(held.subarray(0, count));
  out.set(more, count);
  return out;
}

/**
 * `held`'s first `count` entries, then `chunks`' entries from entry `count` of the file on (entries already held
 * skipped). The columns are allocated once, at their length.
 */
export function withChunks(held: SpendColumns, count: number, chunks: readonly SpendChunk[]): SpendColumns {
  const kept = count - held.first;
  const parts: { chunk: SpendChunk; skip: number }[] = [];
  let next = count;
  for (const chunk of chunks) {
    const skip = Math.max(0, next - chunk.first);
    if (skip >= chunk.count) continue;
    if (chunk.first + skip !== next) throw new RangeError(`spend entries from ${chunk.first + skip} do not follow the ${next} held`);
    parts.push({ chunk, skip });
    next += chunk.count - skip;
  }
  const total = next - held.first;
  const out: SpendColumns = { first: held.first, prefixes: new Uint32Array(total), declaredTimes: new Float64Array(total), positions: new Float64Array(total), fees: held.fees.slice(0, kept) };
  out.prefixes.set(held.prefixes.subarray(0, kept));
  out.declaredTimes.set(held.declaredTimes.subarray(0, kept));
  out.positions.set(held.positions.subarray(0, kept));
  let at = kept;
  for (const { chunk, skip } of parts) {
    const p = chunk.prefixes;
    for (let i = skip; i < chunk.count; i++, at++) {
      out.prefixes[at] = (p[i * 4]! | (p[i * 4 + 1]! << 8) | (p[i * 4 + 2]! << 16) | (p[i * 4 + 3]! << 24)) >>> 0;
      out.declaredTimes[at] = chunk.declaredTimes[i]!;
      out.positions[at] = chunk.positions[i]!;
      out.fees.push(chunk.fees[i]!);
    }
  }
  return out;
}

/** The first `count` entries of the file in `spends` (a view: no copy of the typed columns). */
export function spendsUpTo(spends: SpendColumns, count: number): SpendColumns {
  const n = Math.max(0, Math.min(spends.prefixes.length, count - spends.first));
  if (n === spends.prefixes.length) return spends;
  return { first: spends.first, prefixes: spends.prefixes.subarray(0, n), declaredTimes: spends.declaredTimes.subarray(0, n), positions: spends.positions.subarray(0, n), fees: spends.fees.slice(0, n) };
}

/** The spend file's bytes kept, decoded: the entries, and where each chunk begins in the bytes. */
export interface DecodedSpends {
  readonly columns: SpendColumns;
  /** Byte offsets, in the bytes, of each chunk they hold. */
  readonly offsets: number[];
  /** The file's entries the bytes hold, counted from the file's first. */
  readonly entries: number;
}

/**
 * Decodes the spend file's bytes as kept, from chunk `firstChunk`'s start: what a wallet does at each start. Throws
 * for bytes that are not whole chunks of the file from that chunk on.
 */
export function decodeSpendBytes(bytes: Uint8Array, firstChunk: number): DecodedSpends {
  const first = firstChunk * SPEND_CHUNK_ENTRIES;
  // The same checks as a range read from chunk `firstChunk`: it begins there, each chunk follows the one before it,
  // and every chunk but the last is full.
  const chunks = bytes.length === 0 ? [] : decodeSpendChunks(bytes, firstChunk);
  const offsets: number[] = [];
  for (let at = 0; at < bytes.length; at = spendChunkEnd(bytes, at).end) offsets.push(at);
  const columns = withChunks(emptySpends(first), first, chunks);
  return { columns, offsets, entries: first + columns.prefixes.length };
}

export interface DustSummary {
  readonly height: number;
  readonly blockTime: string;
  readonly eraFirstHeight: number;
  readonly firstCoins: number;
  readonly spends: number;
  readonly leaves: number;
  readonly newCandidates: number;
  readonly newChains: number;
  readonly moved: number;
  readonly pending: number;
  readonly first: boolean;
  /** Whether it read the masks and sent its calls: always at a sync; at an update, when something was to read privately. */
  readonly calls: boolean;
}

export class DustWallet {
  state: DustState = emptyState();
  /** `file/first-coins` from entry `start[1]`. */
  map: Uint8Array = new Uint8Array(0);
  /** `file/spends` as read from the server, from byte `state.spendsFrom`: what is stored. */
  spendBytes: Uint8Array = new Uint8Array(0);
  /** Where each chunk the bytes hold begins in them. */
  spendOffsets: number[] = [];
  /** The file's entries the bytes hold (from the file's first). */
  spendsStored = 0;
  /** The spend entries in memory: the bytes decoded, and the entries the topic's messages brought after them. */
  spends: SpendColumns = emptySpends();
  /** How long the last decode of the stored bytes took, in milliseconds. */
  decodeMs = 0;
  /** `file/paths`: the Dust commitment tree's full groups' roots. */
  roots: Uint8Array = new Uint8Array(0);
  /** `file/generation-paths`: the generation tree's full groups' roots, as at the copy's height. */
  generationRoots: Uint8Array = new Uint8Array(0);
  masks: MaskStore = new Map();
  #memo: UpperMemo | undefined;

  constructor(
    readonly storage: Storage,
    readonly prefix: string,
  ) {}

  get mapHeld(): number {
    return this.state.start[1] + this.map.length / FIRST_COIN_MAP_ENTRY_BYTES;
  }

  get spendsHeld(): number {
    return this.spends.first + this.spends.prefixes.length;
  }

  get tree(): TreeId {
    return { name: `${this.state.genesis}/era-${this.state.eraFirstHeight}/dust-commitments` };
  }

  get generationTree(): TreeId {
    return { name: `${this.state.genesis}/era-${this.state.eraFirstHeight}/dust-generations`, inPlace: true };
  }

  get memo(): UpperMemo {
    this.#memo ??= new UpperMemo(this.tree);
    return this.#memo;
  }

  async load(): Promise<void> {
    const state = await this.storage.get<DustState>(`${this.prefix}/state`);
    if (state === undefined) return;
    if (state.version !== DUST_STORE_VERSION) {
      // Stored by an earlier layout (the spend entries decoded): dropped, and the next sync starts from nothing.
      await this.reset();
      return;
    }
    this.state = state;
    this.map = (await this.storage.get<Uint8Array>(`${this.prefix}/map`)) ?? new Uint8Array(0);
    this.setSpendBytes((await this.storage.get<Uint8Array>(`${this.prefix}/spend-bytes`)) ?? new Uint8Array(0));
    this.roots = (await this.storage.get<Uint8Array>(`${this.prefix}/roots`)) ?? new Uint8Array(0);
    this.generationRoots = (await this.storage.get<Uint8Array>(`${this.prefix}/generation-roots`)) ?? new Uint8Array(0);
    this.masks = (await this.storage.get<MaskStore>(`${this.prefix}/masks`)) ?? new Map();
  }

  /** Keeps `bytes` as the spend file from byte `state.spendsFrom`, and decodes them into memory. */
  setSpendBytes(bytes: Uint8Array): void {
    const started = performance.now();
    const decoded = decodeSpendBytes(bytes, this.state.start[0] / SPEND_CHUNK_ENTRIES);
    this.decodeMs = performance.now() - started;
    this.spendBytes = bytes;
    this.spendOffsets = decoded.offsets;
    this.spendsStored = decoded.entries;
    this.spends = decoded.columns;
  }

  async save(): Promise<void> {
    await this.storage.set(`${this.prefix}/map`, this.map);
    await this.storage.set(`${this.prefix}/spend-bytes`, this.spendBytes);
    await this.storage.set(`${this.prefix}/roots`, this.roots);
    await this.storage.set(`${this.prefix}/generation-roots`, this.generationRoots);
    await this.storage.set(`${this.prefix}/masks`, this.masks);
    await this.storage.set(`${this.prefix}/state`, this.state);
  }

  /** The files and the scan's findings, without the rest: what the topic's messages and tail reads change. */
  async saveFiles(): Promise<void> {
    await this.storage.set(`${this.prefix}/map`, this.map);
    await this.storage.set(`${this.prefix}/spend-bytes`, this.spendBytes);
    await this.storage.set(`${this.prefix}/roots`, this.roots);
    if (this.state.manifest !== null) await this.storage.set(`${this.prefix}/state`, this.state);
  }

  /** Drops everything held: a new chain, or a new ledger era. */
  async reset(): Promise<void> {
    this.state = emptyState();
    this.map = new Uint8Array(0);
    this.spendBytes = new Uint8Array(0);
    this.spendOffsets = [];
    this.spendsStored = 0;
    this.spends = emptySpends();
    this.roots = new Uint8Array(0);
    this.generationRoots = new Uint8Array(0);
    this.masks = new Map();
    this.#memo = undefined;
    for (const key of await this.storage.keys(`${this.prefix}/`)) await this.storage.delete(key);
  }
}

/** A chain's generation record as the ledger takes it. */
export function generationInfo(owner: bigint, record: Uint8Array): DustGenerationInfo {
  const parts = firstCoinRecordParts(record);
  return {
    value: parts.nightValue,
    owner,
    nonce: toHex(parts.initialNonce),
    dtime: parts.spentTime === null ? undefined : new Date(Number(parts.spentTime) * 1000),
  };
}

const qualified = (coin: DustCoin, owner: bigint): QualifiedDustOutput => ({
  initialValue: coin.initialValue,
  owner,
  nonce: coin.nonce,
  seq: coin.seq,
  ctime: new Date(coin.ctime),
  backingNight: coin.backingNight,
  mtIndex: BigInt(coin.mtIndex),
});

const coinOf = (q: QualifiedDustOutput): DustCoin => ({
  initialValue: q.initialValue,
  nonce: q.nonce,
  seq: q.seq,
  ctime: q.ctime.getTime(),
  backingNight: q.backingNight,
  mtIndex: Number(q.mtIndex),
});

/** The first coin of a first-coin record for the wallet's key (`dust/first-coins.md`, "Settling a candidate"). */
export function firstCoinOf(ledger: Ledger, owner: bigint, record: Uint8Array): DustCoin {
  const parts = firstCoinRecordParts(record);
  const backingNight = toHex(parts.initialNonce);
  return {
    initialValue: parts.initialValue,
    nonce: ledger.dustFirstNonce(backingNight, owner),
    seq: 0,
    ctime: Number(parts.creationTime) * 1000,
    backingNight,
    mtIndex: Number(parts.position),
  };
}

export const dustParameters = (ledger: Ledger, manifest: Manifest): LedgerDustParameters => {
  const p = manifest.parameters;
  if (p === undefined) throw new Error("the mod-dust manifest has no Dust parameters");
  return new ledger.DustParameters(BigInt(p.nightDustRatio), BigInt(p.generationDecayRate), BigInt(p.dustGracePeriodSeconds));
};

/** What a chain's last coin is worth at `now`, in specks: the ledger's `updatedValue`. */
export function chainValue(ledger: Ledger, owner: bigint, chain: DustChain, now: Date, parameters: LedgerDustParameters): bigint {
  return ledger.updatedValue(new Date(chain.last.ctime), chain.last.initialValue, generationInfo(owner, chain.record), now, parameters);
}

/** A coin the walk reached: the commitment the wallet computes for it, and the coins derived from it. */
interface Reached {
  readonly coin: DustCoin;
  readonly commitment: Uint8Array;
  readonly next: Reached[];
  /** Spends from the walk's start coin. */
  readonly depth: number;
  /** Its group's record, when the sync's call read it. */
  record?: Uint8Array;
}

function inOrder(root: Reached): Reached[] {
  const out: Reached[] = [];
  for (let queue = [root]; queue.length > 0; ) {
    const coin = queue.shift()!;
    out.push(coin);
    queue.push(...coin.next);
  }
  return out;
}

/** The first entry held whose position is above `position`: positions rise from entry to entry. */
function firstAbove(spends: SpendColumns, position: number): number {
  let low = 0;
  let high = spends.positions.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (spends.positions[mid]! > position) high = mid;
    else low = mid + 1;
  }
  return low;
}

/**
 * The walk of one chain from `start` through the spend entries held: every entry after a coin's position whose 4 bytes
 * are the coin's nullifier's opens a branch. No request is made.
 */
function walk(ledger: Ledger, ctx: { readonly keys: WalletKeys }, spends: SpendColumns, start: DustCoin, generation: DustGenerationInfo, parameters: LedgerDustParameters): Reached {
  const owner = ctx.keys.dustPublicKey!;
  const key = ctx.keys.dust!;
  const reach = (coin: DustCoin, depth: number): Reached => {
    const q = qualified(coin, owner);
    const prefix = bigIntToLe(ledger.dustNullifier(q, key), 32);
    const word = (prefix[0]! | (prefix[1]! << 8) | (prefix[2]! << 16) | (prefix[3]! << 24)) >>> 0;
    const next: Reached[] = [];
    // A walk deeper than any real chain of fees is a loop of chance matches: stop it.
    if (depth < 100_000) {
      for (let i = spends.prefixes.indexOf(word, firstAbove(spends, coin.mtIndex)); i !== -1; i = spends.prefixes.indexOf(word, i + 1)) {
        const successor = ledger.successorDustUtxo(q, new Date(spends.declaredTimes[i]! * 1000), spends.fees[i]!, BigInt(spends.positions[i]!), generation, key, parameters);
        next.push(reach(coinOf(successor), depth + 1));
      }
    }
    return { coin, commitment: bigIntToLe(ledger.dustCommitment(q), 32), next, depth };
  };
  return reach(start, 0);
}

/** The Dust half's one path for an update, or a sync with `SYNC`: again from the start after a new chain or era. */
export function updateDust(ctx: SyncContext, wallet: DustWallet, how: UpdateHow): Promise<ModuleUpdate<DustSummary>> {
  if (ctx.keys.dust === undefined || ctx.keys.dustPublicKey === undefined) throw new Error("this wallet has no Dust key (it was opened from a Zswap seed)");
  return withRestarts(
    () => wallet.reset(),
    () => updateOnce(ctx, wallet, how),
    ctx.log,
  );
}

/**
 * The chains the wallet must check by a call: one whose last coin a spend entry names that its last check did not see
 * (the chain moved: the coin was spent), and one whose next coins the last check reached but could not read. Found on
 * the device, from the spend entries held; no request.
 */
export function chainsToCheck(ledger: Ledger, keys: WalletKeys, wallet: DustWallet): DustChain[] {
  const owner = keys.dustPublicKey;
  const key = keys.dust;
  if (owner === undefined || key === undefined) return [];
  const spends = wallet.spends;
  return wallet.state.chains.filter((chain) => {
    if (chain.status !== "checked") return true;
    const prefix = bigIntToLe(ledger.dustNullifier(qualified(chain.last, owner), key), 32);
    const word = (prefix[0]! | (prefix[1]! << 8) | (prefix[2]! << 16) | (prefix[3]! << 24)) >>> 0;
    const seen = (chain.walkedTo ?? 0) - spends.first;
    for (let i = spends.prefixes.indexOf(word, firstAbove(spends, chain.last.mtIndex)); i !== -1; i = spends.prefixes.indexOf(word, i + 1)) {
      if (i >= seen) return true;
    }
    return false;
  });
}

/**
 * What the Dust half can settle only by a call: a candidate not read by a call yet (below the manifest's count of first
 * coins when one is given), a chain to check (`chainsToCheck`), a change to one of its own Night records (its generation
 * path). A candidate a call read and did not settle is read again inside the next call, which it does not start.
 */
export function toReadPrivately(ledger: Ledger, keys: WalletKeys, wallet: DustWallet, m?: Manifest): string[] {
  const out: string[] = [];
  const candidates = wallet.state.candidates.filter((c) => c.tries === 0 && (m === undefined || c.index < m.names["first-coins"]!.entries!));
  if (candidates.length > 0) out.push(`${candidates.length} candidate${candidates.length === 1 ? "" : "s"}`);
  const chains = chainsToCheck(ledger, keys, wallet);
  if (chains.length > 0) out.push(`${chains.length} chain${chains.length === 1 ? "" : "s"} to check`);
  if (wallet.state.recordsChanged === true) out.push("a Night record changed");
  return out;
}

/** Notes the height at which something to read privately was found (the oldest kept); cleared when nothing is pending. */
export function markFound(ledger: Ledger, keys: WalletKeys, wallet: DustWallet, height: number | undefined): void {
  if (toReadPrivately(ledger, keys, wallet).length === 0) wallet.state.foundAt = undefined;
  else if (wallet.state.foundAt === undefined && height !== undefined) wallet.state.foundAt = height;
}

const MODULE = "mod-dust";

/** The `etag` context of a file of the wallet's chain and era. */
const etagContext = (wallet: DustWallet, name: string): FileEtagContext => ({ genesis: wallet.state.genesis, era: wallet.state.eraFirstHeight, module: MODULE, name });

/** The latest manifest, as phase `dust · manifest`: of the chain and the era the wallet holds, with the files it reads. */
function readManifest(ctx: SyncContext, wallet: DustWallet, why = ""): Promise<Manifest> {
  return ctx.meter.phase("dust · manifest", async (note) => {
    const manifest = await ctx.client.latestManifest();
    checkManifest(ctx, wallet, manifest);
    note(`height ${manifest.height}, era from ${manifest.eraFirstHeight}${why === "" ? "" : `, ${why}`}`);
    return manifest;
  });
}

function checkManifest(ctx: SyncContext, wallet: DustWallet, manifest: Manifest): void {
  checkGenesis(manifest, ctx.options.expectedGenesis);
  if (manifest.eraFirstHeight === undefined) throw new Error("the mod-dust manifest names no ledger era");
  if (wallet.state.genesis !== "" && manifest.genesis !== wallet.state.genesis) throw new Restart("genesis", "the server's genesis is not the copy's");
  if (wallet.state.genesis !== "" && manifest.eraFirstHeight !== wallet.state.eraFirstHeight) throw new Restart("era", `a new ledger era starts at ${manifest.eraFirstHeight}`);
  for (const name of ["spends", "paths", "first-coins", "first-coins-changes", "generation-paths"]) {
    if (manifest.names[name] === undefined) throw new Error(`the server's mod-dust serves no ${name}: Dust cannot be synced from it`);
  }
  wallet.state.genesis = manifest.genesis;
  wallet.state.eraFirstHeight = manifest.eraFirstHeight;
}

/**
 * Brings the spend entries held to the file's end: the entry of `spends-chunks` of the chunk holding the next entry
 * the bytes kept lack (chunk c, ⌊e / 4,096⌋), then `file/spends` from that chunk's start to the end, each further
 * range under the first answer's `ETag`; a `412` (a block rewrote the chunk still filling between two answers) reads
 * again from that chunk's start. The bytes kept become those before chunk c and the bytes read; held from the first
 * entry, they are checked against the `ETag` of the answer that reached the file's end. The entries in memory are the
 * bytes decoded, and those a topic message brought after them. Returns the entries the bytes gained.
 */
export async function readSpendsTail(ctx: SyncContext, wallet: DustWallet): Promise<{ added: number; checked: boolean; height: number | undefined }> {
  const firstChunk = wallet.state.start[0] / SPEND_CHUNK_ENTRIES;
  const stored = wallet.spendsStored;
  const chunk = Math.floor(stored / SPEND_CHUNK_ENTRIES);
  const k = chunk - firstChunk;
  // Where chunk c begins in the bytes kept: a chunk held in part, or the end of the full chunks.
  const local = k < wallet.spendOffsets.length ? wallet.spendOffsets[k]! : wallet.spendBytes.length;
  const index = await ctx.client.tail("spends-chunks", chunk * SPEND_INDEX_ENTRY_BYTES, { align: SPEND_INDEX_ENTRY_BYTES });
  if (index.bytes.length === 0) {
    // Chunk c is not opened: nothing new, unless the bytes kept hold part of it.
    if (local < wallet.spendBytes.length) throw new FileShrank("spends-chunks", (chunk + 1) * SPEND_INDEX_ENTRY_BYTES, index.size);
    return { added: 0, checked: false, height: index.height };
  }
  const start = Number(new DataView(index.bytes.buffer, index.bytes.byteOffset, 8).getBigUint64(0, true));
  if (!Number.isSafeInteger(start) || (chunk === 0) !== (start === 0)) throw new Error(`file/spends-chunks gives chunk ${chunk} the start ${start}`);
  if (wallet.spendBytes.length === 0 && stored === wallet.state.start[0]) wallet.state.spendsFrom = start;
  if (wallet.state.spendsFrom + local !== start) {
    throw new EtagMismatch("spends", `chunk ${chunk} at byte ${wallet.state.spendsFrom + local} of the bytes kept`, `spends-chunks gives ${start}`);
  }
  let tail;
  for (let attempt = 0; ; attempt++) {
    try {
      tail = await ctx.client.tail("spends", start, { pinAfterFirst: true });
      break;
    } catch (error) {
      if (!(error instanceof MovedOn) || attempt >= 8) throw error;
      ctx.log(`file/spends moved on between two answers: read again from chunk ${chunk}'s start`);
    }
  }
  if (tail.bytes.length === 0 && local < wallet.spendBytes.length) throw new FileShrank("spends", wallet.state.spendsFrom + wallet.spendBytes.length, tail.size);
  const chunks = tail.bytes.length === 0 ? [] : decodeSpendChunks(tail.bytes, chunk);
  const bytes = appended(wallet.spendBytes.subarray(0, local).slice(), tail.bytes);
  let checked = false;
  if (wallet.state.spendsFrom === 0 && tail.reachedEnd) {
    const mine = await etagOfBytes(etagContext(wallet, "spends"), bytes);
    if (mine !== tail.etag) throw new EtagMismatch("spends", mine, tail.etag);
    checked = true;
  }
  // Kept: the bytes, where their chunks begin, and the entries in memory (the topic's past the read kept after it).
  const offsets = wallet.spendOffsets.slice(0, k);
  for (let at = 0; at < tail.bytes.length; at = spendChunkEnd(tail.bytes, at).end) offsets.push(local + at);
  const entries = chunk * SPEND_CHUNK_ENTRIES + chunks.reduce((n, c) => n + c.count, 0);
  const memory = wallet.spends;
  let columns = withChunks(memory, chunk * SPEND_CHUNK_ENTRIES, chunks);
  if (memory.first + memory.prefixes.length > entries) {
    const n = entries - memory.first;
    const rest = { first: entries, prefixes: memory.prefixes.subarray(n), declaredTimes: memory.declaredTimes.subarray(n), positions: memory.positions.subarray(n), fees: memory.fees.slice(n) };
    columns = {
      first: columns.first,
      prefixes: grow(columns.prefixes, columns.prefixes.length, rest.prefixes),
      declaredTimes: grow(columns.declaredTimes, columns.declaredTimes.length, rest.declaredTimes),
      positions: grow(columns.positions, columns.positions.length, rest.positions),
      fees: [...columns.fees, ...rest.fees],
    };
  }
  const added = entries - stored;
  wallet.spendBytes = bytes;
  wallet.spendOffsets = offsets;
  wallet.spendsStored = entries;
  wallet.spends = columns;
  return { added, checked, height: Math.max(index.height ?? 0, tail.height ?? 0) || undefined };
}

/** Clears the spend entries kept, back to the chunk the wallet starts at: the file is read again from there. */
function clearSpends(wallet: DustWallet): void {
  wallet.spendBytes = new Uint8Array(0);
  wallet.spendOffsets = [];
  wallet.spendsStored = wallet.state.start[0];
  wallet.spends = emptySpends(wallet.state.start[0]);
}

/**
 * The files at the same time, by their tails from the counts held, or to the manifest's counts when one is given
 * (closed ranges, `spends` to its end; a file that already holds them is not read). `changes` gathers the change log's
 * new entries, applied by the scan.
 */
function readDustFiles(ctx: SyncContext, wallet: DustWallet, changes: { bytes: Uint8Array }, to?: Manifest): Promise<FilesRead> {
  const file = (name: string, align: number, offset: () => number, get: () => Uint8Array, set: (bytes: Uint8Array) => void, count: number | undefined, again?: () => void): FileTask | undefined => {
    const end = count === undefined ? undefined : count * align;
    if (end !== undefined && offset() + get().length >= end) return undefined;
    const run = async (held: Uint8Array) => {
      const read = await readFile(ctx, { name, bytes: held, offset: offset(), align }, etagContext(wallet, name), end);
      set(read.bytes);
      return read;
    };
    return {
      name,
      read: () => run(get()),
      again: async () => {
        again?.();
        return run(new Uint8Array(0));
      },
    };
  };
  const tasks: (FileTask | undefined)[] = [
    file("first-coins", FIRST_COIN_MAP_ENTRY_BYTES, () => wallet.state.start[1] * FIRST_COIN_MAP_ENTRY_BYTES, () => wallet.map, (b) => (wallet.map = b), to?.names["first-coins"]?.entries, () => {
      // The map read again from where it begins: it is scanned again.
      wallet.state.scanned = wallet.state.start[1];
    }),
    // The change log: only a wallet that holds a count reads it, from that count; its bytes are not kept.
    wallet.state.changesHeld === undefined
      ? undefined
      : file("first-coins-changes", FIRST_COIN_CHANGE_BYTES, () => wallet.state.changesHeld! * FIRST_COIN_CHANGE_BYTES, () => changes.bytes, (b) => (changes.bytes = b), to?.names["first-coins-changes"]?.entries),
    file("paths", NODE_BYTES, () => 0, () => wallet.roots, (b) => (wallet.roots = b), to === undefined ? undefined : groupsOf(to, "paths").fullGroups),
    to !== undefined && wallet.spendsHeld >= to.names.spends!.entries!
      ? undefined
      : {
          name: "spends",
          read: async () => {
            const read = await readSpendsTail(ctx, wallet);
            return { bytes: wallet.spendBytes, added: read.added, checked: read.checked, height: read.height };
          },
          again: async () => {
            clearSpends(wallet);
            const read = await readSpendsTail(ctx, wallet);
            return { bytes: wallet.spendBytes, added: read.added, checked: read.checked, height: read.height };
          },
        },
  ];
  return readFiles(
    ctx,
    tasks.filter((t): t is FileTask => t !== undefined),
    (m) => checkManifest(ctx, wallet, m),
  );
}

const heldNow = (wallet: DustWallet, changes: { bytes: Uint8Array }) => ({
  map: wallet.mapHeld,
  spends: wallet.spendsHeld,
  changes: changes.bytes.length / FIRST_COIN_CHANGE_BYTES,
  roots: wallet.roots.length / NODE_BYTES,
});

function filesNote(wallet: DustWallet, before: ReturnType<typeof heldNow>, changes: { bytes: Uint8Array }, read: FilesRead): string {
  return (
    `first coins ${before.map} → ${wallet.mapHeld}, spends ${before.spends} → ${wallet.spendsHeld}, change log +${changes.bytes.length / FIRST_COIN_CHANGE_BYTES - before.changes}, ` +
    `group roots ${before.roots} → ${wallet.roots.length / NODE_BYTES}; etag checked: ${read.checked.join(", ") || "none"}` +
    (read.again.length > 0 ? `; read again from the start: ${read.again.join(", ")}` : "")
  );
}

/** The map's new entries against the wallet's key; the change log's entries of its own records. Returns the new candidates. */
function scanPhase(ctx: SyncContext, wallet: DustWallet, changes: { bytes: Uint8Array }): Promise<number> {
  const ownerBytes = bigIntToLe(ctx.keys.dustPublicKey!, 32);
  return ctx.meter.phase("dust · scan", async (note) => {
    const from = (wallet.state.scanned - wallet.state.start[1]) * FIRST_COIN_MAP_ENTRY_BYTES;
    const matches = firstCoinMatches(wallet.map.subarray(from), [ownerBytes], wallet.state.scanned);
    const known = new Set([...wallet.state.candidates.map((c) => c.index), ...wallet.state.chains.map((c) => c.index)]);
    const added = matches.filter((match) => !known.has(match.index));
    wallet.state.candidates.push(...added.map((match) => ({ index: match.index, tries: 0 })));
    const scanned = wallet.mapHeld - wallet.state.scanned;
    wallet.state.scanned = wallet.mapHeld;
    const mine = firstCoinChangesOf(
      changes.bytes,
      wallet.state.chains.map((c) => c.index),
    );
    for (const change of mine) {
      const chain = wallet.state.chains.find((c) => c.index === change.index)!;
      chain.record = withSpentTime(chain.record, change.spentTime);
    }
    // The generation leaf of a changed record is another: its path is read by the next call.
    if (mine.length > 0) wallet.state.recordsChanged = true;
    if (wallet.state.changesHeld !== undefined) wallet.state.changesHeld += changes.bytes.length / FIRST_COIN_CHANGE_BYTES;
    const applied = changes.bytes.length / FIRST_COIN_CHANGE_BYTES;
    changes.bytes = new Uint8Array(0);
    note(`${scanned} map entries: ${added.length} candidate${added.length === 1 ? "" : "s"}; ${applied} change${applied === 1 ? "" : "s"} read, ${mine.length} to the wallet's Night records`);
    return added.length;
  });
}

/** Whether the topic's files hold exactly the manifest's counts (`spends` at least: its entries name their place). */
const exactlyAt = (wallet: DustWallet, m: Manifest): number | null =>
  wallet.mapHeld === m.names["first-coins"]!.entries! &&
  (wallet.state.changesHeld === undefined || wallet.state.changesHeld === m.names["first-coins-changes"]!.entries!) &&
  wallet.spendsHeld >= m.names.spends!.entries!
    ? m.height
    : null;

async function updateOnce(ctx: SyncContext, wallet: DustWallet, how: UpdateHow): Promise<ModuleUpdate<DustSummary>> {
  const { platform, client, meter, keys, options } = ctx;
  const { ledger } = platform;
  const owner = keys.dustPublicKey!;
  const copy = wallet.state.manifest;
  const first = copy === null;

  // A wallet with no genesis reads the manifest first: the files' etags hash its genesis and era.
  let latest: Manifest | undefined;
  let readAt = 0;
  if (wallet.state.genesis === "") {
    latest = await readManifest(ctx, wallet, "the first: its genesis and era are in every file's etag");
    readAt = platform.now();
    const m0 = latest;
    if (first && options.startDate !== undefined && m0.names["date-map"] !== undefined && wallet.map.length === 0 && wallet.spends.prefixes.length === 0) {
      await meter.phase("dust · date map", async (note) => {
        const read = await readFile(ctx, { name: "date-map", bytes: new Uint8Array(0), offset: 0, align: 1 }, etagContext(wallet, "date-map"));
        const map = decodeDateMap(read.bytes);
        const [spends, firstCoins] = startPointer(map, options.startDate!, options.stepBackDays);
        // The spend file is read from the start of the chunk holding the pointer's entry.
        const chunkStart = Math.floor(spends / SPEND_CHUNK_ENTRIES) * SPEND_CHUNK_ENTRIES;
        wallet.state.start = [chunkStart, firstCoins];
        wallet.state.scanned = firstCoins;
        clearSpends(wallet);
        note(`${map.pointers.length} days${read.checked ? ", etag checked" : ""}; start at spends ${spends} (chunk from ${chunkStart}), first coins ${firstCoins}`);
      });
    }
  }

  // (1) The files' missing bytes by their tails, at the same time; (2) the scan, the change log and the chains' last
  // coins, on the device. A topic message in step was both already: it is not read again.
  const changes = { bytes: new Uint8Array(0) };
  const before = heldNow(wallet, changes);
  const changesBefore = wallet.state.changesHeld ?? 0;
  let now = how.height;
  let newCandidates = 0;
  if (how.tails) {
    await meter.phase("dust · files", async (note) => {
      const read = await readDustFiles(ctx, wallet, changes);
      if (read.height !== undefined) now = Math.max(now ?? 0, read.height);
      note(filesNote(wallet, before, changes, read));
    });
    newCandidates = await scanPhase(ctx, wallet, changes);
  }
  // The block clock: the topic's height, else the tails' `X-Umbra-Height`; what was found is read after the delay.
  markFound(ledger, keys, wallet, now ?? latest?.height);
  const isDue = due(wallet.state.foundAt, now ?? latest?.height, how.delay);

  // Nothing due to read privately and no step to take: no manifest, no masks, no call.
  if (!how.sync && !how.inStep && latest === undefined && !isDue) {
    await meter.phase("dust · save", () => wallet.saveFiles());
    const gained = wallet.mapHeld - before.map + (wallet.spendsHeld - before.spends) + ((wallet.state.changesHeld ?? 0) - changesBefore);
    return { summary: undefined, filesAt: gained > 0 ? null : undefined, reasons: [], height: now };
  }

  // (3) The manifest after the files (the first one again while it is fresh), and the files brought to its counts.
  if (latest === undefined || platform.now() - readAt >= MANIFEST_FRESH_MS) latest = await readManifest(ctx, wallet);
  let m = latest;
  const at = heldNow(wallet, changes);
  await meter.phase("dust · to the manifest", async (note) => {
    const read = await readDustFiles(ctx, wallet, changes, m);
    const ahead = wallet.mapHeld > m.names["first-coins"]!.entries! || wallet.spendsHeld > m.names.spends!.entries!;
    note(`height ${m.height}: ${read.added.size === 0 ? `the files hold its counts${ahead ? " and more: the reads at its height use its counts" : ""}` : filesNote(wallet, at, changes, read)}`);
  });
  if (wallet.mapHeld > at.map || wallet.spendsHeld > at.spends || changes.bytes.length > 0) newCandidates += await scanPhase(ctx, wallet, changes);
  now = Math.max(now ?? 0, m.height);

  // (4) The masks and the calls: at a sync, or when something found is due and to be read at the manifest's height.
  markFound(ledger, keys, wallet, now);
  const reasons = toReadPrivately(ledger, keys, wallet, m);
  const calls = how.sync || (due(wallet.state.foundAt, now, how.delay) && reasons.length > 0);
  if (!calls) {
    await meter.phase("dust · save", () => wallet.saveFiles());
    return {
      summary: {
        height: m.height,
        blockTime: m.blockTime,
        eraFirstHeight: m.eraFirstHeight!,
        firstCoins: m.names["first-coins"]!.entries!,
        spends: m.names.spends!.entries!,
        leaves: m.names.paths!.leaves!,
        newCandidates,
        newChains: 0,
        moved: 0,
        pending: wallet.state.candidates.length,
        first,
        calls: false,
      },
      filesAt: exactlyAt(wallet, m),
      reasons: [],
      height: now,
    };
  }

  // The generation tree's roots under the manifest's etag: they change in place. A `412` reads the latest manifest,
  // brings the files to it, and reads them again.
  const atRoots = heldNow(wallet, changes);
  m = await meter.phase("dust · generation roots", async (note) => {
    const done = await withCurrentManifest(client, m, async (current) => {
      if (current !== m) {
        checkManifest(ctx, wallet, current);
        await readDustFiles(ctx, wallet, changes, current);
      }
      await readGenerationRoots(ctx, wallet, copy, current);
    });
    const generation = await etagOfBytes(etagContext(wallet, "generation-paths"), wallet.generationRoots);
    if (generation !== done.names["generation-paths"]!.etag) {
      throw new Error(`file/generation-paths as read does not give the manifest's etag (${generation} against ${done.names["generation-paths"]!.etag})`);
    }
    note(`height ${done.height}: generation roots ${wallet.generationRoots.length / NODE_BYTES}, etag checked`);
    return done;
  });
  if (wallet.mapHeld > atRoots.map || changes.bytes.length > 0) newCandidates += await scanPhase(ctx, wallet, changes);
  const parameters = dustParameters(ledger, m);

  await meter.phase("dust · masks", async (note) => {
    const parts = masksToRead(copy, m, wallet);
    await downloadMasks(client, m, parts, wallet.masks);
    note(`${parts.length} block${parts.length === 1 ? "" : "s"} at height ${m.height}`);
  });

  // The candidates' first-coin records, in the sync's call to `first-coins`.
  const candidateRecords = await meter.phase("dust · read first coins", async (note) => {
    const read = await readRecords(
      platform,
      client,
      m,
      wallet.masks,
      "first-coins",
      wallet.state.candidates.filter((c) => c.index < m.names["first-coins"]!.entries!).map((c) => c.index),
      FIRST_COIN_RECORD_BYTES,
      { padding: options.padding, maxCalls: options.maxCalls },
    );
    // Records read by PIR at this height are current: the change log counts from this manifest on.
    if (wallet.state.changesHeld === undefined) wallet.state.changesHeld = m.names["first-coins-changes"]!.entries!;
    note(`${describeCalls(read)}, ${read.rows} of its rows the wallet's`);
    return read.records;
  });

  // The walk: every chain from the coin its last sync ended at; every candidate from its first coin.
  const leaves = m.names.paths!.leaves!;
  interface Walked {
    readonly chain: DustChain | undefined;
    readonly candidate: { index: number; tries: number } | undefined;
    readonly record: Uint8Array;
    readonly root: Reached;
  }
  const walked: Walked[] = [];
  // The spend entries up to the manifest's count: entries held past it (a manifest behind the files) wait.
  const spends = spendsUpTo(wallet.spends, m.names.spends!.entries!);
  await meter.phase("dust · walk", async (note) => {
    for (const chain of wallet.state.chains) {
      walked.push({ chain, candidate: undefined, record: chain.record, root: walk(ledger, ctx, spends, chain.last, generationInfo(owner, chain.record), parameters) });
    }
    for (const candidate of wallet.state.candidates) {
      const record = candidateRecords.get(candidate.index);
      if (record === undefined) continue;
      let start: DustCoin;
      try {
        start = firstCoinOf(ledger, owner, record);
      } catch {
        // Cells that are no record: read again inside the next syncs' calls.
        candidate.tries++;
        continue;
      }
      walked.push({ chain: undefined, candidate, record, root: walk(ledger, ctx, spends, start, generationInfo(owner, record), parameters) });
    }
    const reached = walked.reduce((n, w) => n + inOrder(w.root).length, 0);
    note(`${walked.length} chain${walked.length === 1 ? "" : "s"} through ${spends.prefixes.length} spend entries: ${reached} coin${reached === 1 ? "" : "s"} reached, no request`);
  });

  // One padded call to `paths` settles every coin the walk reached.
  const hash = kernelTreeHash(platform.kernel);
  let moved = 0;
  let newChains = 0;
  await meter.phase("dust · check chains", async (note) => {
    const room = requestsPerTable(m.profile, m.names.paths!.tables!);
    const taken = new Map<number, Set<number>>();
    const inCall: Reached[] = [];
    const groups = new Set<number>();
    // Chains that waited at the last sync are taken first.
    const order = [...walked].sort((a, b) => Number(b.chain?.status === "waiting") - Number(a.chain?.status === "waiting"));
    for (const w of order) {
      for (const coin of inOrder(w.root)) {
        if (coin.coin.mtIndex >= leaves) continue;
        const place = pathOf(m, "paths", coin.coin.mtIndex);
        const rows = taken.get(place.place.table) ?? new Set<number>();
        if (!rows.has(place.place.row) && rows.size >= room) continue;
        rows.add(place.place.row);
        taken.set(place.place.table, rows);
        groups.add(place.group);
        inCall.push(coin);
      }
    }
    // One call a sync, whatever the chains did: what does not fit waits for the next sync.
    const read = await readRecords(platform, client, m, wallet.masks, "paths", [...groups], GROUP_SIZE * NODE_BYTES, { padding: options.padding, maxCalls: 1 });
    for (const coin of inCall) {
      const record = read.records.get(Math.floor(coin.coin.mtIndex / GROUP_SIZE));
      if (record !== undefined) coin.record = record;
    }
    const passed = (coin: Reached): boolean => {
      if (coin.record === undefined) return false;
      const slot = coin.coin.mtIndex % GROUP_SIZE;
      return equalBytes(coin.record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES), coin.commitment);
    };
    const roots = { size: leaves, closedRoots: wallet.roots.subarray(0, groupsOf(m, "paths").fullGroups * NODE_BYTES), openRoot: fromHex(m.names.paths!.openRoot!, 32) };
    const expectedRoot = fromHex(m.names.paths!.root!, 32);
    let failedPaths = 0;
    for (const w of walked) {
      const { root } = w;
      if (!passed(root)) {
        if (w.candidate !== undefined && root.record !== undefined) w.candidate.tries++;
        // A chain whose own last coin was not read, or failed, stays where it was until the next sync.
        if (w.chain !== undefined) w.chain.status = root.record === undefined ? "waiting" : w.chain.status;
        if (w.chain !== undefined && root.record !== undefined) w.chain.walkedTo = m.names.spends!.entries!;
        continue;
      }
      let at = root;
      for (;;) {
        const next = at.next.filter(passed);
        // Two coins derived from one coin both passing would be two spends of one coin: the chain stays where it is.
        if (new Set(next.map((c) => c.coin.mtIndex)).size > 1) break;
        if (next.length === 0) break;
        at = next[0]!;
      }
      const unread = at.next.filter((c) => c.record === undefined);
      const status: DustChain["status"] = unread.length === 0 ? "checked" : unread.some((c) => c.coin.mtIndex >= leaves) ? "not-checkable" : "waiting";
      // The path of the chain's last coin, which a fee takes: it must lead to the manifest's root.
      let pathHeight: number | undefined;
      let siblings: Uint8Array[] | undefined;
      try {
        siblings = merklePath(hash, roots, at.coin.mtIndex, at.record!, { expectedRoot, memo: wallet.memo, tree: wallet.tree }).siblings.map((s) => Uint8Array.from(s));
        pathHeight = m.height;
      } catch (error) {
        failedPaths++;
        ctx.log(`dust commitment path of position ${at.coin.mtIndex}: ${(error as Error).message}`);
      }
      if (w.chain !== undefined) {
        if (at.depth > 0) {
          moved++;
          delete w.chain.sentIn;
          // The path held is the coin's before: a fee waits for this coin's own.
          delete w.chain.commitmentPath;
          delete w.chain.commitmentPathHeight;
        }
        w.chain.last = at.coin;
        w.chain.steps += at.depth;
        w.chain.status = status;
        w.chain.walkedTo = m.names.spends!.entries!;
        if (pathHeight !== undefined) {
          w.chain.commitmentPathHeight = pathHeight;
          w.chain.commitmentPath = siblings!;
        }
      } else if (pathHeight !== undefined) {
        // A candidate is the wallet's once its first coin's commitment is the tree's, on a path to the manifest's root.
        const start = root.coin;
        wallet.state.chains.push({
          index: w.candidate!.index,
          record: w.record,
          first: start,
          last: at.coin,
          steps: at.depth,
          status,
          commitmentPathHeight: pathHeight,
          commitmentPath: siblings!,
          walkedTo: m.names.spends!.entries!,
        });
        newChains++;
      } else if (w.candidate !== undefined) w.candidate.tries++;
    }
    const settledIndexes = new Set(wallet.state.chains.map((c) => c.index));
    wallet.state.candidates = wallet.state.candidates.filter((c) => !settledIndexes.has(c.index) && c.tries < 3);
    wallet.state.chains.sort((a, b) => a.index - b.index);
    note(
      `${describeCalls(read)} reading ${groups.size} group${groups.size === 1 ? "" : "s"} for ${inCall.length} coin${inCall.length === 1 ? "" : "s"}: ` +
        `${newChains} new chain${newChains === 1 ? "" : "s"}, ${moved} moved` +
        (failedPaths > 0 ? `; ${failedPaths} path${failedPaths === 1 ? "" : "s"} failed their check` : ""),
    );
  });

  // One padded call to `generation-paths`: the groups of the chains' generation records.
  await meter.phase("dust · generation paths", async (note) => {
    const size = m.names["first-coins"]!.entries!;
    const room = requestsPerTable(m.profile, m.names["generation-paths"]!.tables!);
    const taken = new Map<number, Set<number>>();
    const groups = new Set<number>();
    for (const chain of wallet.state.chains) {
      if (chain.index >= size) continue;
      const place = pathOf(m, "generation-paths", chain.index);
      const rows = taken.get(place.place.table) ?? new Set<number>();
      if (!rows.has(place.place.row) && rows.size >= room) continue;
      rows.add(place.place.row);
      taken.set(place.place.table, rows);
      groups.add(place.group);
    }
    const read = await readRecords(platform, client, m, wallet.masks, "generation-paths", [...groups], GROUP_SIZE * NODE_BYTES, { padding: options.padding, maxCalls: 1 });
    const roots = { size, closedRoots: wallet.generationRoots, openRoot: fromHex(m.names["generation-paths"]!.openRoot!, 32) };
    const expectedRoot = fromHex(m.names["generation-paths"]!.root!, 32);
    let checked = 0;
    let failed = 0;
    for (const chain of wallet.state.chains) {
      const record = read.records.get(Math.floor(chain.index / GROUP_SIZE));
      if (record === undefined) continue;
      try {
        const parts = firstCoinRecordParts(chain.record);
        const leaf = generationValue(ledger as unknown as LedgerHashFunctions, { value: parts.nightValue, owner, nonce: parts.initialNonce, dtime: parts.spentTime ?? undefined });
        const slot = chain.index % GROUP_SIZE;
        if (!equalBytes(record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES), leaf)) throw new Error("the group's slot does not hold the leaf of the wallet's Night record");
        chain.generationPath = merklePath(hash, roots, chain.index, record, { expectedRoot, tree: wallet.generationTree }).siblings.map((s) => Uint8Array.from(s));
        chain.generationPathHeight = m.height;
        checked++;
      } catch (error) {
        failed++;
        ctx.log(`dust generation path of index ${chain.index}: ${(error as Error).message}`);
      }
    }
    note(`${describeCalls(read)} reading ${groups.size} group${groups.size === 1 ? "" : "s"}: ${checked} path${checked === 1 ? "" : "s"} lead to the root of height ${m.height}` + (failed > 0 ? `; ${failed} failed their check` : ""));
  });

  // Everything pending was read; what is still pending keeps the height it was found at.
  wallet.state.recordsChanged = false;
  if (toReadPrivately(ledger, keys, wallet).length === 0) wallet.state.foundAt = undefined;
  wallet.state.manifest = m;
  await meter.phase("dust · save", () => wallet.save());
  return {
    summary: {
      height: m.height,
      blockTime: m.blockTime,
      eraFirstHeight: m.eraFirstHeight!,
      firstCoins: m.names["first-coins"]!.entries!,
      spends: m.names.spends!.entries!,
      leaves,
      newCandidates,
      newChains,
      moved,
      pending: wallet.state.candidates.length,
      first,
      calls: true,
    },
    filesAt: exactlyAt(wallet, m),
    reasons,
    height: now,
  };
}

/**
 * The generation tree's full groups' roots at the manifest's height. Its entries change in place, so a wallet with no
 * copy reads the file whole; a returning one reads the new entries and those of every changed unit, as `changesSince`
 * lists them.
 */
async function readGenerationRoots(ctx: SyncContext, wallet: DustWallet, copy: Manifest | null, m: Manifest): Promise<void> {
  const entry = m.names["generation-paths"]!;
  const full = groupsOf(m, "generation-paths").fullGroups;
  // Every range is read under one etag: a `412` in the middle starts the whole read again with the next manifest's.
  const roots = new Uint8Array(full * NODE_BYTES);
  const changes = copy === null || wallet.masks.size === 0 ? undefined : changesSince(copy, m);
  const listed = changes?.restart === undefined ? changes?.names.find((n) => n.name === "generation-paths") : undefined;
  if (copy === null || changes === undefined || changes.restart !== undefined || listed?.why === "new" || listed?.why === "rebuilt") {
    roots.set(await ctx.client.fileRange("generation-paths", 0, roots.length, entry.etag, NODE_BYTES));
  } else {
    roots.set(wallet.generationRoots.subarray(0, Math.min(wallet.generationRoots.length, roots.length)));
    const file = listed?.file;
    if (file !== undefined) {
      if (file.kind !== "entries") throw new Error(`a read of kind ${file.kind} of generation-paths`);
      for (const [a, b] of file.bytes) roots.set(await ctx.client.fileRange("generation-paths", a, b, entry.etag, NODE_BYTES), a);
    }
  }
  wallet.generationRoots = roots;
}

function masksToRead(copy: Manifest | null, now: Manifest, wallet: DustWallet): MaskPart[] {
  if (copy === null || wallet.masks.size === 0) return masksToDownload(now);
  const changes = changesSince(copy, now);
  if (changes.restart !== undefined) throw new Restart(changes.restart, `a new ${changes.restart}`);
  for (const name of changes.dropped) for (const key of [...wallet.masks.keys()]) if (key.startsWith(`${name}/`)) wallet.masks.delete(key);
  return changes.names.flatMap((n) => n.masks);
}
