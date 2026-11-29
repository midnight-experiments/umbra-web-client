/**
 * Dust sync against `mod-dust`, as the client documents give it. At every sync, at one height:
 *
 * 1. the latest manifest: its genesis and its ledger era checked (a new era drops everything held);
 * 2. the public files from the counts held: the first-coins map, its change log (a returning wallet), the spend file
 *    from the chunk holding its next entry with the index `spends-chunks`, the group roots of both trees;
 * 3. the map scanned with the wallet's Dust public key: every match is a candidate;
 * 4. the masks of every block served of `paths`, `first-coins` and `generation-paths` (a returning wallet: the blocks
 *    `changesSince` lists);
 * 5. one padded call to `first-coins` for the candidates' records;
 * 6. the walk, with no call: from each chain's coin through the spend file, every entry whose 4 bytes are the coin's
 *    nullifier's opening a branch, every coin reached kept;
 * 7. one padded call to `paths` for the groups of every coin kept: a coin passes when its slot holds the commitment the
 *    wallet computed; each chain ends at the last coin that passed, whose path is checked against the manifest's root;
 * 8. one padded call to `generation-paths` for the groups of the chains' generation records, each slot checked against
 *    the leaf the wallet hashes from its own record and key, each path against the manifest's root.
 *
 * The three calls are sent at every sync, whatever the wallet found, so their number and time say nothing of it.
 */

import type { DustGenerationInfo, DustParameters as LedgerDustParameters, QualifiedDustOutput } from "@midnightntwrk/ledger-v9";

import { bigIntToLe, equalBytes, fromHex, sha256Hex, toHex } from "../lib/bytes.js";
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
  type TreeId,
  UpperMemo,
  withSpentTime,
} from "../lib/umbradb.js";
import { describeCalls, downloadMasks, type MaskStore, readRecords } from "../pir/reader.js";
import type { Ledger } from "../platform/types.js";
import type { Storage } from "../storage/storage.js";
import { appended, checkGenesis, kernelTreeHash, Restart, startPointer, type SyncContext, withCurrentManifest, withRestarts } from "./common.js";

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
}

interface DustState {
  genesis: string;
  eraFirstHeight: number;
  manifest: Manifest | null;
  /** The first entry held of `spends` (a multiple of 4,096) and of `first-coins`. */
  start: [number, number];
  /** Entries of the map scanned, from the file's start. */
  scanned: number;
  /** Entries of the change log applied; undefined until the first read of the wallet's records. */
  changesHeld: number | undefined;
  /** Map indexes that matched the wallet's key and are not settled yet. */
  candidates: { index: number; tries: number }[];
  chains: DustChain[];
}

const emptyState = (): DustState => ({ genesis: "", eraFirstHeight: -1, manifest: null, start: [0, 0], scanned: 0, changesHeld: undefined, candidates: [], chains: [] });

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
}

