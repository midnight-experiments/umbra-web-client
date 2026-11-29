/**
 * Shielded sync against `mod-shielded`, as the client documents give it:
 *
 * 1. the latest manifest, its genesis checked;
 * 2. `file/commitments`, `file/nullifiers` and the group roots `file/paths` from the counts held (or, at a first sync
 *    with a start date, from the date map's pointer after the step back), by byte range with `If-Match`;
 * 3. the scan of the new commitment entries on the device: every match is a candidate;
 * 4. the masks of every block served of `commitments` and `paths` at the manifest's height (a returning wallet: the
 *    blocks `changesSince` lists);
 * 5. the candidates' read records in a full padded call to `commitments`, each settled by decrypting the coin and
 *    recomputing its commitment;
 * 6. the spends: every coin's nullifier compared with the nullifier file, with no request;
 * 7. on the wallet's schedule (every sync, whatever it found): one padded call to `paths` for the groups of the coins
 *    it holds no record of a full group for; each path checked against the manifest's root. A coin whose group was
 *    read full has its path assembled again at every later height from public data, with no call.
 *
 * Where a coin was spent (`nullifiers`' table) is read on demand, after the sync (`readSpendPlaces`).
 */

import { equalBytes, fromHex, sha256Hex } from "../lib/bytes.js";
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
import type { Storage } from "../storage/storage.js";
import { appended, checkGenesis, kernelTreeHash, Restart, startPointer, type SyncContext, withCurrentManifest, withRestarts } from "./common.js";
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
}

/** How long after a manifest was read the wallet still starts its calls at that manifest's height. */
const MANIFEST_FRESH_MS = 45_000;

const emptyState = (): ShieldedState => ({ genesis: "", manifest: null, start: [0, 0], scanned: 0, candidates: [], coins: [] });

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
  #memo: UpperMemo | undefined;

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

  async save(): Promise<void> {
    await this.storage.set(`${this.prefix}/commitments`, this.commitments);
    await this.storage.set(`${this.prefix}/nullifiers`, this.nullifiers);
    await this.storage.set(`${this.prefix}/roots`, this.roots);
    await this.storage.set(`${this.prefix}/masks`, this.masks);
    await this.storage.set(`${this.prefix}/groups`, this.groups);
    await this.storage.set(`${this.prefix}/state`, this.state);
  }

  /** Drops everything held: a new chain. */
  async reset(): Promise<void> {
    this.state = emptyState();
    this.commitments = new Uint8Array(0);
    this.nullifiers = new Uint8Array(0);
    this.roots = new Uint8Array(0);
    this.masks = new Map();
    this.groups = new Map();
    this.#memo = undefined;
    for (const key of await this.storage.keys(`${this.prefix}/`)) await this.storage.delete(key);
  }

  /** The unspent balance of each token type, in base units. */
  balances(): Map<string, bigint> {
    const out = new Map<string, bigint>();
    for (const coin of this.state.coins) if (!isSpent(coin)) out.set(coin.type, (out.get(coin.type) ?? 0n) + coin.value);
    return out;
  }
}

/** One sync of the wallet's shielded half. */
export function syncShielded(ctx: SyncContext, wallet: ShieldedWallet): Promise<ShieldedSummary> {
  return withRestarts(
    () => wallet.reset(),
    () => syncOnce(ctx, wallet),
    ctx.log,
  );
}

