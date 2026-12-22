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
 *    one padded call to `generation-paths` for the groups of the chains' Night records. In the sync a spend runs for
 *    the Dust that pays its fee (`UpdateHow.allPaths`), each of the three is as many padded calls as what it reads takes.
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
import { saveUnder, type Storage } from "../storage/storage.js";
import { appended, checkGenesis, due, kernelTreeHash, manifestOfHeight, type ModuleUpdate, Restart, startPointer, type SyncContext, type UpdateHow, withRestarts } from "./common.js";
import { checkAgainst, EtagMismatch, type FileTask, type FilesRead, knowsContext, readFile, readFiles } from "./files.js";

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

/**
 * A change-log entry of one of the wallet's Night records: the record takes the Night's spent time, and the chain's
 * generation path is dropped. The path was read for the record before; its leaf is another now, so the path no longer
 * leads to the generation tree's root, and the chain counts as not synced until a sync reads its path again
 * (Decision 8 of spec 00105). Both the sync's scan and the topic's messages apply the change log through this.
 */
export function changeRecord(chain: DustChain, spentTime: bigint | null): void {
  chain.record = withSpentTime(chain.record, spentTime);
  delete chain.generationPath;
  delete chain.generationPathHeight;
}

/**
 * Why a chain the wallet would pay a fee with is not synced at the height of its last Dust sync, or undefined when it
 * is: its last coin checked (no later coin waiting for its path), the last coin's commitment path and the Night
 * record's generation path both read at that height. A spend syncs such a chain before its draft (Decision 8).
 */
export function chainNotSynced(chain: DustChain, height: number): string | undefined {
  if (chain.status === "waiting") return "a later coin of the chain waits for its path";
  if (chain.status === "not-checkable") return "a later coin of the chain lies past the tree the sync read";
  if (chain.commitmentPath === undefined || chain.commitmentPathHeight !== height) return "its last coin has no path at the sync's height";
  if (chain.generationPath === undefined || chain.generationPathHeight !== height) return "its Night record has no generation path at the sync's height";
  return undefined;
}