export class DustWallet {
  state: DustState = emptyState();
  /** `file/first-coins` from entry `start[1]`. */
  map: Uint8Array = new Uint8Array(0);
  spends: SpendColumns = emptySpends();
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
    this.state = state;
    this.map = (await this.storage.get<Uint8Array>(`${this.prefix}/map`)) ?? new Uint8Array(0);
    this.spends = (await this.storage.get<SpendColumns>(`${this.prefix}/spends`)) ?? emptySpends(state.start[0]);
    this.roots = (await this.storage.get<Uint8Array>(`${this.prefix}/roots`)) ?? new Uint8Array(0);
    this.generationRoots = (await this.storage.get<Uint8Array>(`${this.prefix}/generation-roots`)) ?? new Uint8Array(0);
    this.masks = (await this.storage.get<MaskStore>(`${this.prefix}/masks`)) ?? new Map();
  }

  async save(): Promise<void> {
    await this.storage.set(`${this.prefix}/map`, this.map);
    await this.storage.set(`${this.prefix}/spends`, this.spends);
    await this.storage.set(`${this.prefix}/roots`, this.roots);
    await this.storage.set(`${this.prefix}/generation-roots`, this.generationRoots);
    await this.storage.set(`${this.prefix}/masks`, this.masks);
    await this.storage.set(`${this.prefix}/state`, this.state);
  }

  /** Drops everything held: a new chain, or a new ledger era. */
  async reset(): Promise<void> {
    this.state = emptyState();
    this.map = new Uint8Array(0);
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
function walk(ledger: Ledger, ctx: SyncContext, spends: SpendColumns, start: DustCoin, generation: DustGenerationInfo, parameters: LedgerDustParameters): Reached {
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

export function syncDust(ctx: SyncContext, wallet: DustWallet): Promise<DustSummary> {
  if (ctx.keys.dust === undefined || ctx.keys.dustPublicKey === undefined) throw new Error("this wallet has no Dust key (it was opened from a Zswap seed)");
  return withRestarts(
    () => wallet.reset(),
    () => syncOnce(ctx, wallet),
    ctx.log,
  );
}

async function syncOnce(ctx: SyncContext, wallet: DustWallet): Promise<DustSummary> {
  const { platform, client, meter, keys, options } = ctx;
  const { ledger } = platform;
  const owner = keys.dustPublicKey!;
  const ownerBytes = bigIntToLe(owner, 32);
  const copy = wallet.state.manifest;
  const first = copy === null;

  let m = await meter.phase("dust · manifest", async (note) => {
    const manifest = await client.latestManifest();
    checkGenesis(manifest, options.expectedGenesis);
    note(`height ${manifest.height}, era from ${manifest.eraFirstHeight}`);
    return manifest;
  });
  if (m.eraFirstHeight === undefined) throw new Error("the mod-dust manifest names no ledger era");
  if (!first && copy.genesis !== m.genesis) throw new Restart("genesis", "the server's genesis is not the copy's");
  if (!first && copy.eraFirstHeight !== m.eraFirstHeight) throw new Restart("era", `a new ledger era starts at ${m.eraFirstHeight}`);
  for (const name of ["spends", "paths", "first-coins", "first-coins-changes", "generation-paths"]) {
    if (m.names[name] === undefined) throw new Error(`the server's mod-dust serves no ${name}: Dust cannot be synced from it`);
  }
  wallet.state.genesis = m.genesis;
  wallet.state.eraFirstHeight = m.eraFirstHeight;

  if (first && options.startDate !== undefined && m.names["date-map"] !== undefined && wallet.map.length === 0 && wallet.spends.prefixes.length === 0) {
    await meter.phase("dust · date map", async (note) => {
      const map = decodeDateMap(await client.fileWhole("date-map", m.names["date-map"]!.etag));
      const [spends, firstCoins] = startPointer(map, options.startDate!, options.stepBackDays);
      // The spend file is read from the start of the chunk holding the pointer's entry.
      const chunkStart = Math.floor(spends / SPEND_CHUNK_ENTRIES) * SPEND_CHUNK_ENTRIES;
      wallet.state.start = [chunkStart, firstCoins];
      wallet.state.scanned = firstCoins;
      wallet.spends = { ...wallet.spends, first: chunkStart };
      note(`${map.pointers.length} days; start at spends ${spends} (chunk from ${chunkStart}), first coins ${firstCoins}`);
    });
  }

  // The public files, from the counts held.
  const mapBefore = wallet.mapHeld;
  const spendsBefore = wallet.spendsHeld;
  let changeRange: Uint8Array = new Uint8Array(0);
  m = await meter.phase("dust · files", async (note) => {
    const done = await withCurrentManifest(client, m, async (now) => {
      const fc = now.names["first-coins"]!;
      wallet.map = appended(
        wallet.map,
        await client.fileRange("first-coins", wallet.mapHeld * FIRST_COIN_MAP_ENTRY_BYTES, fc.entries! * FIRST_COIN_MAP_ENTRY_BYTES, fc.etag, FIRST_COIN_MAP_ENTRY_BYTES),
      );
      // The change log: only a wallet that holds a count reads it, from that count.
      const changes = now.names["first-coins-changes"]!;
      const held = wallet.state.changesHeld;
      if (held !== undefined && changes.entries! > held + changeRange.length / FIRST_COIN_CHANGE_BYTES) {
        const from = held * FIRST_COIN_CHANGE_BYTES + changeRange.length;
        changeRange = appended(changeRange, await client.fileRange("first-coins-changes", from, changes.entries! * FIRST_COIN_CHANGE_BYTES, changes.etag, FIRST_COIN_CHANGE_BYTES));
      }
      await readSpends(ctx, wallet, now);
      const full = groupsOf(now, "paths").fullGroups;
      wallet.roots = appended(wallet.roots, await client.fileRange("paths", wallet.roots.length, full * NODE_BYTES, now.names.paths!.etag, NODE_BYTES));
      await readGenerationRoots(ctx, wallet, copy, now);
    });
    const checks: string[] = [];
    if (wallet.state.start[1] === 0) checks.push(await etagCheck("first-coins", wallet.map, done.names["first-coins"]!.etag));
    checks.push(await etagCheck("paths", wallet.roots, done.names.paths!.etag));
    checks.push(await etagCheck("generation-paths", wallet.generationRoots, done.names["generation-paths"]!.etag));
    note(
      `first coins ${mapBefore} → ${wallet.mapHeld}, spends ${spendsBefore} → ${wallet.spendsHeld}, change log +${changeRange.length / FIRST_COIN_CHANGE_BYTES}, ` +
        `group roots ${wallet.roots.length / NODE_BYTES} and ${wallet.generationRoots.length / NODE_BYTES}; etag checked: ${checks.join(", ")}`,
    );
    return done;
  });
  const parameters = dustParameters(ledger, m);

  // The map's new entries against the wallet's key; the change log's entries of its own records.
  const newCandidates = await meter.phase("dust · scan", async (note) => {
    const from = (wallet.state.scanned - wallet.state.start[1]) * FIRST_COIN_MAP_ENTRY_BYTES;
    const matches = firstCoinMatches(wallet.map.subarray(from), [ownerBytes], wallet.state.scanned);
    const known = new Set([...wallet.state.candidates.map((c) => c.index), ...wallet.state.chains.map((c) => c.index)]);
    const added = matches.filter((match) => !known.has(match.index));
    wallet.state.candidates.push(...added.map((match) => ({ index: match.index, tries: 0 })));
    const scanned = wallet.mapHeld - wallet.state.scanned;
    wallet.state.scanned = wallet.mapHeld;
    const mine = firstCoinChangesOf(
      changeRange,
      wallet.state.chains.map((c) => c.index),
    );
    for (const change of mine) {
      const chain = wallet.state.chains.find((c) => c.index === change.index)!;
      chain.record = withSpentTime(chain.record, change.spentTime);
    }
    if (wallet.state.changesHeld !== undefined) wallet.state.changesHeld += changeRange.length / FIRST_COIN_CHANGE_BYTES;
    note(`${scanned} map entries: ${added.length} candidate${added.length === 1 ? "" : "s"}; ${mine.length} change${mine.length === 1 ? "" : "s"} to the wallet's Night records`);
    return added.length;
  });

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
      wallet.state.candidates.map((c) => c.index),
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
  await meter.phase("dust · walk", async (note) => {
    for (const chain of wallet.state.chains) {
      walked.push({ chain, candidate: undefined, record: chain.record, root: walk(ledger, ctx, wallet.spends, chain.last, generationInfo(owner, chain.record), parameters) });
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
      walked.push({ chain: undefined, candidate, record, root: walk(ledger, ctx, wallet.spends, start, generationInfo(owner, record), parameters) });
    }
    const reached = walked.reduce((n, w) => n + inOrder(w.root).length, 0);
    note(`${walked.length} chain${walked.length === 1 ? "" : "s"} through ${wallet.spends.prefixes.length} spend entries: ${reached} coin${reached === 1 ? "" : "s"} reached, no request`);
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
    const roots = { size: leaves, closedRoots: wallet.roots, openRoot: fromHex(m.names.paths!.openRoot!, 32) };
    const expectedRoot = fromHex(m.names.paths!.root!, 32);
    let failedPaths = 0;
    for (const w of walked) {
      const { root } = w;
      if (!passed(root)) {
        if (w.candidate !== undefined && root.record !== undefined) w.candidate.tries++;
        // A chain whose own last coin was not read, or failed, stays where it was until the next sync.
        if (w.chain !== undefined) w.chain.status = root.record === undefined ? "waiting" : w.chain.status;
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

  wallet.state.manifest = m;
  await meter.phase("dust · save", () => wallet.save());
  return {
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
  };
}

async function etagCheck(name: string, bytes: Uint8Array, etag: string): Promise<string> {
  const digest = await sha256Hex(bytes);
  if (digest !== etag) throw new Error(`file/${name} as read does not hash to the manifest's etag (${digest} against ${etag})`);
  return name;
}

/**
 * Brings the spend entries held to the manifest's count: the index's entry of the chunk holding the next entry, then
 * `file/spends` from that chunk's start to the end, the entries already held skipped.
 */
async function readSpends(ctx: SyncContext, wallet: DustWallet, m: Manifest): Promise<void> {
  const entries = m.names.spends!.entries!;
  const held = wallet.spendsHeld;
  if (entries <= held) return;
  const chunk = Math.floor(held / SPEND_CHUNK_ENTRIES);
  const chunks = Math.ceil(entries / SPEND_CHUNK_ENTRIES);
  // The index has no etag: its first ⌈entries / 4,096⌉ entries are the manifest's, and a chunk's start never changes.
  // Only the entry of the chunk read from is needed: a little-endian u64. (The library's `spendIndexStarts` takes the
  // index from its first entry only, so a range that begins at a later chunk is read here.)
  const index = await ctx.client.fileRange("spends-chunks", chunk * SPEND_INDEX_ENTRY_BYTES, chunks * SPEND_INDEX_ENTRY_BYTES, undefined, SPEND_INDEX_ENTRY_BYTES);
  const start = Number(new DataView(index.buffer, index.byteOffset, index.byteLength).getBigUint64(0, true));
  if (!Number.isSafeInteger(start) || (chunk === 0) !== (start === 0)) throw new Error(`file/spends-chunks gives chunk ${chunk} the start ${start}`);
  // The file's length is not in the manifest: each range is asked to the end, and a `416` ends the read.
  const bytes = await readToEnd(ctx, "spends", start, m.names.spends!.etag);
  const decoded = decodeSpendChunks(bytes, chunk);
  let count = held - wallet.spends.first;
  const s = wallet.spends;
  for (const c of decoded) {
    const skip = Math.max(0, held - c.first);
    if (skip >= c.count) continue;
    const words = new Uint32Array(c.count - skip);
    for (let i = skip; i < c.count; i++) {
      const at = i * 4;
      words[i - skip] = (c.prefixes[at]! | (c.prefixes[at + 1]! << 8) | (c.prefixes[at + 2]! << 16) | (c.prefixes[at + 3]! << 24)) >>> 0;
    }
    s.prefixes = grow(s.prefixes, count, words);
    s.declaredTimes = grow(s.declaredTimes, count, c.declaredTimes.slice(skip));
    s.positions = grow(s.positions, count, c.positions.slice(skip));
    s.fees.length = count;
    s.fees.push(...c.fees.slice(skip));
    count += c.count - skip;
  }
  if (wallet.spendsHeld !== entries) throw new Error(`file/spends gave ${wallet.spendsHeld} entries where the manifest names ${entries}`);
}

/** `file/<name>` from byte `start` to its end, in ranges of the route's limit, each with the same `If-Match`. */
async function readToEnd(ctx: SyncContext, name: string, start: number, etag: string): Promise<Uint8Array> {
  return ctx.client.fileFrom(name, start, etag);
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
