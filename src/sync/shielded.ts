/**
 * The shielded half's one path for an incremental update against `mod-shielded`, as the client documents give it;
 * a sync is the same path with its calls forced (the wallet user's request):
 *
 * 1. a wallet with no genesis yet (its first sync) reads the latest manifest first: its genesis is part of each file's
 *    `etag` (and its date map gives a wallet with a start date where each file starts);
 * 2. `file/commitments`, `file/nullifiers` and the group roots `file/paths` by their tails, at the same time, from the
 *    bytes held (`Range: bytes=<held>-`, no `If-Match`); each copy held from byte 0 checked against the `ETag` of the
 *    answer that reached the file's end;
 * 3. the scan of the new commitment entries on the device: every match is a candidate;
 * 4. only for a sync, a candidate to read whose delay has passed (something to read privately), or files to put in
 *    step with the topic: the
 *    latest manifest (the first one again while it is fresh), and the files brought to its counts by closed ranges; a
 *    manifest behind the files limits what is read at its height to its counts;
 * 5. only for a sync or a candidate to read whose delay has passed: the masks of every block served of `commitments` and `paths` at the
 *    manifest's height (a returning wallet: the blocks `changesSince` lists), the candidates' read records in a padded
 *    call to `commitments` (each settled by decrypting the coin and recomputing its commitment), and one padded call
 *    to `paths` for the groups of the coins it holds no record of a full group for (in the sync a spend runs for its
 *    paths, as many calls as those groups take), each path checked against the manifest's root;
 * 6. the spends: every coin's nullifier compared with the nullifier file's new entries, with no request.
 *
 * Where a coin was spent (`nullifiers`' table) is read on demand, after the sync (`readSpendPlaces`).
 */

import { equalBytes, fromHex } from "../lib/bytes.js";
import type { FileEtagContext } from "../lib/etag.js";
import {
  changesSince,
  COMMITMENT_ENTRY_BYTES,
  decodeDateMap,
  GROUP_SIZE,
  groupsOf,
  type Manifest,
  type MaskPart,
  masksToDownload,
  merklePath,
  NODE_BYTES,
  NULLIFIER_ENTRY_BYTES,
  nullifierMatches,
  nullifierReadMasks,
  pathOf,
  READ_RECORD_BYTES,
  requestsPerTable,
  servesTable,
  settleNullifier,
  type TreeId,
  UpperMemo,
} from "../lib/umbradb.js";
import { describeCalls, downloadMasks, type MaskStore, readRecords } from "../pir/reader.js";
import { saveUnder, type Storage } from "../storage/storage.js";
import { etagOfBytes } from "../lib/etag.js";
import { ServerError } from "../net/http.js";
import { checkGenesis, due, kernelTreeHash, manifestOfHeight, type ModuleUpdate, Restart, startPointer, type SyncContext, type UpdateHow, withRestarts } from "./common.js";
import { checkAgainst, EtagMismatch, type FileTask, type FilesRead, readFile, readFiles } from "./files.js";
import { settleOutput } from "./shielded-crypto.js";

/** A candidate of the scan not settled yet: its tree position and its 36-byte entry. */
export interface ShieldedCandidate {
  readonly position: number;
  readonly entry: Uint8Array;
  /** Syncs whose read did not settle it. */
  tries: number;
}

/** A coin of the wallet. */
export interface ShieldedCoin {
  readonly position: number;
  readonly commitment: string;
  readonly nonce: string;
  readonly type: string;
  readonly value: bigint;
  readonly nullifier: string;
  /** The height of the sync that settled it. */
  readonly foundAt: number;
  /** The entries of `file/nullifiers` whose 7 bytes are its nullifier's: any makes the coin spent. */
  spentEntries: number[];
  /** Where it was spent, once read from the nullifier table; `none` when every matching entry was another's. */
  spend?: { readonly height: number; readonly transactionIndex: number; readonly entry: number } | "none";
  /** The height of the manifest whose root its path was last assembled against. */
  pathHeight?: number;
  /** The hash of a transaction this wallet sent that spends it, until a sync sees the spend. */
  sentIn?: string;
}

/** A coin's group as read by PIR: its 8,192-byte record, and whether the group was full at the read. */
export interface GroupRecord {
  readonly record: Uint8Array;
  readonly full: boolean;
  readonly height: number;
}