/** The calls a group table (`paths`, `generation-paths`) takes at a sync: one, or in a spend's sync as many as its groups take. */
function callsOf(how: UpdateHow): number {
  return how.allPaths === true ? Number.POSITIVE_INFINITY : 1;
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
  /** The height every file was read as of at the last update: they are all of one height. */
  filesHeight?: number | undefined;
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

/** What the Dust half holds in memory, as `DustWallet.snapshot` takes it. */
export interface DustSnapshot {
  readonly state: DustState;
  readonly map: Uint8Array;
  readonly spendBytes: Uint8Array;
  readonly spendOffsets: number[];
  readonly spendsStored: number;
  readonly spends: SpendColumns;
  readonly decodeMs: number;
  readonly roots: Uint8Array;
  readonly generationRoots: Uint8Array;
  readonly masks: MaskStore;
  readonly dropStored: boolean;
}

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
  /** Set by `reset`: what is stored is of another chain or era, and the next save deletes it, in the save's one change. */
  #dropStored = false;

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
      await this.drop();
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

  /** Every value in one change of the store: a save that fails leaves what was stored as it was. */
  async save(): Promise<void> {
    await this.#write({ map: this.map, "spend-bytes": this.spendBytes, roots: this.roots, "generation-roots": this.generationRoots, masks: this.masks, state: this.state });
  }

  /** The files and the scan's findings, without the rest: what the topic's messages and tail reads change. */
  async saveFiles(): Promise<void> {
    await this.#write({ map: this.map, "spend-bytes": this.spendBytes, roots: this.roots, ...(this.state.manifest === null ? {} : { state: this.state }) });
  }

  async #write(values: Readonly<Record<string, unknown>>): Promise<void> {
    await saveUnder(this.storage, this.prefix, values, this.#dropStored);
    this.#dropStored = false;
  }

  /**
   * Drops everything held in memory: a new chain, or a new ledger era. What is stored stays until the next save, which
   * deletes it in its one change: an update that fails after this puts memory back (`restore`), and storage never left
   * what it held.
   */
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
    this.#dropStored = true;
  }

  /** Drops everything held, in memory and in storage, now. */
  async drop(): Promise<void> {
    await this.reset();
    for (const key of await this.storage.keys(`${this.prefix}/`)) await this.storage.delete(key);
    this.#dropStored = false;
  }

  /**
   * What the half holds in memory, to put back if an update fails: a copy of the state (its lists change in place)
   * and of the masks' map, and the files' arrays and the spend columns as they are (an update replaces them, and never
   * changes one in place).
   */
  snapshot(): DustSnapshot {
    return {
      state: structuredClone(this.state),
      map: this.map,
      spendBytes: this.spendBytes,
      spendOffsets: this.spendOffsets,
      spendsStored: this.spendsStored,
      spends: this.spends,
      decodeMs: this.decodeMs,
      roots: this.roots,
      generationRoots: this.generationRoots,
      masks: new Map(this.masks),
      dropStored: this.#dropStored,
    };
  }

  /** Puts back what `snapshot` took. The tree memo stays: it keeps only nodes of full groups, which never change. */
  restore(held: DustSnapshot): void {
    if (held.state.genesis !== this.state.genesis || held.state.eraFirstHeight !== this.state.eraFirstHeight) this.#memo = undefined;
    this.state = held.state;
    this.map = held.map;
    this.spendBytes = held.spendBytes;
    this.spendOffsets = held.spendOffsets;
    this.spendsStored = held.spendsStored;
    this.spends = held.spends;
    this.decodeMs = held.decodeMs;
    this.roots = held.roots;
    this.generationRoots = held.generationRoots;
    this.masks = held.masks;
    this.#dropStored = held.dropStored;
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
    how.target,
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

/** The manifest of the target height T, as phase `dust · manifest`, asked again while the server has not reached T. */
function manifestOfT(ctx: SyncContext, wallet: DustWallet, target: number): Promise<Manifest> {
  return ctx.meter.phase("dust · manifest", async (note) => {
    const manifest = await manifestOfHeight(ctx, target, note, wallet.state.genesis === "" ? undefined : wallet.state.genesis);
    checkManifest(ctx, wallet, manifest);
    note(`height ${manifest.height}, era from ${manifest.eraFirstHeight}`);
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
export async function readSpendsTail(ctx: SyncContext, wallet: DustWallet, target?: number, onWait?: (text: string) => void): Promise<{ added: number; checked: boolean; height: number | undefined }> {
  const asOf = { ...(target === undefined ? {} : { height: target }), ...(onWait === undefined ? {} : { onWait }), ...(ctx.options.heightAheadMs === undefined ? {} : { waitMs: ctx.options.heightAheadMs }) };
  const firstChunk = wallet.state.start[0] / SPEND_CHUNK_ENTRIES;
  const stored = wallet.spendsStored;
  const chunk = Math.floor(stored / SPEND_CHUNK_ENTRIES);
  const k = chunk - firstChunk;
  // Where chunk c begins in the bytes kept: a chunk held in part, or the end of the full chunks.
  const local = k < wallet.spendOffsets.length ? wallet.spendOffsets[k]! : wallet.spendBytes.length;
  const index = await ctx.client.tail("spends-chunks", chunk * SPEND_INDEX_ENTRY_BYTES, { align: SPEND_INDEX_ENTRY_BYTES, ...asOf });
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
      tail = await ctx.client.tail("spends", start, { pinAfterFirst: true, ...asOf });
      break;
    } catch (error) {
      // As of a height, its bytes changed between two answers: that height's are gone, and a newer one is taken.
      if (!(error instanceof MovedOn) || attempt >= 8 || target !== undefined) throw error;
      ctx.log(`file/spends moved on between two answers: read again from chunk ${chunk}'s start`);
    }
  }
  if (tail.bytes.length === 0 && local < wallet.spendBytes.length) throw new FileShrank("spends", wallet.state.spendsFrom + wallet.spendBytes.length, tail.size);
  const chunks = tail.bytes.length === 0 ? [] : decodeSpendChunks(tail.bytes, chunk);
  const bytes = appended(wallet.spendBytes.subarray(0, local).slice(), tail.bytes);
  let checked = false;
  if (wallet.state.spendsFrom === 0 && tail.reachedEnd && knowsContext(etagContext(wallet, "spends"))) {
    const mine = await etagOfBytes(etagContext(wallet, "spends"), bytes);
    if (mine !== tail.etag) throw new EtagMismatch("spends", mine, tail.etag, tail.height);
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
 * The files at the same time, each's missing bytes as of the target height T (`spends` after its entry of
 * `spends-chunks`). `changes` gathers the change log's new entries, applied by the scan.
 */
function readDustFiles(ctx: SyncContext, wallet: DustWallet, changes: { bytes: Uint8Array }, target: number, onWait: (text: string) => void): Promise<FilesRead> {
  const file = (name: string, align: number, offset: () => number, get: () => Uint8Array, set: (bytes: Uint8Array) => void, again?: () => void): FileTask => {
    const run = async (held: Uint8Array) => {
      const read = await readFile(ctx, { name, bytes: held, offset: offset(), align }, etagContext(wallet, name), target, onWait);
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
  const spends = async () => {
    const read = await readSpendsTail(ctx, wallet, target, onWait);
    return { bytes: wallet.spendBytes, added: read.added, checked: read.checked, height: read.height };
  };
  const tasks: (FileTask | undefined)[] = [
    file("first-coins", FIRST_COIN_MAP_ENTRY_BYTES, () => wallet.state.start[1] * FIRST_COIN_MAP_ENTRY_BYTES, () => wallet.map, (b) => (wallet.map = b), () => {
      // The map read again from where it begins: it is scanned again.
      wallet.state.scanned = wallet.state.start[1];
    }),
    // The change log: only a wallet that holds a count reads it, from that count; its bytes are not kept.
    wallet.state.changesHeld === undefined
      ? undefined
      : file("first-coins-changes", FIRST_COIN_CHANGE_BYTES, () => wallet.state.changesHeld! * FIRST_COIN_CHANGE_BYTES, () => changes.bytes, (b) => (changes.bytes = b)),
    file("paths", NODE_BYTES, () => 0, () => wallet.roots, (b) => (wallet.roots = b)),
    {
      name: "spends",
      read: spends,
      again: async () => {
        clearSpends(wallet);
        return spends();
      },
    },
  ];
  return readFiles(
    ctx,
    tasks.filter((t): t is FileTask => t !== undefined),
    (m) => checkManifest(ctx, wallet, m),
    target,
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
    for (const change of mine) changeRecord(wallet.state.chains.find((c) => c.index === change.index)!, change.spentTime);
    // The generation leaf of a changed record is another: its path is read by the next call.
    if (mine.length > 0) wallet.state.recordsChanged = true;
    if (wallet.state.changesHeld !== undefined) wallet.state.changesHeld += changes.bytes.length / FIRST_COIN_CHANGE_BYTES;
    const applied = changes.bytes.length / FIRST_COIN_CHANGE_BYTES;
    changes.bytes = new Uint8Array(0);
    note(`${scanned} map entries: ${added.length} candidate${added.length === 1 ? "" : "s"}; ${applied} change${applied === 1 ? "" : "s"} read, ${mine.length} to the wallet's Night records`);
    return added.length;
  });
}

async function updateOnce(ctx: SyncContext, wallet: DustWallet, how: UpdateHow): Promise<ModuleUpdate<DustSummary>> {
  const { platform, client, meter, keys, options } = ctx;
  const { ledger } = platform;
  const owner = keys.dustPublicKey!;
  const copy = wallet.state.manifest;
  const first = copy === null;
  const target = how.target;
  const waiting = (note: (text: string) => void) => (text: string) => note(text);

  // A wallet with a start date, at its first sync: the date map, read whole as of T, gives where each file starts. It
  // is checked once a manifest gave the genesis and era (its answer's ETag is kept until then).
  let dateMap: { bytes: Uint8Array; etag: string | undefined } | undefined;
  if (first && options.startDate !== undefined && wallet.map.length === 0 && wallet.spends.prefixes.length === 0 && wallet.state.scanned === 0) {
    await meter.phase("dust · date map", async (note) => {
      const read = await readFile(ctx, { name: "date-map", bytes: new Uint8Array(0), offset: 0, align: 1 }, etagContext(wallet, "date-map"), target, waiting(note));
      if (!read.checked) dateMap = { bytes: read.bytes, etag: read.etag };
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

  // (1) Every file's missing bytes as of T, at the same time; (2) the scan, the change log and the chains' last coins,
  // on the device. A topic message in step was both already, at its height T: it is not read again.
  const changes = { bytes: new Uint8Array(0) };
  const before = heldNow(wallet, changes);
  let newCandidates = 0;
  if (how.tails) {
    await meter.phase("dust · files", async (note) => {
      const read = await readDustFiles(ctx, wallet, changes, target, waiting(note));
      note(`as of height ${target}: ${filesNote(wallet, before, changes, read)}`);
    });
    newCandidates = await scanPhase(ctx, wallet, changes);
  }
  wallet.state.filesHeight = target;
  // What was found is read after the delay, counted in heights: T is the wallet's block clock.
  markFound(ledger, keys, wallet, target);
  const isDue = due(wallet.state.foundAt, target, how.delay);

  // Nothing due to read privately, or the private read of this run already made at an earlier target height: no
  // manifest, no masks, no call. A wallet with no genesis yet reads the manifest all the same: its files' etags need
  // the genesis and era.
  if ((!how.privateRead || (!how.sync && !isDue)) && wallet.state.genesis !== "") {
    await meter.phase("dust · save", () => wallet.saveFiles());
    return { summary: undefined, filesAt: target, reasons: [], height: target };
  }

  // A topic message's spends are held in memory only, and a message carries no group roots: the spend file's bytes kept
  // and the roots are brought to T before they are checked. A failure is thrown once both reads have ended: neither
  // writes into the wallet after the update failed and the wallet put back what it held.
  if (!how.tails) {
    await meter.phase("dust · spends", async (note) => {
      const roots = wallet.roots.length / NODE_BYTES;
      const [read, paths] = await Promise.allSettled([
        readSpendsTail(ctx, wallet, target, waiting(note)),
        readFile(ctx, { name: "paths", bytes: wallet.roots, offset: 0, align: NODE_BYTES }, etagContext(wallet, "paths"), target, waiting(note)),
      ]);
      if (read.status === "rejected") throw read.reason;
      if (paths.status === "rejected") throw paths.reason;
      wallet.roots = paths.value.bytes;
      note(`as of height ${target}: ${read.value.added} entries; group roots ${roots} → ${wallet.roots.length / NODE_BYTES}`);
    });
  }

  // (3) The manifest of T, which the files are at, each file held from byte 0 checked against its etag.
  const m = await manifestOfT(ctx, wallet, target);
  await meter.phase("dust · check", async (note) => {
    const context = (name: string) => etagContext(wallet, name);
    const checked = await checkAgainst(m, context, {
      "first-coins": wallet.state.start[1] === 0 ? wallet.map : undefined,
      paths: wallet.roots,
      spends: wallet.state.spendsFrom === 0 ? wallet.spendBytes : undefined,
    });
    if (dateMap !== undefined) {
      const mine = await etagOfBytes(context("date-map"), dateMap.bytes);
      if (mine !== dateMap.etag) throw new EtagMismatch("date-map", mine, dateMap.etag, target);
      checked.push("date-map");
    }
    note(`the files as of height ${target} against its etags: ${checked.join(", ")}`);
  });

  // (4) The masks and the calls at T: at a sync, or when something found is due.
  const reasons = toReadPrivately(ledger, keys, wallet, m);
  const calls = how.privateRead && (how.sync || (isDue && reasons.length > 0));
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
      filesAt: target,
      reasons: [],
      height: target,
    };
  }

  // The generation tree's roots as of T: they change in place; if T's are gone, a newer T is taken.
  await meter.phase("dust · generation roots", async (note) => {
    await readGenerationRoots(ctx, wallet, copy, m, target);
    const generation = await etagOfBytes(etagContext(wallet, "generation-paths"), wallet.generationRoots);
    if (generation !== m.names["generation-paths"]!.etag) {
      throw new Error(`file/generation-paths as read does not give the manifest's etag (${generation} against ${m.names["generation-paths"]!.etag})`);
    }
    note(`height ${m.height}: generation roots ${wallet.generationRoots.length / NODE_BYTES}, etag checked`);
  });
  const parameters = dustParameters(ledger, m);

  await meter.phase("dust · masks", async (note) => {
    const parts = masksToRead(copy, m, wallet);
    await downloadMasks(client, m, parts, wallet.masks);
    note(`${parts.length} block${parts.length === 1 ? "" : "s"} at height ${m.height}`);
  });

  // The candidates' first-coin records, in the sync's call to `first-coins` (in a spend's sync, as many calls as they
  // take: a candidate is a chain that may pay).
  const candidateRecords = await meter.phase("dust · read first coins", async (note) => {
    const read = await readRecords(
      platform,
      client,
      m,
      wallet.masks,
      "first-coins",
      wallet.state.candidates.filter((c) => c.index < m.names["first-coins"]!.entries!).map((c) => c.index),
      FIRST_COIN_RECORD_BYTES,
      { padding: options.padding, maxCalls: how.allPaths === true ? Number.POSITIVE_INFINITY : options.maxCalls },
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
  const spends = wallet.spends;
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
    // In a spend's sync (`allPaths`), every coin reached, in as many calls as their groups take.
    const room = how.allPaths === true ? Number.POSITIVE_INFINITY : requestsPerTable(m.profile, m.names.paths!.tables!);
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
    // One call a sync, whatever the chains did: what does not fit waits for the next sync (but in a spend's sync).
    const read = await readRecords(platform, client, m, wallet.masks, "paths", [...groups], GROUP_SIZE * NODE_BYTES, { padding: options.padding, maxCalls: callsOf(how) });
    for (const coin of inCall) {
      const record = read.records.get(Math.floor(coin.coin.mtIndex / GROUP_SIZE));
      if (record !== undefined) coin.record = record;
    }
    const passed = (coin: Reached): boolean => {
      if (coin.record === undefined) return false;
      const slot = coin.coin.mtIndex % GROUP_SIZE;
      return equalBytes(coin.record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES), coin.commitment);
    };
    const roots = { size: leaves, closedRoots: wallet.roots, openRoot: fromHex(m.names.paths!.openRoot!, 32) };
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

  // One padded call to `generation-paths`: the groups of the chains' generation records (in a spend's sync, as many
  // calls as they take).
  await meter.phase("dust · generation paths", async (note) => {
    const size = m.names["first-coins"]!.entries!;
    const room = how.allPaths === true ? Number.POSITIVE_INFINITY : requestsPerTable(m.profile, m.names["generation-paths"]!.tables!);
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
    const read = await readRecords(platform, client, m, wallet.masks, "generation-paths", [...groups], GROUP_SIZE * NODE_BYTES, { padding: options.padding, maxCalls: callsOf(how) });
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
    filesAt: target,
    reasons,
    height: target,
  };
}

/**
 * The generation tree's full groups' roots at the manifest's height. Its entries change in place, so a wallet with no
 * copy reads the file whole; a returning one reads the new entries and those of every changed unit, as `changesSince`
 * lists them.
 */
async function readGenerationRoots(ctx: SyncContext, wallet: DustWallet, copy: Manifest | null, m: Manifest, target: number): Promise<void> {
  const full = groupsOf(m, "generation-paths").fullGroups;
  // Every range is read as of T, under the etag T's manifest gives the file: the server refuses it once T's bytes are
  // gone (`410 file-changed`, or `412` for bytes that are not that etag's), and the update takes a newer T.
  const asOf = { height: target, ...(ctx.options.heightAheadMs === undefined ? {} : { waitMs: ctx.options.heightAheadMs }) };
  const etag = m.names["generation-paths"]!.etag;
  const read = (a: number, b: number) => ctx.client.fileRange("generation-paths", a, b, etag, NODE_BYTES, asOf);
  const roots = new Uint8Array(full * NODE_BYTES);
  const changes = copy === null || wallet.masks.size === 0 ? undefined : changesSince(copy, m);
  const listed = changes?.restart === undefined ? changes?.names.find((n) => n.name === "generation-paths") : undefined;
  if (copy === null || changes === undefined || changes.restart !== undefined || listed?.why === "new" || listed?.why === "rebuilt") {
    roots.set(await read(0, roots.length));
  } else {
    roots.set(wallet.generationRoots.subarray(0, Math.min(wallet.generationRoots.length, roots.length)));
    const file = listed?.file;
    if (file !== undefined) {
      if (file.kind !== "entries") throw new Error(`a read of kind ${file.kind} of generation-paths`);
      for (const [a, b] of file.bytes) roots.set(await read(a, b), a);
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
