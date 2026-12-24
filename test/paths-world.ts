/**
 * A stand-in UmbraDB server whose PIR tables answer real records, for the syncs a spend runs before its draft (spec
 * 00105, Decision 8). The shielded commitment tree, the Dust commitment tree and the generation tree are built with
 * `GroupedTree` and the kernel's hash, with the wallet's own coins and Night records in them; a call to `paths`,
 * `generation-paths` or `first-coins` gives each request the cells of its row. The PIR client is a plain one
 * (`plainIpir`): a request carries its row in the clear and an answer its cells, so the stand-in serves what a real
 * server's tables hold without the protocol's keys. Files, manifests and masks are `StandInModule`'s, at each height
 * the world was frozen at.
 */

import { addressesOf, keysFromSecret, type WalletKeys } from "../src/keys.js";
import { bigIntToLe, fromHex, toHex } from "../src/lib/bytes.js";
import { etagOfBytes } from "../src/lib/etag.js";
import {
  answerBytes,
  firstCoinChange,
  firstCoinMapEntry,
  firstCoinRecord,
  generationValue,
  IPIR_SP_1,
  type IpirClient,
  type LedgerHashFunctions,
  placeRecord,
  recordCells,
  requestBytes,
  requestsPerTable,
} from "../src/lib/umbradb.js";
import { nodePlatform } from "../src/platform/node.js";
import type { Platform, SocketLike } from "../src/platform/types.js";
import { MemoryStorage } from "../src/storage/storage.js";
import { kernelTreeHash } from "../src/sync/common.js";
import { firstCoinOf } from "../src/sync/dust.js";
import type { ShieldedCoin } from "../src/sync/shielded.js";
import { Wallet } from "../src/wallet.js";
import { GroupedTree } from "../vendor/umbradb/src/private-sync/merkle/index.js";
import { vectorJson } from "./helpers.js";
import { drawn, StandInModule } from "./stand-in.js";

/** BIP-39's published test phrase: a wallet of no one. */
export const TEST_PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
export const GENESIS = "c3".repeat(32);
const ERA = 50;
/** A shielded token type. */
export const TOKEN = "a5c902be8fff1a0c3f10a926b24c3eaa8a93215535915b5af47d2c6a59febab5";
const PROFILE = { name: "ipir-sp-1", ring: 2048, cellBytes: 2, maxRows: 32768, maxCells: 1073741824, callRequests: 32 };
/** Mainnet's Dust parameters, as its manifest gives them. */
const DUST_PARAMETERS = { nightDustRatio: "5000000000", generationDecayRate: "8267", dustGracePeriodSeconds: "10800" };
/** Preprod's answer of `/chain/parameters` under ledger 9: the fee prices. */
export const CHAIN_PARAMETERS = (vectorJson("parameters/parameters.json") as { answers: { network: string; ledger: string; answer: Record<string, unknown> }[] }).answers.find(
  (a) => a.network === "preprod" && a.ledger === "v9",
)!.answer;
/** Real ciphertext entries of the fixture chain's commitments file, repeated: what a wallet scans, never its own. */
const FIXTURE_ENTRIES = fromHex((vectorJson("commitments-file/fixture-chain.json") as { heights: { file: string }[] }).heights[7]!.file);
const DAY = 86_400n;

/** The IPIR+SP client replaced by a plain one: a request is its row, as 4 bytes, and an answer's cells follow its header. */
export function plainIpir(real: IpirClient): IpirClient {
  const header = IPIR_SP_1.headerBytes + IPIR_SP_1.answerDigestBytes;
  return {
    client: (table: { readonly rows: number; readonly cols: number }) => ({
      request: (row: number) => {
        const bytes = new Uint8Array(requestBytes(IPIR_SP_1, table.rows));
        new DataView(bytes.buffer).setUint32(0, row, true);
        return { bytes, state: { freed: false, free: () => undefined } };
      },
      decode: (_state: unknown, answer: Uint8Array) => {
        const cells = new Uint16Array(table.cols);
        for (let c = 0; c < table.cols; c++) cells[c] = answer[header + 2 * c]! | (answer[header + 2 * c + 1]! << 8);
        return cells;
      },
      free: () => undefined,
    }),
    sizes: (rows: number, cols: number) => real.sizes(rows, cols),
  } as unknown as IpirClient;
}