interface ShieldedState {
  genesis: string;
  /** The manifest of the last sync: the wallet's copy. */
  manifest: Manifest | null;
  /** The first entry held of `commitments` and of `nullifiers`: 0, or the date's pointer. */
  start: [number, number];
  /** Entries of `commitments` scanned, from the file's start. */
  scanned: number;
  candidates: ShieldedCandidate[];
  coins: ShieldedCoin[];
  /** The height at which the oldest thing still to read privately (a candidate not read yet) was found. */
  foundAt?: number | undefined;
  /** The height every file was read as of at the last update: they are all of one height. */
  filesHeight?: number | undefined;
}

const emptyState = (): ShieldedState => ({ genesis: "", manifest: null, start: [0, 0], scanned: 0, candidates: [], coins: [] });

/** What the shielded half holds in memory, as `ShieldedWallet.snapshot` takes it. */
export interface ShieldedSnapshot {
  readonly state: ShieldedState;
  readonly commitments: Uint8Array;
  readonly nullifiers: Uint8Array;
  readonly roots: Uint8Array;
  readonly masks: MaskStore;
  readonly groups: Map<number, GroupRecord>;
  readonly recompare: boolean;
  readonly served: ReadonlySet<string> | undefined;
  readonly dropStored: boolean;
}

export const isSpent = (coin: ShieldedCoin): boolean => coin.spentEntries.length > 0 && coin.spend !== "none";

/** What a sync did, for the page. */
export interface ShieldedSummary {
  readonly height: number;
  readonly blockTime: string;
  readonly entries: number;
  readonly nullifiers: number;
  readonly newEntries: number;
  readonly newCandidates: number;
  readonly settled: number;
  readonly dropped: number;
  readonly pending: number;
  readonly first: boolean;
  /** Whether it read the masks and sent its calls: always at a sync; at an update, when something was to read privately. */
  readonly calls: boolean;
}

/** The wallet's shielded half: what it holds, kept in the platform's storage between sessions. */
export class ShieldedWallet {
  state: ShieldedState = emptyState();
  /** `file/commitments` from entry `start[0]`. */
  commitments: Uint8Array = new Uint8Array(0);
  /** `file/nullifiers` from entry `start[1]`. */
  nullifiers: Uint8Array = new Uint8Array(0);
  /** `file/paths`: the full groups' roots. */
  roots: Uint8Array = new Uint8Array(0);
  masks: MaskStore = new Map();
  /** The group records read, by group. */
  groups = new Map<number, GroupRecord>();
  /** Set when the nullifier file was read again from its start: the sync compares every coin with all of it. */
  recompare = false;
  /** The names the latest manifest read served (in memory): the tail reads read only those. */
  served: ReadonlySet<string> | undefined;
  #memo: UpperMemo | undefined;
  /** Set by `reset`: what is stored is of another chain, and the next save deletes it, in the save's one change. */
  #dropStored = false;

  constructor(
    readonly storage: Storage,
    readonly prefix: string,
  ) {}

  get commitmentsHeld(): number {
    return this.state.start[0] + this.commitments.length / COMMITMENT_ENTRY_BYTES;
  }

  get nullifiersHeld(): number {
    return this.state.start[1] + this.nullifiers.length / NULLIFIER_ENTRY_BYTES;
  }

  get rootsHeld(): number {
    return this.roots.length / NODE_BYTES;
  }

  get tree(): TreeId {
    return { name: `${this.state.genesis}/zswap-commitments` };
  }

  get memo(): UpperMemo {
    this.#memo ??= new UpperMemo(this.tree);
    return this.#memo;
  }

  async load(): Promise<void> {
    const state = await this.storage.get<ShieldedState>(`${this.prefix}/state`);
    if (state === undefined) return;
    this.state = state;
    this.commitments = (await this.storage.get<Uint8Array>(`${this.prefix}/commitments`)) ?? new Uint8Array(0);
    this.nullifiers = (await this.storage.get<Uint8Array>(`${this.prefix}/nullifiers`)) ?? new Uint8Array(0);
    this.roots = (await this.storage.get<Uint8Array>(`${this.prefix}/roots`)) ?? new Uint8Array(0);
    this.masks = (await this.storage.get<MaskStore>(`${this.prefix}/masks`)) ?? new Map();
    this.groups = (await this.storage.get<Map<number, GroupRecord>>(`${this.prefix}/groups`)) ?? new Map();
  }

  /** Every value in one change of the store: a save that fails leaves what was stored as it was. */
  async save(): Promise<void> {
    await this.#write({ commitments: this.commitments, nullifiers: this.nullifiers, roots: this.roots, masks: this.masks, groups: this.groups, state: this.state });
  }