async function syncOnce(ctx: SyncContext, wallet: ShieldedWallet): Promise<ShieldedSummary> {
  const { platform, client, meter, keys, options } = ctx;
  const copy = wallet.state.manifest;
  const first = copy === null;

  let m = await meter.phase("shielded · manifest", async (note) => {
    const manifest = await client.latestManifest();
    checkGenesis(manifest, options.expectedGenesis);
    note(`height ${manifest.height}`);
    return manifest;
  });
  if (!first && copy.genesis !== m.genesis) throw new Restart("genesis", "the server's genesis is not the copy's");
  for (const name of ["commitments", "nullifiers"]) {
    if (m.names[name] === undefined) throw new Error(`the server's mod-shielded serves no ${name}: nothing to sync`);
  }
  wallet.state.genesis = m.genesis;

  // A wallet with a start date, at its first sync: the date map, read whole, gives where each file starts.
  if (first && options.startDate !== undefined && m.names["date-map"] !== undefined && wallet.commitments.length === 0 && wallet.nullifiers.length === 0) {
    await meter.phase("shielded · date map", async (note) => {
      const map = decodeDateMap(await client.fileWhole("date-map", m.names["date-map"]!.etag));
      const [commitments, nullifiers] = startPointer(map, options.startDate!, options.stepBackDays);
      wallet.state.start = [commitments, nullifiers];
      wallet.state.scanned = commitments;
      note(`${map.pointers.length} days; start at commitments ${commitments}, nullifiers ${nullifiers}`);
    });
  }

  // The public files, from the counts held, each range with the manifest's etag.
  const nullifiersBefore = wallet.nullifiersHeld;
  const scannedBefore = wallet.state.scanned;
  let found = 0;
  let readAt = platform.now();
  // The files, then the scan; again while the scan outlasted the manifest. The calls that follow name the manifest's
  // height, which the server answers for about two minutes (its window of 20 heights): after a scan that took longer
  // (a first sync on a slow device), the wallet reads the latest manifest, the files' new entries, and scans those.
  for (let round = 0; ; round++) {
    const heldBefore = wallet.commitmentsHeld;
    const nullifiersHeldBefore = wallet.nullifiersHeld;
    m = await meter.phase("shielded · files", async (note) => {
      const done = await withCurrentManifest(client, m, async (now) => {
        const c = now.names.commitments!;
        wallet.commitments = appended(
          wallet.commitments,
          await client.fileRange("commitments", wallet.commitmentsHeld * COMMITMENT_ENTRY_BYTES, c.entries! * COMMITMENT_ENTRY_BYTES, c.etag, COMMITMENT_ENTRY_BYTES),
        );
        const n = now.names.nullifiers!;
        wallet.nullifiers = appended(
          wallet.nullifiers,
          await client.fileRange("nullifiers", wallet.nullifiersHeld * NULLIFIER_ENTRY_BYTES, n.entries! * NULLIFIER_ENTRY_BYTES, n.etag, NULLIFIER_ENTRY_BYTES),
        );
        if (now.names.paths !== undefined) {
          const full = groupsOf(now, "paths").fullGroups;
          wallet.roots = appended(wallet.roots, await client.fileRange("paths", wallet.rootsHeld * NODE_BYTES, full * NODE_BYTES, now.names.paths.etag, NODE_BYTES));
        }
      });
      // A file held whole hashes to the manifest's etag; a file held from a date's pointer cannot be checked so.
      const checks: string[] = [];
      if (wallet.state.start[0] === 0) checks.push(await etagCheck("commitments", wallet.commitments, done.names.commitments!.etag));
      if (wallet.state.start[1] === 0) checks.push(await etagCheck("nullifiers", wallet.nullifiers, done.names.nullifiers!.etag));
      if (done.names.paths !== undefined) checks.push(await etagCheck("paths", wallet.roots, done.names.paths.etag));
      note(
        `commitments ${heldBefore} → ${wallet.commitmentsHeld}, nullifiers ${nullifiersHeldBefore} → ${wallet.nullifiersHeld}, group roots ${wallet.rootsHeld}; etag checked: ${checks.join(", ") || "none (files held from a date)"}`,
      );
      return done;
    });

    // The scan, on the device.
    found += await meter.phase("shielded · scan", async (note) => {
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
      wallet.state.candidates.push(...candidates.filter((c) => !known.has(c.position)));
      note(`${count} entries by ${platform.scannerName}: ${candidates.length} candidate${candidates.length === 1 ? "" : "s"}`);
      return candidates.length;
    });
    if (platform.now() - readAt < MANIFEST_FRESH_MS || round >= 4) break;
    m = await meter.phase("shielded · manifest", async (note) => {
      const manifest = await client.latestManifest();
      checkGenesis(manifest, options.expectedGenesis);
      note(`height ${manifest.height}, read again after a long scan`);
      return manifest;
    });
    readAt = platform.now();
  }

  // The masks of the names whose masks a wallet keeps current at a sync: `commitments` and `paths`.
  await meter.phase("shielded · masks", async (note) => {
    const parts = masksToRead(copy, m, wallet);
    await downloadMasks(client, m, parts, wallet.masks);
    note(`${parts.length} block${parts.length === 1 ? "" : "s"} at height ${m.height}`);
  });

  // The candidates' records, in the sync's call to `commitments`.
  let settled = 0;
  let dropped = 0;
  const newCoins: ShieldedCoin[] = [];
  await meter.phase("shielded · read coins", async (note) => {
    const pending = wallet.state.candidates;
    const read = await readRecords(
      platform,
      client,
      m,
      wallet.masks,
      "commitments",
      pending.map((c) => c.position),
      READ_RECORD_BYTES,
      { padding: options.padding, maxCalls: options.maxCalls },
    );
    const left: ShieldedCandidate[] = [];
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
        foundAt: m.height,
        spentEntries: [],
      };
      newCoins.push(coin);
      settled++;
    }
    wallet.state.candidates = left;
    wallet.state.coins.push(...newCoins);
    wallet.state.coins.sort((a, b) => a.position - b.position);
    note(
      `${describeCalls(read)}, ${read.rows} of its rows the wallet's: ${settled} coin${settled === 1 ? "" : "s"} settled, ${left.length} left for the next sync`,
    );
  });

  // The spends, from the nullifier file alone.
  await meter.phase("shielded · spends", async (note) => {
    let spent = 0;
    const fresh = new Set(newCoins);
    const newRange = wallet.nullifiers.subarray((nullifiersBefore - wallet.state.start[1]) * NULLIFIER_ENTRY_BYTES);
    for (const coin of wallet.state.coins) {
      const nullifier = fromHex(coin.nullifier, 32);
      // A coin settled at this sync is compared with the whole file held; the others with the entries read since.
      const matches = fresh.has(coin) ? nullifierMatches(wallet.nullifiers, nullifier, wallet.state.start[1]) : nullifierMatches(newRange, nullifier, nullifiersBefore);
      const added = matches.filter((p) => !coin.spentEntries.includes(p));
      if (added.length === 0) continue;
      if (coin.spentEntries.length === 0) spent++;
      coin.spentEntries.push(...added);
      // A new matching entry puts the question of where it was spent again.
      if (coin.spend === "none") delete coin.spend;
    }
    note(`${wallet.nullifiersHeld - nullifiersBefore} new entries; ${spent} coin${spent === 1 ? "" : "s"} newly spent`);
  });

  // The paths: one padded call on the wallet's schedule, then every held path assembled against this height's root.
  if (m.names.paths !== undefined && servesTable(m, "paths")) {
    await meter.phase("shielded · paths", async (note) => {
      const hash = kernelTreeHash(platform.kernel);
      const size = groupsOf(m, "paths").treeSize;
      const roots = { size, closedRoots: wallet.roots, openRoot: fromHex(m.names.paths!.openRoot!, 32) };
      const expectedRoot = fromHex(m.names.paths!.root!, 32);
      const unspent = wallet.state.coins.filter((c) => !isSpent(c) && c.position < size);
      let read = 0;
      let sent = { calls: 0, requests: 0 };
      if (options.readShieldedPaths) {
        // The groups the wallet holds no full record of, as many as one call carries; the rest wait for the next read.
        const room = requestsPerTable(m.profile, m.names.paths!.tables!);
        const taken = new Map<number, Set<number>>();
        const wanted: number[] = [];
        for (const coin of unspent) {
          const place = pathOf(m, "paths", coin.position);
          if (wallet.groups.get(place.group)?.full === true || wanted.includes(place.group)) continue;
          const rows = taken.get(place.place.table) ?? new Set<number>();
          if (!rows.has(place.place.row) && rows.size >= room) continue;
          rows.add(place.place.row);
          taken.set(place.place.table, rows);
          wanted.push(place.group);
        }
        const result = await readRecords(platform, client, m, wallet.masks, "paths", wanted, GROUP_SIZE * NODE_BYTES, { padding: options.padding, maxCalls: 1 });
        sent = result;
        for (const [group, record] of result.records) {
          const open = groupsOf(m, "paths").openGroup === group;
          // Kept only once a coin's path through it leads to the manifest's root (below).
          wallet.groups.set(group, { record, full: !open, height: m.height });
          read++;
        }
      }
      let assembled = 0;
      let failed = 0;
      for (const coin of unspent) {
        const group = Math.floor(coin.position / GROUP_SIZE);
        const held = wallet.groups.get(group);
        // A group read while filling leads only to the root of the height it was read at.
        if (held === undefined || (!held.full && held.height !== m.height)) continue;
        try {
          const slot = coin.position % GROUP_SIZE;
          if (!equalBytes(held.record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES), fromHex(coin.commitment, 32))) {
            throw new Error("the group's slot does not hold the coin's commitment");
          }
          merklePath(hash, roots, coin.position, held.record, { expectedRoot, memo: wallet.memo, tree: wallet.tree });
          coin.pathHeight = m.height;
          assembled++;
        } catch (error) {
          // Wrong cells or roots: the record is not kept, and the next scheduled read reads the group again.
          failed++;
          if (held.height === m.height) wallet.groups.delete(group);
          ctx.log(`shielded path of position ${coin.position}: ${(error as Error).message}`);
        }
      }
      note(
        `${describeCalls(sent)} reading ${read} group${read === 1 ? "" : "s"}; ${assembled} path${assembled === 1 ? "" : "s"} lead to the root of height ${m.height}` +
          (failed > 0 ? `; ${failed} failed their check` : ""),
      );
    });
  }

  wallet.state.manifest = m;
  await meter.phase("shielded · save", () => wallet.save());
  return {
    height: m.height,
    blockTime: m.blockTime,
    entries: m.names.commitments!.entries!,
    nullifiers: m.names.nullifiers!.entries!,
    newEntries: wallet.state.scanned - scannedBefore,
    newCandidates: found,
    settled,
    dropped,
    pending: wallet.state.candidates.length,
    first,
  };
}

async function etagCheck(name: string, bytes: Uint8Array, etag: string): Promise<string> {
  const digest = await sha256Hex(bytes);
  if (digest !== etag) throw new Error(`file/${name} as read does not hash to the manifest's etag (${digest} against ${etag})`);
  return name;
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