/** A shielded coin of the wallet, at its position in the commitment tree. */
export interface WorldCoin {
  readonly position: number;
  readonly value: bigint;
}

/** A Dust chain of the wallet: its first coin at `position` of the Dust commitment tree, its Night record at `index`. */
export interface WorldChain {
  readonly index: number;
  readonly position: number;
  /** Stars. */
  readonly nightValue: bigint;
  /** Seconds since 1970; null while the Night is unspent. */
  spentTime: bigint | null;
}

export interface WorldShape {
  readonly height: number;
  readonly coins: readonly WorldCoin[];
  /** The shielded tree's size: past the last coin. */
  readonly shieldedSize: number;
  readonly chains: readonly WorldChain[];
  /** The Dust commitment tree's size. */
  readonly dustSize: number;
  /** First coins in the map, the wallet's among them: the generation tree's size. */
  readonly firstCoins: number;
  /** Tables of `generation-paths`: R = ⌈32 / tables⌉ rows of each a call. 1 by default. */
  readonly generationTables?: number;
  /** Tables of Dust's `paths`, as `generationTables`. 1 by default. */
  readonly dustTables?: number;
}

interface ModuleAt {
  readonly files: Record<string, Uint8Array>;
  readonly manifest: Record<string, unknown>;
  /** Each PIR name's records by key, and where each table row's records lie. */
  readonly records: Record<string, readonly Uint8Array[]>;
  readonly rows: Map<string, Map<string, number[]>>;
}

interface Snapshot {
  readonly shielded: ModuleAt;
  readonly dust: ModuleAt;
}

/** A query the stand-in answered: the module, the height, the name and the requests of the call. */
export interface Query {
  readonly area: "shielded" | "dust";
  readonly height: number;
  readonly name: string;
  readonly requests: number;
  readonly status: number;
}

export class PathsWorld {
  height: number;
  /** Every height's block time, seconds since 1970: now. */
  readonly time = BigInt(Math.floor(Date.now() / 1000));
  /** Calls answered `500` while this says so. */
  failing?: (area: "shielded" | "dust", name: string) => boolean;
  /** Calls refused `503` with the code this gives, `server-busy` or `height-busy`, and a `Retry-After` of 10 ms. */
  busy?: (area: "shielded" | "dust", name: string, height: number) => "server-busy" | "height-busy" | undefined;
  /** Calls answered with cells of zeros (an answer whose records fail their check) while this says so. */
  wrong?: (area: "shielded" | "dust", name: string) => boolean;
  /** Every route of `mod-dust` answered `404` while this is set: the server no longer serves it. */
  dustGone = false;
  /** A request to a path for which this gives a promise is answered once it settles: the server holds it. */
  pause?: (path: string) => Promise<void> | undefined;
  /** A request to a path for which this gives a code is refused with it (`409`), as a module refuses. */
  refusing?: (path: string) => string | undefined;
  /** The answer of `/chain/parameters`: Preprod's under ledger 9 unless a test gives others. */
  chainParameters: Record<string, unknown> = CHAIN_PARAMETERS;
  readonly queries: Query[] = [];
  readonly shieldedModule: StandInModule;
  readonly dustModule: StandInModule;
  readonly coins: ShieldedCoin[];
  #changes = new Uint8Array(0);
  readonly #snapshots = new Map<number, Snapshot>();
  readonly #hash;