  /** The files and the scan's findings, without the rest: what the topic's messages and tail reads change. */
  async saveFiles(): Promise<void> {
    await this.#write({ commitments: this.commitments, nullifiers: this.nullifiers, roots: this.roots, ...(this.state.manifest === null ? {} : { state: this.state }) });
  }

  async #write(values: Readonly<Record<string, unknown>>): Promise<void> {
    await saveUnder(this.storage, this.prefix, values, this.#dropStored);
    this.#dropStored = false;
  }

  /**
   * Drops everything held in memory: a new chain. What is stored stays until the next save, which deletes it in its
   * one change: an update that fails after this puts memory back (`restore`), and storage never left what it held.
   */
  async reset(): Promise<void> {
    this.state = emptyState();
    this.commitments = new Uint8Array(0);
    this.nullifiers = new Uint8Array(0);
    this.roots = new Uint8Array(0);
    this.masks = new Map();
    this.groups = new Map();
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
   * and of the two maps, and the files' arrays as they are (an update replaces them, and never changes one in place).
   */
  snapshot(): ShieldedSnapshot {
    return {
      state: structuredClone(this.state),
      commitments: this.commitments,
      nullifiers: this.nullifiers,
      roots: this.roots,
      masks: new Map(this.masks),
      groups: new Map(this.groups),
      recompare: this.recompare,
      served: this.served,
      dropStored: this.#dropStored,
    };
  }

  /** Puts back what `snapshot` took. The tree memo stays: it keeps only nodes of full groups, which never change. */
  restore(held: ShieldedSnapshot): void {
    if (held.state.genesis !== this.state.genesis) this.#memo = undefined;
    this.state = held.state;
    this.commitments = held.commitments;
    this.nullifiers = held.nullifiers;
    this.roots = held.roots;
    this.masks = held.masks;
    this.groups = held.groups;
    this.recompare = held.recompare;
    this.served = held.served;
    this.#dropStored = held.dropStored;
  }

  /** The unspent balance of each token type, in base units. */
  balances(): Map<string, bigint> {
    const out = new Map<string, bigint>();
    for (const coin of this.state.coins) if (!isSpent(coin)) out.set(coin.type, (out.get(coin.type) ?? 0n) + coin.value);
    return out;
  }
}

/** The shielded half's one path for an update, or a sync with `SYNC`: again from the start after a new chain. */
export function updateShielded(ctx: SyncContext, wallet: ShieldedWallet, how: UpdateHow): Promise<ModuleUpdate<ShieldedSummary>> {
  return withRestarts(
    () => wallet.reset(),
    () => updateOnce(ctx, wallet, how),
    ctx.log,
    how.target,
  );
}

const MODULE = "mod-shielded";

/** The `etag` context of a file of the wallet's chain. */
const etagContext = (wallet: ShieldedWallet, name: string): FileEtagContext => ({ genesis: wallet.state.genesis, era: 0, module: MODULE, name });

/** The manifest of the target height T, as phase `shielded · manifest`, asked again while the server has not reached T. */
function manifestOfT(ctx: SyncContext, wallet: ShieldedWallet, target: number): Promise<Manifest> {
  return ctx.meter.phase("shielded · manifest", async (note) => {
    const manifest = await manifestOfHeight(ctx, target, note, wallet.state.genesis === "" ? undefined : wallet.state.genesis);
    checkManifest(ctx, wallet, manifest);
    note(`height ${manifest.height}`);
    return manifest;
  });
}

function checkManifest(ctx: SyncContext, wallet: ShieldedWallet, manifest: Manifest): void {
  checkGenesis(manifest, ctx.options.expectedGenesis);
  if (wallet.state.genesis !== "" && manifest.genesis !== wallet.state.genesis) throw new Restart("genesis", "the server's genesis is not the copy's");
  for (const name of ["commitments", "nullifiers"]) {
    if (manifest.names[name] === undefined) throw new Error(`the server's mod-shielded serves no ${name}: nothing to sync`);
  }
  wallet.state.genesis = manifest.genesis;
  wallet.served = new Set(Object.keys(manifest.names));
}

/** Whether the server serves `name`, as the latest manifest read (or the last sync's) says; before any, it is read. */
const serves = (wallet: ShieldedWallet, name: string): boolean => (wallet.served ?? new Set(Object.keys(wallet.state.manifest?.names ?? { [name]: 0 }))).has(name);

/**
 * The three files at the same time, each's missing bytes as of the target height T. A copy held from byte 0 is checked
 * against T's `ETag` (from the update's manifest when the wallet has no genesis yet). A server that serves no group
 * roots (`paths`, a `404`) is read without them.
 */
function readShieldedFiles(ctx: SyncContext, wallet: ShieldedWallet, target: number, onWait: (text: string) => void): Promise<FilesRead> {
  const file = (name: string, align: number, offset: () => number, get: () => Uint8Array, set: (bytes: Uint8Array) => void, optional = false): FileTask => {
    const run = async (held: Uint8Array) => {
      try {
        const read = await readFile(ctx, { name, bytes: held, offset: offset(), align }, etagContext(wallet, name), target, onWait);
        set(read.bytes);
        return read;
      } catch (error) {
        if (optional && error instanceof ServerError && error.status === 404) return 0;
        throw error;
      }
    };
    return {
      name,
      read: () => run(get()),
      again: async () => {
        // The file read again from where the copy begins: what was scanned or compared of it is done again.
        const read = await run(new Uint8Array(0));
        if (name === "commitments") wallet.state.scanned = wallet.state.start[0];
        if (name === "nullifiers") wallet.recompare = true;
        return read;
      },
    };
  };
  const tasks = [
    file("commitments", COMMITMENT_ENTRY_BYTES, () => wallet.state.start[0] * COMMITMENT_ENTRY_BYTES, () => wallet.commitments, (b) => (wallet.commitments = b)),
    file("nullifiers", NULLIFIER_ENTRY_BYTES, () => wallet.state.start[1] * NULLIFIER_ENTRY_BYTES, () => wallet.nullifiers, (b) => (wallet.nullifiers = b)),
    ...(serves(wallet, "paths") ? [file("paths", NODE_BYTES, () => 0, () => wallet.roots, (b) => (wallet.roots = b), true)] : []),
  ];
  return readFiles(ctx, tasks, (m) => checkManifest(ctx, wallet, m), target);
}

function filesNote(wallet: ShieldedWallet, before: { commitments: number; nullifiers: number; roots: number }, read: FilesRead): string {
  return (
    `commitments ${before.commitments} → ${wallet.commitmentsHeld}, nullifiers ${before.nullifiers} → ${wallet.nullifiersHeld}, group roots ${before.roots} → ${wallet.rootsHeld}; ` +
    `etag checked: ${read.checked.join(", ") || "none"}` +
    (read.again.length > 0 ? `; read again from the start: ${read.again.join(", ")}` : "")
  );
}

const held = (wallet: ShieldedWallet) => ({ commitments: wallet.commitmentsHeld, nullifiers: wallet.nullifiersHeld, roots: wallet.rootsHeld });

/** The scan of the commitment entries not scanned yet, on the device: every match a candidate. Returns how many. */
function scanPhase(ctx: SyncContext, wallet: ShieldedWallet): Promise<number> {
  const { platform, keys } = ctx;
  return ctx.meter.phase("shielded · scan", async (note) => {
    const from = (wallet.state.scanned - wallet.state.start[0]) * COMMITMENT_ENTRY_BYTES;
    const entries = wallet.commitments.subarray(from);
    const hits = await platform.scan(entries, keys.scanSecret, (done, total) => note(`${done.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} entries`));
    const candidates: ShieldedCandidate[] = [];
    for (const hit of hits) {
      const entry = entries.slice(hit * COMMITMENT_ENTRY_BYTES, (hit + 1) * COMMITMENT_ENTRY_BYTES);
      // Whatever scanned (the CPU's threads, the GPU), the CPU kernel confirms each match; and a match counts only
      // for a point the ledger accepts: in the prime-order subgroup, not the identity.
      if (platform.kernel.scan(entry, keys.scanSecret).length !== 1) continue;
      if (platform.kernel.pads(entry.subarray(0, 32), keys.scanSecret) === null) continue;
      candidates.push({ position: wallet.state.scanned + hit, entry, tries: 0 });
    }
    const count = entries.length / COMMITMENT_ENTRY_BYTES;
    wallet.state.scanned += count;
    const known = new Set([...wallet.state.candidates.map((c) => c.position), ...wallet.state.coins.map((c) => c.position)]);
    const added = candidates.filter((c) => !known.has(c.position));
    wallet.state.candidates.push(...added);
    note(`${count} entries by ${platform.scannerName}: ${candidates.length} candidate${candidates.length === 1 ? "" : "s"}`);
    return added.length;
  });
}

/**
 * What the shielded half can settle only by a call: a candidate of the scan (of range reads or a topic message) not
 * read by a call yet, below the manifest's count when one is given. A candidate a call read and did not settle is read
 * again inside the next call, which it does not start; a coin spent shows from the nullifier file, with no call.
 */
export function toReadPrivately(wallet: ShieldedWallet, m?: Manifest): string[] {
  const below = wallet.state.candidates.filter((c) => c.tries === 0 && (m === undefined || c.position < m.names.commitments!.entries!));
  return below.length === 0 ? [] : [`${below.length} candidate${below.length === 1 ? "" : "s"}`];
}

/**
 * Notes the height at which something to read privately was found: the oldest such height is kept until a call reads
 * it (one read takes everything pending), and cleared when nothing is pending.
 */
export function markFound(wallet: ShieldedWallet, height: number | undefined): void {
  if (toReadPrivately(wallet).length === 0) wallet.state.foundAt = undefined;
  else if (wallet.state.foundAt === undefined && height !== undefined) wallet.state.foundAt = height;
}

/** The coins' nullifiers against the nullifier file's entries from `from` (every entry for a coin of `fresh`), with no request. */
function spendsPhase(ctx: SyncContext, wallet: ShieldedWallet, from: number, fresh: ReadonlySet<ShieldedCoin>): Promise<void> {
  return ctx.meter.phase("shielded · spends", async (note) => {
    let spent = 0;
    // After the file was read again from its start, every coin is compared with the whole file.
    const since = wallet.recompare ? wallet.state.start[1] : Math.min(from, wallet.nullifiersHeld);
    const newRange = wallet.nullifiers.subarray((since - wallet.state.start[1]) * NULLIFIER_ENTRY_BYTES);
    for (const coin of wallet.state.coins) {
      const nullifier = fromHex(coin.nullifier, 32);
      // A coin settled by this update's call is compared with the whole file held; the others with the entries read since.
      const matches = fresh.has(coin) ? nullifierMatches(wallet.nullifiers, nullifier, wallet.state.start[1]) : nullifierMatches(newRange, nullifier, since);
      const added = matches.filter((p) => !coin.spentEntries.includes(p));
      if (added.length === 0) continue;
      if (coin.spentEntries.length === 0) spent++;
      coin.spentEntries.push(...added);
      // A new matching entry puts the question of where it was spent again.
      if (coin.spend === "none") delete coin.spend;
    }
    wallet.recompare = false;
    note(`${wallet.nullifiersHeld - from} new entries; ${spent} coin${spent === 1 ? "" : "s"} newly spent`);
  });
}

async function updateOnce(ctx: SyncContext, wallet: ShieldedWallet, how: UpdateHow): Promise<ModuleUpdate<ShieldedSummary>> {
  const { platform, client, meter, keys, options } = ctx;
  const copy = wallet.state.manifest;
  const first = copy === null;
  const target = how.target;
  const waiting = (note: (text: string) => void) => (text: string) => note(text);

  // A wallet with a start date, at its first sync: the date map, read whole as of T, gives where each file starts. It
  // is checked once a manifest gave the genesis (its answer's ETag is kept until then).
  let dateMap: { bytes: Uint8Array; etag: string | undefined } | undefined;
  if (first && options.startDate !== undefined && serves(wallet, "date-map") && wallet.commitments.length === 0 && wallet.nullifiers.length === 0 && wallet.state.scanned === 0) {
    await meter.phase("shielded · date map", async (note) => {
      const read = await readFile(ctx, { name: "date-map", bytes: new Uint8Array(0), offset: 0, align: 1 }, etagContext(wallet, "date-map"), target, waiting(note));
      if (!read.checked) dateMap = { bytes: read.bytes, etag: read.etag };
      const map = decodeDateMap(read.bytes);
      const [commitments, nullifiers] = startPointer(map, options.startDate!, options.stepBackDays);
      wallet.state.start = [commitments, nullifiers];
      wallet.state.scanned = commitments;
      note(`${map.pointers.length} days${read.checked ? ", etag checked" : ""}; start at commitments ${commitments}, nullifiers ${nullifiers}`);
    });
  }

  // (1) Every file's missing bytes as of T, at the same time; (2) the scan of them. A topic message in step was both
  // already, at its height T: it is not read again.
  wallet.recompare = false;
  const nullifiersBefore = wallet.nullifiersHeld;
  const scannedBefore = wallet.state.scanned;
  const before = held(wallet);
  let found = 0;
  if (how.tails) {
    await meter.phase("shielded · files", async (note) => {
      const read = await readShieldedFiles(ctx, wallet, target, waiting(note));
      note(`as of height ${target}: ${filesNote(wallet, before, read)}`);
    });
    found = await scanPhase(ctx, wallet);
  }
  wallet.state.filesHeight = target;
  // What was found is read after the delay, counted in heights: T is the wallet's block clock.
  markFound(wallet, target);
  const isDue = due(wallet.state.foundAt, target, how.delay);

  // Nothing due to read privately, or the private read of this run already made at an earlier target height: no
  // manifest, no masks, no call. The spends show from the file. A wallet with no genesis yet reads the manifest all the
  // same: its files' etags need it.
  if ((!how.privateRead || (!how.sync && !isDue)) && wallet.state.genesis !== "") {
    await spendsPhase(ctx, wallet, nullifiersBefore, new Set());
    await meter.phase("shielded · save", () => wallet.saveFiles());
    return { summary: undefined, filesAt: target, reasons: [], height: target };
  }

  // A topic message carries no group roots: those held are brought to T before they are checked.
  if (!how.tails && serves(wallet, "paths")) {
    await meter.phase("shielded · group roots", async (note) => {
      const before = wallet.rootsHeld;
      try {
        const read = await readFile(ctx, { name: "paths", bytes: wallet.roots, offset: 0, align: NODE_BYTES }, etagContext(wallet, "paths"), target, waiting(note));
        wallet.roots = read.bytes;
        note(`as of height ${target}: group roots ${before} → ${wallet.rootsHeld}`);
      } catch (error) {
        // A server that serves no group roots (a `404`) is read without them, as a read of every file is.
        if (!(error instanceof ServerError && error.status === 404)) throw error;
        note("the server serves no group roots");
      }
    });
  }

  // (3) The manifest of T, which the files are at, each file held from byte 0 checked against its etag.
  const manifest = await manifestOfT(ctx, wallet, target);
  await meter.phase("shielded · check", async (note) => {
    const context = (name: string) => etagContext(wallet, name);
    const checked = await checkAgainst(manifest, context, {
      commitments: wallet.state.start[0] === 0 ? wallet.commitments : undefined,
      nullifiers: wallet.state.start[1] === 0 ? wallet.nullifiers : undefined,
      paths: manifest.names.paths === undefined ? undefined : wallet.roots,
    });
    if (dateMap !== undefined) {
      const mine = await etagOfBytes(context("date-map"), dateMap.bytes);
      if (mine !== dateMap.etag) throw new EtagMismatch("date-map", mine, dateMap.etag, target);
      checked.push("date-map");
    }
    note(`the files as of height ${target} against its etags: ${checked.join(", ")}`);
  });
  // (4) The masks and the calls at T: at a sync, or when something found is due.
  const reasons = toReadPrivately(wallet, manifest);
  const calls = how.privateRead && (how.sync || (isDue && reasons.length > 0));
  let settled = 0;
  let dropped = 0;
  const newCoins: ShieldedCoin[] = [];

  // The masks of the names whose masks a wallet keeps current at a sync: `commitments` and `paths`.
  if (calls) {
  await meter.phase("shielded · masks", async (note) => {
    const parts = masksToRead(copy, manifest, wallet);
    await downloadMasks(client, manifest, parts, wallet.masks);
    note(`${parts.length} block${parts.length === 1 ? "" : "s"} at height ${manifest.height}`);
  });

  // The candidates' records, in the call to `commitments`; a candidate past the manifest's count waits.
  await meter.phase("shielded · read coins", async (note) => {
    const entries = manifest.names.commitments!.entries!;
    const pending = wallet.state.candidates.filter((c) => c.position < entries);
    const read = await readRecords(
      platform,
      client,
      manifest,
      wallet.masks,
      "commitments",
      pending.map((c) => c.position),
      READ_RECORD_BYTES,
      { padding: options.padding, maxCalls: options.maxCalls },
    );
    const left: ShieldedCandidate[] = wallet.state.candidates.filter((c) => c.position >= entries);
    for (const candidate of pending) {
      const record = read.records.get(candidate.position);
      if (record === undefined) {
        left.push(candidate);
        continue;
      }
      const result = settleOutput(platform.ledger, platform.kernel, candidate.entry, record, keys);
      if ("reason" in result) {
        // Another's entry, or wrong cells: read again only inside the next syncs' own calls, then dropped.
        candidate.tries++;
        if (candidate.tries < 3) left.push(candidate);
        else dropped++;
        continue;
      }
      const coin: ShieldedCoin = {
        position: candidate.position,
        commitment: result.commitment,
        ...result.coin,
        nullifier: platform.ledger.coinNullifier(result.coin, keys.zswap.coinSecretKey),
        foundAt: manifest.height,
        spentEntries: [],
      };
      newCoins.push(coin);
      settled++;
    }
    wallet.state.candidates = left.sort((a, b) => a.position - b.position);
    wallet.state.coins.push(...newCoins);
    wallet.state.coins.sort((a, b) => a.position - b.position);
    note(
      `${describeCalls(read)}, ${read.rows} of its rows the wallet's: ${settled} coin${settled === 1 ? "" : "s"} settled, ${left.length} left for the next sync`,
    );
  });

  }

  // The spends, from the nullifier file alone.
  await spendsPhase(ctx, wallet, nullifiersBefore, new Set(newCoins));

  // The paths: one padded call on the wallet's schedule, then every held path assembled against this height's root.
  if (calls && manifest.names.paths !== undefined && servesTable(manifest, "paths")) {
    await meter.phase("shielded · paths", async (note) => {
      const hash = kernelTreeHash(platform.kernel);
      const shape = groupsOf(manifest, "paths");
      const size = shape.treeSize;
      const roots = { size, closedRoots: wallet.roots, openRoot: fromHex(manifest.names.paths!.openRoot!, 32) };
      const expectedRoot = fromHex(manifest.names.paths!.root!, 32);
      const unspent = wallet.state.coins.filter((c) => !isSpent(c) && c.position < size);
      let read = 0;
      let sent = { calls: 0, requests: 0 };
      if (options.readShieldedPaths || how.allPaths === true) {
        // The groups the wallet holds no full record of, as many as one call carries; the rest wait for the next read.
        // In a spend's sync (`allPaths`), every one of them, in as many calls as they take.
        const room = how.allPaths === true ? Number.POSITIVE_INFINITY : requestsPerTable(manifest.profile, manifest.names.paths!.tables!);
        const taken = new Map<number, Set<number>>();
        const wanted: number[] = [];
        for (const coin of unspent) {
          const place = pathOf(manifest, "paths", coin.position);
          if (wallet.groups.get(place.group)?.full === true || wanted.includes(place.group)) continue;
          const rows = taken.get(place.place.table) ?? new Set<number>();
          if (!rows.has(place.place.row) && rows.size >= room) continue;
          rows.add(place.place.row);
          taken.set(place.place.table, rows);
          wanted.push(place.group);
        }
        const result = await readRecords(platform, client, manifest, wallet.masks, "paths", wanted, GROUP_SIZE * NODE_BYTES, {
          padding: options.padding,
          maxCalls: how.allPaths === true ? Number.POSITIVE_INFINITY : 1,
        });
        sent = result;
        for (const [group, record] of result.records) {
          const open = shape.openGroup === group;
          // Kept only once a coin's path through it leads to the manifest's root (below).
          wallet.groups.set(group, { record, full: !open, height: manifest.height });
          read++;
        }
      }
      let assembled = 0;
      let failed = 0;
      for (const coin of unspent) {
        const group = Math.floor(coin.position / GROUP_SIZE);
        const held = wallet.groups.get(group);
        // A group read while filling leads only to the root of the height it was read at.
        if (held === undefined || (!held.full && held.height !== manifest.height)) continue;
        try {
          const slot = coin.position % GROUP_SIZE;
          if (!equalBytes(held.record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES), fromHex(coin.commitment, 32))) {
            throw new Error("the group's slot does not hold the coin's commitment");
          }
          merklePath(hash, roots, coin.position, held.record, { expectedRoot, memo: wallet.memo, tree: wallet.tree });
          coin.pathHeight = manifest.height;
          assembled++;
        } catch (error) {
          // Wrong cells or roots: the record is not kept, and the next scheduled read reads the group again.
          failed++;
          if (held.height === manifest.height) wallet.groups.delete(group);
          ctx.log(`shielded path of position ${coin.position}: ${(error as Error).message}`);
        }
      }
      note(
        `${describeCalls(sent)} reading ${read} group${read === 1 ? "" : "s"}; ${assembled} path${assembled === 1 ? "" : "s"} lead to the root of height ${manifest.height}` +
          (failed > 0 ? `; ${failed} failed their check` : ""),
      );
    });
  }