  private constructor(
    readonly platform: Platform,
    readonly keys: WalletKeys,
    readonly shape: WorldShape,
  ) {
    this.height = shape.height;
    this.#hash = kernelTreeHash(platform.kernel);
    const { ledger } = platform;
    this.coins = shape.coins.map(({ position, value }) => {
      const info = { type: TOKEN, nonce: toHex(drawn(500 + position, 32)), value };
      return {
        position,
        commitment: ledger.coinCommitment(info, keys.coinPublicKey),
        ...info,
        nullifier: ledger.coinNullifier(info, keys.zswap.coinSecretKey),
        foundAt: shape.height,
        spentEntries: [],
      };
    });
    const files = (area: "shielded" | "dust") => (name: string) => (h: number) => this.#at(h)[area].files[name]!;
    const of = (area: "shielded" | "dust", names: string[]) => Object.fromEntries(names.map((n) => [n, files(area)(n)]));
    this.shieldedModule = new StandInModule("shielded", this.height, of("shielded", ["commitments", "nullifiers", "paths"]), async (h) => this.#at(h).shielded.manifest, (name, bytes) =>
      etagOfBytes({ genesis: GENESIS, era: 0, module: "mod-shielded", name }, bytes),
    );
    this.dustModule = new StandInModule(
      "dust",
      this.height,
      of("dust", ["first-coins", "first-coins-changes", "paths", "generation-paths", "spends", "spends-chunks"]),
      async (h) => this.#at(h).dust.manifest,
      (name, bytes) => etagOfBytes({ genesis: GENESIS, era: ERA, module: "mod-dust", name }, bytes),
    );
  }

  /** A world of `shape` for the wallet of {@link TEST_PHRASE}, frozen at its height. */
  static async create(shape: WorldShape): Promise<PathsWorld> {
    const base = await nodePlatform();
    const platform: Platform = { ...base, ipir: plainIpir(base.ipir), storage: new MemoryStorage() };
    const keys = await keysFromSecret(platform.ledger, platform.kernel, TEST_PHRASE);
    const world = new PathsWorld(platform, keys, shape);
    await world.#freeze();
    return world;
  }

  get owner(): bigint {
    return this.keys.dustPublicKey!;
  }

  /** The wallet's shielded address, to send to. */
  get address(): string {
    return addressesOf(this.keys, "preprod").shielded;
  }

  /** The first-coin record of a chain as it is now. */
  record(chain: WorldChain): Uint8Array {
    return firstCoinRecord({
      initialNonce: drawn(900 + chain.index, 32),
      initialValue: 0n,
      creationTime: this.time - 7n * DAY,
      position: BigInt(chain.position),
      nightValue: chain.nightValue,
      spentTime: chain.spentTime,
    });
  }

  /** The next height: the Night of chain `index` spent at `spentTime`, its record changed in place and logged. */
  async spendNight(index: number, spentTime: bigint): Promise<Uint8Array> {
    const chain = this.shape.chains.find((c) => c.index === index)!;
    chain.spentTime = spentTime;
    const change = firstCoinChange(index, spentTime);
    this.#changes = Uint8Array.from([...this.#changes, ...change]);
    this.height++;
    await this.#freeze();
    return change;
  }