  // The manifest whose masks the wallet holds is the copy a later sync's `changesSince` starts from: kept only when
  // this update read the masks.
  if (calls) {
    // Everything pending was read: what is still pending (past the manifest's count) keeps the height it was found at.
    if (toReadPrivately(wallet).length === 0) wallet.state.foundAt = undefined;
    wallet.state.manifest = manifest;
    await meter.phase("shielded · save", () => wallet.save());
  } else await meter.phase("shielded · save", () => wallet.saveFiles());
  return {
    summary: {
      height: manifest.height,
      blockTime: manifest.blockTime,
      entries: manifest.names.commitments!.entries!,
      nullifiers: manifest.names.nullifiers!.entries!,
      newEntries: wallet.state.scanned - scannedBefore,
      newCandidates: found,
      settled,
      dropped,
      pending: wallet.state.candidates.length,
      first,
      calls,
    },
    filesAt: target,
    reasons: calls ? reasons : [],
    height: target,
  };
}

/** The masks a sync downloads: every block served at a first sync; after it, the blocks `changesSince` lists. */
function masksToRead(copy: Manifest | null, now: Manifest, wallet: ShieldedWallet): MaskPart[] {
  if (copy === null || wallet.masks.size === 0) return masksToDownload(now);
  const changes = changesSince(copy, now);
  if (changes.restart !== undefined) throw new Restart(changes.restart, `a new ${changes.restart}`);
  for (const name of changes.dropped) for (const key of [...wallet.masks.keys()]) if (key.startsWith(`${name}/`)) wallet.masks.delete(key);
  // The nullifier table's masks are never kept: `changesSince` lists none of them.
  return changes.names.flatMap((n) => n.masks);
}