  /** What a module's sync sees at height `h`: the last height frozen at or below it. */
  #at(h: number): Snapshot {
    for (let at = h; at >= this.shape.height; at--) {
      const s = this.#snapshots.get(at);
      if (s !== undefined) return s;
    }
    throw new Error(`no height ${h} in the world`);
  }

  async #freeze(): Promise<void> {
    const h = this.height;
    const { ledger } = this.platform;
    const owner = this.owner;
    const blockTime = new Date(Number(this.time) * 1000).toISOString().replace(".000Z", "Z");
    const head = { format: 1, genesis: GENESIS, height: h, blockHash: toHex(drawn(h + 7, 32)), blockTime, oldestHeight: h };
    const tree = (values: (i: number) => Uint8Array, size: number): GroupedTree => {
      const t = new GroupedTree(this.#hash);
      for (let i = 0; i < size; i++) t.append(values(i));
      return t;
    };
    const groups = (t: GroupedTree) => Array.from({ length: t.groups }, (_, g) => t.record(g));
    const etag = (module: string, era: number) => (name: string, bytes: Uint8Array) => etagOfBytes({ genesis: GENESIS, era, module, name }, bytes);

    // The shielded half: the coins' commitments in the tree, the fixture's entries in the file.
    const coinAt = new Map(this.coins.map((c) => [c.position, fromHex(c.commitment, 32)]));
    const shieldedTree = tree((i) => coinAt.get(i) ?? drawn(10_000 + i, 32), this.shape.shieldedSize);
    const commitments = new Uint8Array(this.shape.shieldedSize * 36);
    for (let i = 0; i < this.shape.shieldedSize; i++) commitments.set(FIXTURE_ENTRIES.subarray((i % 15) * 36, (i % 15) * 36 + 36), i * 36);
    const nullifiers = drawn(77, 7 * 4);
    const shieldedFiles = { commitments, nullifiers, paths: shieldedTree.closedRoots() };
    const se = etag("mod-shielded", 0);
    const shielded = {
      ...head,
      globalTtl: 1209600,
      profile: PROFILE,
      commitments: { fileBytes: 36, tableBytes: 98, entries: this.shape.shieldedSize, tables: 1, rows: 2048, cols: 2048, etag: await se("commitments", commitments) },
      nullifiers: { fileBytes: 7, tableBytes: 33, entries: 4, tables: 1, rows: 2048, cols: 2048, etag: await se("nullifiers", nullifiers) },
      paths: { fileBytes: 32, tableBytes: 8192, tables: 1, rows: 2048, cols: 4096, root: toHex(shieldedTree.root()), openRoot: toHex(shieldedTree.openRoot()), etag: await se("paths", shieldedFiles.paths) },
    };

    // The Dust half: each chain's first coin in the commitment tree, its Night record in the generation tree and the
    // first-coins table, its owner's 4 bytes in the map.
    const ownerEntry = firstCoinMapEntry(bigIntToLe(owner, 32));
    const records: Uint8Array[] = Array.from({ length: this.shape.firstCoins }, () => new Uint8Array(64));
    const map = new Uint8Array(this.shape.firstCoins * 4);
    for (let i = 0; i < this.shape.firstCoins; i++) {
      const other = drawn(20_000 + i, 4);
      if (other.every((b, k) => b === ownerEntry[k])) other[0]! ^= 1;
      map.set(other, i * 4);
    }
    const commitmentAt = new Map<number, Uint8Array>();
    const generationAt = new Map<number, Uint8Array>();
    for (const chain of this.shape.chains) {
      const record = this.record(chain);
      records[chain.index] = record;
      map.set(ownerEntry, chain.index * 4);
      const coin = firstCoinOf(ledger, owner, record);
      const q = { initialValue: coin.initialValue, owner, nonce: coin.nonce, seq: coin.seq, ctime: new Date(coin.ctime), backingNight: coin.backingNight, mtIndex: BigInt(coin.mtIndex) };
      commitmentAt.set(chain.position, bigIntToLe(ledger.dustCommitment(q), 32));
      generationAt.set(chain.index, generationValue(ledger as unknown as LedgerHashFunctions, { value: chain.nightValue, owner, nonce: drawn(900 + chain.index, 32), dtime: chain.spentTime ?? undefined }));
    }
    const dustTree = tree((i) => commitmentAt.get(i) ?? drawn(30_000 + i, 32), this.shape.dustSize);
    const generationTree = tree((i) => generationAt.get(i) ?? drawn(40_000 + i, 32), this.shape.firstCoins);
    const g = this.shape.generationTables ?? 1;
    const dt = this.shape.dustTables ?? 1;
    const dustFiles = {
      "first-coins": map,
      "first-coins-changes": this.#changes,
      paths: dustTree.closedRoots(),
      "generation-paths": generationTree.closedRoots(),
      spends: new Uint8Array(0),
      "spends-chunks": new Uint8Array(0),
    };
    const de = etag("mod-dust", ERA);
    const dust = {
      ...head,
      globalTtl: 3600,
      eraFirstHeight: ERA,
      parameters: DUST_PARAMETERS,
      profile: PROFILE,
      spends: { chunkEntries: 4096, entries: 0, etag: await de("spends", dustFiles.spends) },
      paths: { fileBytes: 32, tableBytes: 8192, leaves: this.shape.dustSize, tables: dt, rows: 2048, cols: 4096, root: toHex(dustTree.root()), openRoot: toHex(dustTree.openRoot()), etag: await de("paths", dustFiles.paths) },
      "first-coins": { fileBytes: 4, tableBytes: 64, entries: this.shape.firstCoins, tables: 1, rows: 2048, cols: 2048, changed: [[h]], etag: await de("first-coins", map) },
      "first-coins-changes": { fileBytes: 8, entries: this.#changes.length / 8, etag: await de("first-coins-changes", this.#changes) },
      "generation-paths": {
        fileBytes: 32,
        tableBytes: 8192,
        tables: g,
        rows: 2048,
        cols: 4096,
        root: toHex(generationTree.root()),
        openRoot: toHex(generationTree.openRoot()),
        changed: Array.from({ length: g }, () => [h, h]),
        etag: await de("generation-paths", dustFiles["generation-paths"]),
      },
    };
    const byRow = (recordsOf: Record<string, readonly Uint8Array[]>, manifest: Record<string, any>) =>
      new Map(
        Object.entries(recordsOf).map(([name, list]) => {
          const t = manifest[name] as { tableBytes: number; tables: number; rows: number };
          const rows = new Map<string, number[]>();
          list.forEach((_, key) => {
            const place = placeRecord(IPIR_SP_1, t.tableBytes, { rows: t.rows, tables: t.tables }, key);
            const at = `${place.table}/${place.row}`;
            rows.set(at, [...(rows.get(at) ?? []), key]);
          });
          return [name, rows];
        }),
      );
    const shieldedRecords = { paths: groups(shieldedTree) };
    const dustRecords = { paths: groups(dustTree), "generation-paths": groups(generationTree), "first-coins": records };
    this.#snapshots.set(h, {
      shielded: { files: shieldedFiles, manifest: shielded, records: shieldedRecords, rows: byRow(shieldedRecords, shielded) },
      dust: { files: dustFiles, manifest: dust, records: dustRecords, rows: byRow(dustRecords, dust) },
    });
    this.shieldedModule.height = h;
    this.dustModule.height = h;
  }

  /** A call: each request's row and table read from the call, and the cells of that row of that table answered. */
  #query(area: "shielded" | "dust", h: number, name: string, counts: string | null, body: Uint8Array): Response {
    const at = this.#at(h)[area];
    const t = at.manifest[name] as { tableBytes: number; tables: number; rows: number; cols: number };
    const per = requestBytes(IPIR_SP_1, t.rows);
    const size = answerBytes(IPIR_SP_1, t.cols);
    const header = IPIR_SP_1.headerBytes + IPIR_SP_1.answerDigestBytes;
    const each = counts === null ? Array.from({ length: t.tables }, () => requestsPerTable(IPIR_SP_1, t.tables)) : counts.split(",").map(Number);
    const tableOf = each.flatMap((count, table) => Array.from({ length: count }, () => table));
    const requests = body.length / per;
    const out = new Uint8Array(requests * size);
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const records = at.records[name];
    for (let i = 0; i < requests; i++) {
      if (records === undefined) continue;
      const table = tableOf[i]!;
      const row = view.getUint32(i * per, true);
      for (const key of at.rows.get(name)?.get(`${table}/${row}`) ?? []) {
        const place = placeRecord(IPIR_SP_1, t.tableBytes, { rows: t.rows, tables: t.tables }, key);
        const cells = recordCells(records[key]!);
        for (let c = 0; c < cells.length; c++) {
          const o = i * size + header + 2 * (place.firstColumn + c);
          out[o] = cells[c]! & 0xff;
          out[o + 1] = cells[c]! >> 8;
        }
      }
    }
    return new Response(out, { status: 200 });
  }

  /** The server's routes: the two modules', their calls answered from the tables, and `/chain/parameters`. */
  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const held = this.pause?.(path);
    if (held !== undefined) await held;
    const code = this.refusing?.(path);
    if (code !== undefined) {
      const headers = { "content-type": "application/json", "x-umbra-height": String(this.height) };
      return new Response(JSON.stringify({ code, message: `the stand-in refuses ${path}`, latest: this.height, manifest: `/${path.split("/")[1]}/manifest` }), { status: 409, headers });
    }
    if (path === "/chain/parameters") return new Response(JSON.stringify(this.chainParameters), { status: 200, headers: { "content-type": "application/json" } });
    // A route of no module served: the server's own `404`, not a module's refusal.
    if (this.dustGone && path.startsWith("/dust/")) return new Response(JSON.stringify({ error: { code: "not-found", message: path } }), { status: 404, headers: { "content-type": "application/json" } });
    const call = /^\/(shielded|dust)\/(\d+)\/query\/([a-z-]+)$/.exec(path);
    if (call !== null) {
      const area = call[1] as "shielded" | "dust";
      const height = Number(call[2]);
      const name = call[3]!;
      const body = new Uint8Array(init?.body as Uint8Array);
      const t = this.#at(height)[area].manifest[name] as { rows: number };
      const query = { area, height, name, requests: body.length / requestBytes(IPIR_SP_1, t.rows) };
      const busy = this.busy?.(area, name, height);
      if (busy !== undefined) {
        this.queries.push({ ...query, status: 503 });
        const headers = { "content-type": "application/json", "retry-after": "0.01", "x-umbra-height": String(this.height) };
        return new Response(JSON.stringify({ code: busy, message: "the stand-in is busy", latest: this.height, manifest: `/${area}/${this.height}/manifest` }), { status: 503, headers });
      }
      if (this.failing?.(area, name) === true) {
        this.queries.push({ ...query, status: 500 });
        return new Response(JSON.stringify({ code: "internal", message: "the stand-in fails this call" }), { status: 500, headers: { "content-type": "application/json" } });
      }
      this.queries.push({ ...query, status: 200 });
      const answer = this.#query(area, height, name, url.searchParams.get("counts"), body);
      return this.wrong?.(area, name) === true ? new Response(new Uint8Array((await answer.arrayBuffer()).byteLength), { status: 200 }) : answer;
    }
    if (path.startsWith("/shielded/")) return this.shieldedModule.fetch(input, init);
    if (path.startsWith("/dust/")) return this.dustModule.fetch(input, init);
    return new Response(JSON.stringify({ code: "not-found", message: path }), { status: 404, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  /** The calls to `name` of `area` answered so far, from the `from`-th query on. */
  calls(area: "shielded" | "dust", name: string, from = 0): Query[] {
    return this.queries.slice(from).filter((q) => q.area === area && q.name === name);
  }

  /**
   * The wallet of {@link TEST_PHRASE} against this world, holding the world's shielded coins as settled by an earlier
   * sync with no path read yet, and no Dust yet; its proofs would go to a proof server (none is asked: only drafts are
   * made). `sockets` are those it opened to follow.
   */
  async wallet(delayBlocks = 0): Promise<{ wallet: Wallet; sockets: FakeSocket[] }> {
    const sockets: FakeSocket[] = [];
    const platform: Platform = {
      ...this.platform,
      fetch: this.fetch,
      openSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    };
    const wallet = await Wallet.withKeys(platform, "http://stand-in", this.keys, { expectedGenesis: GENESIS, dust: true, delayBlocks, heightAheadMs: 10, prover: "http://prover" });
    wallet.shielded.state.coins = this.coins.map((c) => ({ ...c, spentEntries: [] }));
    return { wallet, sockets };
  }
}

/** A topic socket a test delivers frames to. */
export class FakeSocket implements SocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {}
  deliver(data: string): void {
    this.onmessage?.({ data });
  }
}