/** Where each spent coin was spent, read on demand from the nullifier table. */
export interface SpendPlacesResult {
  readonly height: number;
  readonly coins: number;
  readonly settled: number;
  readonly notSpent: number;
  readonly unread: number;
}

/**
 * Reads where the wallet's spent coins were spent: the masks of every block served of the nullifier table at the
 * latest height, then the records at every position a coin's nullifier matched, in one call (its rows alone for one
 * coin, the sync's padding for several). A call to this table shows the server that the wallet holds a coin the
 * file shows spent, so it is made only when asked for.
 */
export async function readSpendPlaces(ctx: SyncContext, wallet: ShieldedWallet): Promise<SpendPlacesResult> {
  const { platform, client, meter } = ctx;
  const coins = wallet.state.coins.filter((c) => c.spentEntries.length > 0 && c.spend === undefined);
  const m = await meter.phase("history · manifest", () => client.latestManifest());
  checkGenesis(m, wallet.state.genesis);
  if (!servesTable(m, "nullifiers")) throw new Error("the server serves no nullifier table at this height");
  const masks: MaskStore = new Map();
  await meter.phase("history · masks", async (note) => {
    const parts = nullifierReadMasks(m);
    await downloadMasks(client, m, parts, masks);
    note(`${parts.length} block${parts.length === 1 ? "" : "s"} of the nullifier table, dropped after the read`);
  });
  let settled = 0;
  let notSpent = 0;
  let unread = 0;
  await meter.phase("history · read spends", async (note) => {
    const positions = [...new Set(coins.flatMap((c) => c.spentEntries))].filter((p) => p < m.names.nullifiers!.entries!);
    // One coin's record: its rows alone, as the documents recommend for one record; several coins': the sync's padding.
    const padding = coins.length <= 1 ? "none" : ctx.options.padding;
    if (positions.length === 0) {
      note("nothing to read");
      return;
    }
    // The table's cells hold 34 bytes a record, the last one zero: reading 34 lets `settleNullifier` tell cells that are no record.
    const read = await readRecords(platform, client, m, masks, "nullifiers", positions, 34, { padding, maxCalls: ctx.options.maxCalls });
    for (const coin of coins) {
      const records = coin.spentEntries.flatMap((position) => {
        const record = read.records.get(position);
        return record === undefined ? [] : [{ position, record }];
      });
      let gaveBack = records.length < coin.spentEntries.length;
      try {
        const spend = settleNullifier(fromHex(coin.nullifier, 32), records, () => {
          gaveBack = true;
        });
        if (spend !== undefined) {
          coin.spend = { height: spend.height, transactionIndex: spend.transactionIndex, entry: spend.position };
          settled++;
        } else if (gaveBack) unread++;
        else {
          coin.spend = "none";
          notSpent++;
        }
      } catch {
        // Two records completing one nullifier: a wrong answer. The coin stays as the file shows it.
        unread++;
      }
    }
    note(
      `${describeCalls(read)} for ${positions.length} position${positions.length === 1 ? "" : "s"}: ${settled} placed, ${notSpent} not spent after all, ${unread} left as the file shows them`,
    );
  });
  await wallet.save();
  return { height: m.height, coins: coins.length, settled, notSpent, unread };
}
