import { bech32m } from "@scure/base";
import { describe, expect, it } from "vitest";

import { addressesOf, keysFromSecret, unshieldedAddressPrefix, type WalletKeys } from "../src/keys.js";
import { fromHex, toHex } from "../src/lib/bytes.js";
import { etagOfBytes } from "../src/lib/etag.js";
import { parseManifest } from "../src/lib/umbradb.js";
import { ServerError } from "../src/net/http.js";
import { NotServed, readChanges, readRow, SinceAhead, UnshieldedClient } from "../src/net/unshielded.js";
import { nodePlatform } from "../src/platform/node.js";
import type { Platform, SocketLike } from "../src/platform/types.js";
import { chooseOutputs, decodeUnshieldedAddress, FEE_SEGMENT, signUnshielded, UNSHIELDED_SEGMENT, unshieldedTransfer } from "../src/send/unshielded.js";
import { MemoryStorage } from "../src/storage/storage.js";
import { outputKey, readBlockTimes, readUnshielded, type UnshieldedOutput, UnshieldedWallet } from "../src/sync/unshielded.js";
import { readFrame, type SentTransfer, Wallet } from "../src/wallet.js";
import { vectorJson } from "./helpers.js";
import { drawn, shieldedManifest, StandInModule } from "./stand-in.js";

/** The topic's name as the server gives it, written here and not taken from the wallet's own constant. */
const UNSHIELDED_TOPIC = "unshielded.changes";

/** BIP-39's own test phrases: public, and of no wallet with funds. */
const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const OTHER_MNEMONIC = "legal winner thank year wave sausage worth useful legal winner thank yellow";

const NIGHT = "00".repeat(32);
const OTHER_TOKEN = "7c".repeat(32);
/** An address in the tests of the routes alone, where no key is needed. */
const ADDRESS = toHex(drawn(77, 32));
/** An address as the server takes and gives it: Bech32m text of the network over the 32 bytes. */
const textOf = (address: string, network = "preprod"): string => bech32m.encode(unshieldedAddressPrefix(network), bech32m.toWords(fromHex(address, 32)), false);
const ADDRESS_TEXT = textOf(ADDRESS);

/** An output on the mock's chain. */
interface ChainRow {
  readonly intentHash: string;
  readonly outputNo: number;
  readonly tokenType: string;
  readonly value: bigint;
  readonly height: number;
  readonly txIndex: number;
  spentHeight: number | null;
  spentTxIndex: number | null;
}

const blockTime = (height: number): string => new Date(Date.UTC(2026, 11, 1) + height * 6000).toISOString();

/**
 * A mock of `mod-unshielded` for one address: the two routes over a chain of rows that a test moves, and the frame of
 * `unshielded.changes` each block makes.
 *
 * - `outputs` answers every row of the address as of a height, `changes` the rows created or spent above `since`, in
 *   pages of `pageSize`. A cursor carries the height of its first page: later pages are read at it.
 * - The address is Bech32m text of Preprod (`mn_addr_preprod1…`) in a request, a filter and a message; any other form is
 *   refused `400 invalid-request`. Other bytes are `0x` lower-case hex, heights and values decimal strings.
 * - Every row of a route and of a message carries `registeredForDustGeneration`, as the server's do (false); the wallet
 *   keeps it.
 * - `since` above the height is refused `400` with the code `since-above-height`; a mock that does not serve the
 *   module answers `404`.
 * - A request that is not of the module goes to `inner` (the stand-in of `mod-shielded`), or is answered `404`.
 */
class MockUnshielded {
  address: string;
  height: number;
  served = true;
  pageSize = 2;
  readonly rows: ChainRow[] = [];
  /** Each request as its route, its `since`, whether it had a cursor, and its status. */
  readonly requests: string[] = [];
  /** Each request's `limit`, as sent; null where it gave none. */
  readonly limits: (string | null)[] = [];
  /** Called after each answer of a page with how many so far: a test moves the chain there. */
  afterAnswer?: (answers: number) => void;
  /** Answers the nth request (from 1) with a `500`. */
  failAt?: number;
  /** The code of the refusal of a `since` above the height: the module's own, or the kind the specification names. */
  aheadCode = "since-above-height";
  /** Gives every page the same cursor: pages that do not end. */
  loop = false;
  #answers = 0;
  #made = 0;

  constructor(address: string, height: number, readonly inner?: typeof fetch) {
    this.address = address;
    this.height = height;
  }

  hash(height: number): string {
    return height.toString(16).padStart(64, "0");
  }

  /** An output of the address created at `height` by the transaction at `txIndex`. */
  create(height: number, txIndex: number, value: bigint, tokenType = NIGHT): ChainRow {
    const row: ChainRow = { intentHash: toHex(drawn(1000 + this.#made++, 32)), outputNo: this.#made % 3, tokenType, value, height, txIndex, spentHeight: null, spentTxIndex: null };
    this.rows.push(row);
    return row;
  }

  spend(row: ChainRow, height: number, txIndex: number): void {
    row.spentHeight = height;
    row.spentTxIndex = txIndex;
  }

  /**
   * The next block: it creates an output for each `[value, type]` of `created` and spends `spent`, all in its
   * transaction 0. Returns the frame the topic sends a subscriber of the address: with no change of the address, a
   * frame with no message; with `incomplete`, a message with `incompleteResponse: true` and no rows. No other message
   * has that field.
   */
  block(change: { readonly created?: readonly (readonly [bigint, string?])[]; readonly spent?: readonly ChainRow[]; readonly incomplete?: boolean } = {}): string {
    const height = ++this.height;
    const created = (change.created ?? []).map(([value, type]) => this.create(height, 0, value, type));
    for (const row of change.spent ?? []) this.spend(row, height, 0);
    const spent = change.spent ?? [];
    const entry = (row: ChainRow) => ({ intentHash: `0x${row.intentHash}`, outputNo: row.outputNo, tokenType: `0x${row.tokenType}`, value: row.value.toString(), txIndex: 0, registeredForDustGeneration: false });
    const value = change.incomplete === true ? { address: this.address, incompleteResponse: true, spent: [], created: [] } : { address: this.address, spent: spent.map(entry), created: created.map(entry) };
    const messages = created.length + spent.length === 0 ? [] : [{ topic: UNSHIELDED_TOPIC, value }];
    return JSON.stringify({ type: "height", height: String(height), hash: `0x${this.hash(height)}`, messages });
  }

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const route = /^\/unshielded\/(outputs|changes)$/.exec(url.pathname)?.[1];
    if (route === undefined) return this.inner !== undefined ? this.inner(input, init) : new Response(JSON.stringify({ error: { code: "not-found", message: url.pathname } }), { status: 404 });
    const query = url.searchParams;
    const since = query.has("since") ? Number(query.get("since")) : null;
    const cursor = query.get("cursor");
    const line = `${route}${since === null ? "" : ` since=${since}`}${cursor === null ? "" : " cursor"}`;
    const answer = (status: number, body: unknown): Response => {
      this.requests.push(`${line} ${status}`);
      this.limits.push(query.get("limit"));
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    };
    if (!this.served) return answer(404, { error: { code: "not-found", message: url.pathname } });
    if (this.failAt === this.requests.length + 1) return answer(500, { error: { code: "internal", message: "a failure of the test" } });
    if (since !== null && since > this.height) return answer(400, { error: { code: this.aheadCode, message: "since: above the committed height" } });
    const [at, offset] = cursor === null ? [this.height, 0] : (cursor.split(".").map(Number) as [number, number]);
    // Hex, another network's address and an upper-case form are refused; another address of the network has no row.
    if (!/^mn_addr_preprod1[02-9ac-hj-np-z]+$/.test(query.get("address") ?? "")) return answer(400, { error: { code: "invalid-request", message: "input/address: expected an unshielded address of this network" } });
    const visible = query.get("address") !== this.address ? [] : this.rows.filter((r) => r.height <= at && (since === null || r.height > since || (r.spentHeight !== null && r.spentHeight > since && r.spentHeight <= at)));
    const outputs = visible.slice(offset, offset + this.pageSize).map((r) => {
      const spent = r.spentHeight !== null && r.spentHeight <= at;
      return {
        intentHash: `0x${r.intentHash}`,
        outputNo: r.outputNo,
        tokenType: `0x${r.tokenType}`,
        value: r.value.toString(),
        height: String(r.height),
        txIndex: r.txIndex,
        blockTime: blockTime(r.height),
        spentHeight: spent ? String(r.spentHeight) : null,
        spentTxIndex: spent ? r.spentTxIndex : null,
        registeredForDustGeneration: false,
      };
    });
    const nextCursor = this.loop ? `${at}.0` : offset + this.pageSize < visible.length ? `${at}.${offset + this.pageSize}` : null;
    const response = answer(200, { height: String(at), hash: `0x${this.hash(at)}`, outputs, nextCursor });
    this.afterAnswer?.(++this.#answers);
    return response;
  }) as typeof fetch;
}

const keyOf = (row: ChainRow): string => outputKey(row);
const balancesOf = (wallet: UnshieldedWallet): Record<string, bigint> => Object.fromEntries(wallet.balances());

/** A wallet's rows alone: the routes of a mock, read by the client, kept in a store of its own. */
function alone(height: number) {
  const mock = new MockUnshielded(ADDRESS_TEXT, height);
  const storage = new MemoryStorage();
  const client = new UnshieldedClient("http://mock", mock.fetch);
  const wallet = new UnshieldedWallet(storage, "w/unshielded", ADDRESS, ADDRESS_TEXT);
  return { mock, storage, client, wallet };
}

describe("the unshielded outputs of an address, read from the routes", () => {
  it("reads every page of outputs as of the first page's height, then the changes since that height", async () => {
    const { mock, client, wallet, storage } = alone(20);
    const a = mock.create(3, 0, 1_000_000n);
    const b = mock.create(5, 1, 400_000n);
    mock.create(9, 0, 250n, OTHER_TOKEN);
    const d = mock.create(12, 2, 70n);
    mock.create(15, 0, 9n);
    mock.spend(b, 14, 1);
    // The chain moves after the first page is answered: block 21 spends an output of the second page and creates one.
    mock.afterAnswer = (answers) => {
      if (answers !== 1) return;
      mock.height = 21;
      mock.spend(d, 21, 0);
      mock.create(21, 0, 5n);
    };
    const read = await readUnshielded(client, wallet);
    expect(mock.requests).toEqual(["outputs 200", "outputs cursor 200", "outputs cursor 200", "changes since=20 200"]);
    // The first page and the later ones ask for the longest page the server gives.
    expect(mock.limits).toEqual(["1000", "1000", "1000", "1000"]);
    // Five rows as of 20, and block 21's two: the output it spent, the one it created.
    expect(read).toEqual({ kind: "outputs", pages: 4, rows: 7, changed: 7, height: 21 });
    expect(wallet.state.height).toBe(21);
    expect(wallet.state.hash).toBe(mock.hash(21));
    // In creation order, each by its intent hash and output number; a spent row keeps its spent height.
    expect(wallet.state.outputs.map(outputKey)).toEqual(mock.rows.map(keyOf));
    expect(wallet.state.outputs.map((o) => o.spentHeight)).toEqual([null, 14, null, 21, null, null]);
    expect(wallet.state.outputs[1]).toEqual({ intentHash: b.intentHash, outputNo: b.outputNo, tokenType: NIGHT, value: 400_000n, height: 5, txIndex: 1, blockTime: blockTime(5), spentHeight: 14, spentTxIndex: 1, registeredForDustGeneration: false });
    // The balance of a token type: the sum of its rows with no spent height.
    expect(balancesOf(wallet)).toEqual({ [NIGHT]: 1_000_000n + 9n + 5n, [OTHER_TOKEN]: 250n });
    expect(wallet.spendable(NIGHT).map(outputKey)).toEqual([keyOf(a), keyOf(mock.rows[4]!), keyOf(mock.rows[5]!)]);
    // Kept as the wallet keeps its other synced data: another session's wallet of the address loads them.
    const again = new UnshieldedWallet(storage, "w/unshielded", ADDRESS, ADDRESS_TEXT);
    await again.load();
    expect(again.state).toEqual(wallet.state);
    // Another address's wallet under the same name holds nothing of them.
    const stranger = new UnshieldedWallet(storage, "w/unshielded", "ab".repeat(32), textOf("ab".repeat(32)));
    await stranger.load();
    expect(stranger.state.outputs).toEqual([]);
  });

  it("catches up with changes since the synced height: a row replaces the wallet's copy of the same output", async () => {
    const { mock, client, wallet } = alone(20);
    const a = mock.create(3, 0, 100n);
    const b = mock.create(5, 1, 40n);
    await readUnshielded(client, wallet);
    const first = mock.requests.length;
    // Three changes above 20, two pages of them: an output spent, two created.
    mock.height = 23;
    mock.spend(a, 22, 4);
    mock.create(22, 4, 60n);
    mock.create(23, 0, 7n);
    const read = await readUnshielded(client, wallet);
    expect(mock.requests.slice(first)).toEqual(["changes since=20 200", "changes since=20 cursor 200"]);
    expect(mock.limits.slice(first)).toEqual(["1000", "1000"]);
    expect(read).toEqual({ kind: "changes", pages: 2, rows: 3, changed: 3, height: 23 });
    expect(wallet.state.outputs).toHaveLength(4);
    expect(wallet.state.outputs[0]).toMatchObject({ intentHash: a.intentHash, spentHeight: 22, spentTxIndex: 4 });
    expect(balancesOf(wallet)).toEqual({ [NIGHT]: 40n + 60n + 7n });
    // Nothing changed since: one request, no row, the height the server is at.
    mock.height = 30;
    const quiet = await readUnshielded(client, wallet);
    expect(mock.requests.at(-1)).toBe("changes since=23 200");
    expect(quiet).toEqual({ kind: "changes", pages: 1, rows: 0, changed: 0, height: 30 });
    expect(wallet.state.height).toBe(30);
    expect(wallet.state.outputs.map(outputKey)).toEqual([keyOf(a), keyOf(b), keyOf(mock.rows[2]!), keyOf(mock.rows[3]!)]);
    // A row given twice in one pass (the server gives an output created and spent above `since` in both parts of
    // its answer, the same row both times) is held once.
    const twice = { ...wallet.state.outputs[0]!, intentHash: "cd".repeat(32), height: 31, spentHeight: 32 };
    expect(wallet.apply([twice, twice])).toBe(1);
    expect(wallet.state.outputs.filter((o) => o.intentHash === twice.intentHash)).toHaveLength(1);
    expect(balancesOf(wallet)).toEqual({ [NIGHT]: 40n + 60n + 7n });
  });

  it("keeps nothing of a read that fails part way, and refuses pages that do not end", async () => {
    const { mock, client, wallet } = alone(20);
    for (let i = 0; i < 5; i++) mock.create(3 + i, 0, 10n);
    mock.failAt = 2;
    await expect(readUnshielded(client, wallet)).rejects.toThrow(/unshielded\/outputs: a failure of the test/);
    expect(wallet.state).toMatchObject({ height: null, outputs: [] });
    delete mock.failAt;
    mock.loop = true;
    await expect(readUnshielded(client, wallet)).rejects.toThrow("the same cursor twice");
    expect(wallet.state).toMatchObject({ height: null, outputs: [] });
  });

  it("tells a server without the module (404) from a height the server has not reached (since-above-height)", async () => {
    const { mock, client, wallet } = alone(20);
    mock.create(3, 0, 100n);
    mock.served = false;
    await expect(readUnshielded(client, wallet)).rejects.toBeInstanceOf(NotServed);
    await expect(client.changes(ADDRESS_TEXT, 5)).rejects.toBeInstanceOf(NotServed);
    mock.served = true;
    await readUnshielded(client, wallet);
    // A server behind the wallet: its rows stay as they are.
    mock.height = 12;
    await expect(readUnshielded(client, wallet)).rejects.toBeInstanceOf(SinceAhead);
    mock.aheadCode = "out-of-range";
    await expect(readUnshielded(client, wallet)).rejects.toThrow("the server has not reached height 20");
    expect(mock.requests.slice(-2)).toEqual(["changes since=20 400", "changes since=20 400"]);
    expect(wallet.state.height).toBe(20);
    expect(wallet.state.outputs).toHaveLength(1);
  });

  it("names the address as Bech32m text: a server refuses the hex form", async () => {
    const { mock, client } = alone(20);
    mock.create(3, 0, 100n);
    expect((await client.outputs(ADDRESS_TEXT)).outputs).toHaveLength(1);
    await expect(client.outputs(`0x${ADDRESS}`)).rejects.toBeInstanceOf(ServerError);
    await expect(client.outputs(textOf(ADDRESS, "preview"))).rejects.toThrow("expected an unshielded address of this network");
    expect(mock.requests).toEqual(["outputs 200", "outputs 400", "outputs 400"]);
  });

  it("refuses an answer that is not of the routes' shape", () => {
    const row = { intentHash: `0x${"ab".repeat(32)}`, outputNo: 1, tokenType: `0x${NIGHT}`, value: "400000", height: "3672993", txIndex: 0, blockTime: "2026-12-02T14:03:12Z", spentHeight: null, spentTxIndex: null };
    expect(readRow(row)).toEqual({ intentHash: "ab".repeat(32), outputNo: 1, tokenType: NIGHT, value: 400_000n, height: 3_672_993, txIndex: 0, blockTime: "2026-12-02T14:03:12Z", spentHeight: null, spentTxIndex: null });
    // Integers as numbers are taken as well as decimal strings; a value above 2^53 is kept whole.
    expect(readRow({ ...row, value: "340282366920938463463374607431768211455", height: 7, spentHeight: "9", spentTxIndex: "2" })).toMatchObject({ value: (1n << 128n) - 1n, height: 7, spentHeight: 9, spentTxIndex: 2 });
    expect(readRow({ ...row, intentHash: `0x${"AB".repeat(32)}` })).toBeUndefined();
    expect(readRow({ ...row, intentHash: "ab".repeat(32) })).toBeUndefined();
    expect(readRow({ ...row, value: "-1" })).toBeUndefined();
    expect(readRow({ ...row, value: "1.5" })).toBeUndefined();
    // Spent at a height and an index, or at neither; never below the height that created it.
    expect(readRow({ ...row, spentHeight: "3672999" })).toBeUndefined();
    expect(readRow({ ...row, spentHeight: "5", spentTxIndex: 0 })).toBeUndefined();
  });

  it("takes a row and a change that carry registeredForDustGeneration, and keeps true or false; null, or no field, is left out; another value breaks the row", () => {
    const row = { intentHash: `0x${"ab".repeat(32)}`, outputNo: 1, tokenType: `0x${NIGHT}`, value: "400000", height: "3672993", txIndex: 0, blockTime: "2026-12-02T14:03:12Z", spentHeight: null, spentTxIndex: null };
    const read = readRow(row);
    expect(read).toBeDefined();
    expect(read).not.toHaveProperty("registeredForDustGeneration");
    // True, false, and null (a server that does not run `core-dust-generations`).
    for (const registeredForDustGeneration of [true, false]) expect(readRow({ ...row, registeredForDustGeneration })).toEqual({ ...read, registeredForDustGeneration });
    expect(readRow({ ...row, registeredForDustGeneration: null })).toEqual(read);
    expect(readRow({ ...row, registeredForDustGeneration: "yes" })).toBeUndefined();
    const change = { intentHash: `0x${"ab".repeat(32)}`, outputNo: 1, tokenType: `0x${NIGHT}`, value: "400000", txIndex: 0 };
    const changes = readChanges({ address: ADDRESS_TEXT, spent: [], created: [change] });
    expect(changes?.created).toHaveLength(1);
    for (const registeredForDustGeneration of [true, false, null]) {
      const kept = registeredForDustGeneration === null ? changes!.created : changes!.created.map((c) => ({ ...c, registeredForDustGeneration }));
      expect(readChanges({ address: ADDRESS_TEXT, spent: [{ ...change, registeredForDustGeneration }], created: [{ ...change, registeredForDustGeneration }] })).toEqual({ ...changes, spent: kept, created: kept });
    }
    expect(readChanges({ address: ADDRESS_TEXT, spent: [], created: [{ ...change, registeredForDustGeneration: 1 }] })).toBeUndefined();
  });
});

describe("the block time and the Dust flag of rows that lack them (Decision 10)", () => {
  it("reads them from changes above the height before the lowest such row, every page, and takes only those two fields; nothing is asked when no row lacks them", async () => {
    const { mock, client, wallet } = alone(30);
    const rows = [mock.create(3, 0, 10n), mock.create(12, 0, 20n), mock.create(14, 0, 30n), mock.create(20, 0, 40n), mock.create(25, 0, 50n)];
    await readUnshielded(client, wallet);
    // As a frame brings a row (no block time) and as a row stored before the flag was kept (a block time, no flag).
    const [, framed, stored] = wallet.state.outputs;
    wallet.state.outputs[1] = { ...framed!, blockTime: null, registeredForDustGeneration: false, spentHeight: 99 };
    const { registeredForDustGeneration: _, ...unflagged } = stored!;
    wallet.state.outputs[2] = unflagged;
    const from = mock.requests.length;
    expect(await readBlockTimes(client, wallet, [rows[1]!, rows[2]!, rows[4]!])).toBe(2);
    // Above height 11, both pages; the row's other fields (its spent height here) are the wallet's.
    expect(mock.requests.slice(from)).toEqual(["changes since=11 200", "changes since=11 cursor 200"]);
    expect(wallet.state.outputs[1]).toEqual({ ...framed!, blockTime: blockTime(12), registeredForDustGeneration: false, spentHeight: 99 });
    expect(wallet.state.outputs[2]).toEqual(stored);
    // Nothing lacks them now: no request. A row created at 0 is read from the outputs.
    expect(await readBlockTimes(client, wallet, [rows[1]!, rows[2]!, rows[4]!])).toBe(0);
    expect(mock.requests.length).toBe(from + 2);
    const genesis = mock.create(0, 0, 60n);
    wallet.apply([{ intentHash: genesis.intentHash, outputNo: genesis.outputNo, tokenType: NIGHT, value: 60n, height: 0, txIndex: 0, blockTime: null, spentHeight: null, spentTxIndex: null }]);
    expect(await readBlockTimes(client, wallet, [genesis])).toBe(1);
    expect(mock.requests.slice(from + 2)).toEqual(["outputs 200", "outputs cursor 200", "outputs cursor 200"]);
    expect(mock.limits.slice(from)).toEqual(["1000", "1000", "1000", "1000", "1000"]);
  });
});

describe("a frame of unshielded.changes", () => {
  it("is read with the frame's own height and hash; a message of another shape breaks the frame", () => {
    const mock = new MockUnshielded(ADDRESS_TEXT, 7);
    const a = mock.create(3, 0, 100n);
    const frame = readFrame(mock.block({ created: [[40n]], spent: [a] }))!;
    expect(frame.type).toBe("height");
    expect(frame.height).toBe(8);
    expect(frame.hash).toBe(mock.hash(8));
    expect(frame.messages).toEqual([]);
    expect(frame.unshielded).toEqual([
      {
        address: ADDRESS_TEXT,
        incompleteResponse: false,
        spent: [{ intentHash: a.intentHash, outputNo: a.outputNo, tokenType: NIGHT, value: 100n, txIndex: 0, blockTime: null, registeredForDustGeneration: false }],
        created: [{ intentHash: mock.rows[1]!.intentHash, outputNo: mock.rows[1]!.outputNo, tokenType: NIGHT, value: 40n, txIndex: 0, blockTime: null, registeredForDustGeneration: false }],
      },
    ]);
    // A height with no change of the address: a frame with no message.
    expect(readFrame(mock.block())).toEqual({ type: "height", messages: [], height: 9, hash: mock.hash(9) });
    // The acknowledgement names the topics the connection holds; a refusal carries its code and message.
    expect(readFrame(JSON.stringify({ type: "subscribed", topics: ["shielded.generations", UNSHIELDED_TOPIC], height: "9" }))).toEqual({ type: "subscribed", messages: [], height: 9, topics: ["shielded.generations", UNSHIELDED_TOPIC] });
    expect(readFrame(JSON.stringify({ type: "error", error: { code: "not-found", message: "no topic is named unshielded.changes" } }))).toEqual({ type: "error", messages: [], error: { code: "not-found", message: "no topic is named unshielded.changes" } });
    const message = (value: unknown) => JSON.stringify({ type: "height", height: "10", hash: `0x${mock.hash(10)}`, messages: [{ topic: UNSHIELDED_TOPIC, value }] });
    // A block with more changes of the address than a message carries: `incompleteResponse` and no rows.
    expect(readFrame(message({ address: ADDRESS_TEXT, incompleteResponse: true, spent: [], created: [] }))!.unshielded).toEqual([{ address: ADDRESS_TEXT, incompleteResponse: true, spent: [], created: [] }]);
    // The field is in no other message.
    expect(readChanges({ address: ADDRESS_TEXT, spent: [], created: [] })).toEqual({ address: ADDRESS_TEXT, incompleteResponse: false, spent: [], created: [] });
    // Mainnet's address has no network in its prefix.
    expect(readChanges({ address: textOf(ADDRESS, "mainnet"), spent: [], created: [] })?.address).toMatch(/^mn_addr1/);
    expect(readFrame(message({ address: ADDRESS_TEXT, incompleteResponse: "no", spent: [], created: [] }))).toBeUndefined();
    // An address that is not the text of an unshielded address: hex, or another kind of address.
    expect(readFrame(message({ address: `0x${ADDRESS}`, spent: [], created: [] }))).toBeUndefined();
    expect(readFrame(message({ address: ADDRESS_TEXT.replace("mn_addr_", "mn_dust_"), spent: [], created: [] }))).toBeUndefined();
    expect(readFrame(message({ address: ADDRESS_TEXT, spent: [{ intentHash: "0x12" }], created: [] }))).toBeUndefined();
  });

  it("of the next height applies with no request: its created rows added, its spent rows marked", async () => {
    const { mock, client, wallet } = alone(7);
    const a = mock.create(3, 0, 100n);
    const b = mock.create(5, 1, 40n);
    // Nothing read yet: a frame cannot be placed.
    expect(wallet.applyFrame(8, null, undefined)).toEqual({ outcome: "out of step", changed: 0 });
    await readUnshielded(client, wallet);
    const requests = mock.requests.length;
    const apply = (raw: string) => {
      const frame = readFrame(raw)!;
      return wallet.applyFrame(frame.height!, frame.hash ?? null, frame.unshielded?.[0]);
    };
    // Block 8 spends one output and creates two.
    const spending = mock.block({ created: [[60n], [3n, OTHER_TOKEN]], spent: [a] });
    expect(apply(spending)).toEqual({ outcome: "applied", changed: 3 });
    expect(wallet.state.height).toBe(8);
    expect(wallet.state.hash).toBe(mock.hash(8));
    expect(wallet.state.outputs[0]).toMatchObject({ intentHash: a.intentHash, spentHeight: 8, spentTxIndex: 0, blockTime: blockTime(3) });
    // A row a frame brought: the frame's height, no block time.
    expect(wallet.state.outputs[2]).toEqual({ intentHash: mock.rows[2]!.intentHash, outputNo: mock.rows[2]!.outputNo, tokenType: NIGHT, value: 60n, height: 8, txIndex: 0, blockTime: null, spentHeight: null, spentTxIndex: null, registeredForDustGeneration: false });
    expect(balancesOf(wallet)).toEqual({ [NIGHT]: 40n + 60n, [OTHER_TOKEN]: 3n });
    // The same frame again changes nothing; a height with no message moves the height alone.
    expect(apply(spending)).toEqual({ outcome: "already held", changed: 0 });
    expect(apply(mock.block())).toEqual({ outcome: "applied", changed: 0 });
    expect(wallet.state.height).toBe(9);
    // An output created and spent in one block is added, then marked.
    const both = mock.block({ created: [[11n]] });
    mock.spend(mock.rows.at(-1)!, 10, 1);
    const sameBlock = JSON.parse(both) as { messages: { value: { spent: unknown[]; created: { txIndex: number }[] } }[] };
    sameBlock.messages[0]!.value.spent = [{ ...sameBlock.messages[0]!.value.created[0]!, txIndex: 1 }];
    expect(apply(JSON.stringify(sameBlock))).toEqual({ outcome: "applied", changed: 2 });
    expect(wallet.state.outputs.at(-1)).toMatchObject({ value: 11n, height: 10, spentHeight: 10, spentTxIndex: 1 });
    expect(balancesOf(wallet)).toEqual({ [NIGHT]: 40n + 60n, [OTHER_TOKEN]: 3n });
    // None of these sent a request.
    expect(mock.requests.length).toBe(requests);
    // The rows the frames made are the rows the routes give.
    const fresh = new UnshieldedWallet(new MemoryStorage(), "w/unshielded", ADDRESS, ADDRESS_TEXT);
    await readUnshielded(client, fresh);
    expect(wallet.state.outputs.map((o) => ({ ...o, blockTime: null }))).toEqual(fresh.state.outputs.map((o) => ({ ...o, blockTime: null })));
    expect(wallet.state.height).toBe(fresh.state.height);
    expect(b.spentHeight).toBeNull();
    // The unspent rows the frames brought have no block time, and `changes` does not give them again: the next read
    // asks the outputs route for the times, and takes nothing else of its rows.
    expect(wallet.timeless().map((o) => o.value)).toEqual([60n, 3n]);
    const before = wallet.state.outputs.map((o) => ({ ...o, blockTime: null }));
    const filling = mock.requests.length;
    expect(await readUnshielded(client, wallet)).toMatchObject({ kind: "changes", rows: 0, changed: 2 });
    expect([...new Set(mock.requests.slice(filling).map((r) => r.split(" ")[0]))]).toEqual(["changes", "outputs"]);
    expect(wallet.timeless()).toEqual([]);
    expect(wallet.state.outputs.filter((o) => o.spentHeight === null).map((o) => o.blockTime)).toEqual([blockTime(5), blockTime(8), blockTime(8)]);
    expect(wallet.state.outputs.map((o) => ({ ...o, blockTime: null }))).toEqual(before);
    // With every time held, a read is the changes alone again.
    const asked = mock.requests.length;
    await readUnshielded(client, wallet);
    expect(mock.requests.slice(asked).map((r) => r.split(" ")[0])).toEqual(["changes"]);
  });

  it("that misses a height, is incomplete, or spends an output the wallet does not hold applies nothing: changes is read", async () => {
    const { mock, client, wallet } = alone(7);
    const a = mock.create(3, 0, 100n);
    await readUnshielded(client, wallet);
    const apply = (raw: string) => {
      const frame = readFrame(raw)!;
      return wallet.applyFrame(frame.height!, frame.hash ?? null, frame.unshielded?.[0]);
    };
    // Height 8 never arrived: the frame of 9 is not the next height.
    mock.block({ created: [[5n]] });
    expect(apply(mock.block({ spent: [a] }))).toEqual({ outcome: "gap", changed: 0 });
    expect(wallet.state.height).toBe(7);
    expect(balancesOf(wallet)).toEqual({ [NIGHT]: 100n });
    expect(await readUnshielded(client, wallet)).toMatchObject({ kind: "changes", rows: 2, height: 9 });
    expect(mock.requests.at(-1)).toBe("changes since=7 200");
    expect(balancesOf(wallet)).toEqual({ [NIGHT]: 5n });
    // A block with more changes of the address than a message carries: the message says so and has no rows.
    expect(apply(mock.block({ created: [[1n], [2n], [3n]], incomplete: true }))).toEqual({ outcome: "incomplete", changed: 0 });
    expect(wallet.state.height).toBe(9);
    expect(await readUnshielded(client, wallet)).toMatchObject({ kind: "changes", pages: 2, rows: 3, height: 10 });
    expect(balancesOf(wallet)).toEqual({ [NIGHT]: 11n });
    // A spend of an output the wallet has no row of: its rows are behind.
    const unknown: ChainRow = { intentHash: "ee".repeat(32), outputNo: 0, tokenType: NIGHT, value: 9n, height: 2, txIndex: 0, spentHeight: null, spentTxIndex: null };
    expect(apply(mock.block({ spent: [unknown] }))).toEqual({ outcome: "gap", changed: 0 });
    expect(wallet.state.height).toBe(10);
  });
});

// The wallet itself: the stand-in of mod-shielded at height 7 (the fixture chain's files), and the mock beside it.
const GENESIS = "a1".repeat(32);
const chain = vectorJson("commitments-file/fixture-chain.json") as { heights: { height: number; file: string }[] };
const COMMITMENTS = fromHex(chain.heights[7]!.file);
const NULLIFIERS = drawn(9, 7 * 2 * 7);
const files = { commitments: () => COMMITMENTS, nullifiers: () => NULLIFIERS };

class FakeSocket implements SocketLike {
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean, ms = 8000): Promise<void> {
  for (const started = Date.now(); !condition(); await sleep(10)) if (Date.now() - started > ms) throw new Error("timed out");
}

let base: Platform | undefined;
const platformOf = async (): Promise<Platform> => (base ??= await nodePlatform({ scanThreads: 2 }));

/**
 * A wallet opened from a mnemonic (so it has an unshielded key) against the stand-in of `mod-shielded` at height 7,
 * holding that module's files as a sync leaves them, and a mock of `mod-unshielded` at height 7 for its address.
 */
async function setup() {
  const platform0 = await platformOf();
  const module = new StandInModule("shielded", 7, files, (h) => shieldedManifest(GENESIS, h, files, false), (name, bytes) => etagOfBytes({ genesis: GENESIS, era: 0, module: "mod-shielded", name }, bytes));
  const mock = new MockUnshielded("", 7, module.fetch);
  const sockets: FakeSocket[] = [];
  const storage = new MemoryStorage();
  const platform: Platform = {
    ...platform0,
    storage,
    fetch: mock.fetch,
    openSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  };
  const wallet = await Wallet.open(platform, "http://stand-in", MNEMONIC, { expectedGenesis: GENESIS, dust: false, delayBlocks: 0, heightAheadMs: 10 });
  wallet.shielded.state.genesis = GENESIS;
  wallet.shielded.state.manifest = parseManifest("mod-shielded", await shieldedManifest(GENESIS, 7, files, false));
  wallet.shielded.commitments = COMMITMENTS.slice();
  wallet.shielded.nullifiers = NULLIFIERS.slice();
  wallet.shielded.state.scanned = COMMITMENTS.length / 36;
  wallet.filesAt.shielded = 7;
  const half = wallet.unshielded!;
  mock.address = half.addressText;
  /** Opens the newest socket and delivers what the server answers the wallet's subscriptions with. */
  const open = (unshielded: "subscribed" | "refused"): FakeSocket => {
    const socket = sockets.at(-1)!;
    socket.onopen?.({});
    socket.deliver(JSON.stringify({ type: "subscribed", topics: ["shielded.generations"], height: String(mock.height) }));
    if (unshielded === "subscribed") socket.deliver(JSON.stringify({ type: "subscribed", topics: ["shielded.generations", UNSHIELDED_TOPIC], height: String(mock.height) }));
    else socket.deliver(JSON.stringify({ type: "error", error: { code: "not-found", message: `no topic is named ${UNSHIELDED_TOPIC}` } }));
    return socket;
  };
  /** Until no sync, update or read of the routes is running. */
  const idle = async (): Promise<void> => {
    await until(() => !wallet.busy && !wallet.unshieldedBusy);
    await sleep(30);
    await until(() => !wallet.busy && !wallet.unshieldedBusy);
  };
  const view = () => wallet.view().unshielded!;
  return { module, mock, wallet, half, sockets, storage, platform, open, idle, view };
}

describe("a wallet's unshielded half", () => {
  it("has the address of its unshielded key, and no unshielded half when opened from a Zswap seed", async () => {
    const { wallet, half, platform, view } = await setup();
    try {
      const ledger = platform.ledger;
      // The address is the ledger's address of the verifying key of the Night seed's signing key.
      const keys = wallet.keys;
      expect(half.address).toBe(keys.unshieldedAddress);
      expect(half.address).toMatch(/^[0-9a-f]{64}$/);
      expect(ledger.addressFromKey({ tag: "schnorr", value: keys.unshieldedVerifyingKey! })).toBe(half.address);
      expect(ledger.signatureVerifyingKey({ tag: "schnorr", value: toHex(keys.unshieldedSigningKey!) }).value).toBe(keys.unshieldedVerifyingKey);
      // As text: Bech32m under the network's prefix, which decodes to the same 32 bytes.
      const text = wallet.view().addresses.unshielded!;
      expect(text.startsWith("mn_addr_preprod1")).toBe(true);
      expect(decodeUnshieldedAddress(text, "preprod")).toBe(half.address);
      // That text is what the wallet gives the server, in a request and in the topic's filter.
      expect(half.addressText).toBe(text);
      expect(text).toBe(text.toLowerCase());
      expect(() => decodeUnshieldedAddress(text, "mainnet")).toThrow("the address starts with mn_addr_preprod");
      expect(() => decodeUnshieldedAddress(wallet.view().addresses.shielded, "preprod")).toThrow();
      // Before any read: an address, no row, and whether the server serves the module not known.
      expect(view()).toMatchObject({ address: half.address, served: null, height: null, outputs: [], balances: [], topic: "none", inStep: false });
      const seeded = await Wallet.open(platform, "http://stand-in", toHex(drawn(5, 32)), { expectedGenesis: GENESIS, dust: false });
      try {
        expect(seeded.unshielded).toBeUndefined();
        expect(seeded.view().unshielded).toBeNull();
        expect(await seeded.readUnshielded()).toBeUndefined();
        expect(() => seeded.planSend({ kind: "unshielded", to: text, type: NIGHT, amount: 1n })).toThrow("no unshielded key");
      } finally {
        seeded.close();
      }
      // The same words on Mainnet: the same 32 bytes, written with Mainnet's prefix.
      const main = await Wallet.open(platform, "http://stand-in", MNEMONIC, { network: "mainnet", dust: false });
      try {
        expect(main.unshielded!.address).toBe(half.address);
        expect(main.unshielded!.addressText).toMatch(/^mn_addr1[02-9ac-hj-np-z]+$/);
        expect(decodeUnshieldedAddress(main.unshielded!.addressText, "mainnet")).toBe(half.address);
      } finally {
        main.close();
      }
    } finally {
      wallet.close();
    }
  });

  it("reads its rows at a sync, and shows a balance for each token type", async () => {
    const { wallet, mock, view } = await setup();
    try {
      mock.create(3, 0, 1_000_000n);
      const b = mock.create(5, 1, 400_000n);
      mock.create(6, 0, 77n, OTHER_TOKEN);
      mock.spend(b, 6, 2);
      const report = await wallet.sync();
      expect(report.error).toBeUndefined();
      expect(report.unshielded).toEqual({ served: true, read: { kind: "outputs", pages: 3, rows: 3, changed: 3, height: 7 } });
      // The request names the wallet's address, and is counted with the sync's others.
      expect(report.requests.filter((r) => r.path.startsWith("unshielded/")).map((r) => r.path.replace(/mn_addr_preprod1[0-9a-z]{6}…/, "mn_addr_preprod1…"))).toEqual([
        "unshielded/outputs?address=mn_addr_preprod1…",
        "unshielded/outputs?address=mn_addr_preprod1…&cursor=…",
        "unshielded/changes?address=mn_addr_preprod1…&since=7",
      ]);
      expect(view()).toMatchObject({ served: true, problem: null, height: 7 });
      expect(view().balances).toEqual([
        { type: NIGHT, value: "1000000", spendable: "1000000" },
        { type: OTHER_TOKEN, value: "77", spendable: "77" },
      ]);
      expect(view().outputs.map((o) => [o.value, o.spent])).toEqual([["1000000", false], ["400000", true], ["77", false]]);
      // The next sync reads the changes alone.
      mock.block({ created: [[9n]] });
      const next = await wallet.sync();
      expect(next.unshielded).toEqual({ served: true, read: { kind: "changes", pages: 1, rows: 1, changed: 1, height: 8 } });
      expect(view().balances[0]).toEqual({ type: NIGHT, value: "1000009", spendable: "1000009" });
    } finally {
      wallet.close();
    }
  });

  it("follows the topic: subscribed with its address, read by the routes once, then kept current by the frames", async () => {
    const { wallet, mock, half, sockets, storage, open, idle, view } = await setup();
    try {
      const a = mock.create(3, 0, 100n);
      mock.create(5, 1, 40n);
      const c = mock.create(6, 0, 7n);
      wallet.follow(() => undefined, { tailReadMs: 60, reconnectMs: 15 });
      const socket = open("subscribed");
      // Two subscriptions: the files' topics as before, and the unshielded topic with the address as its filter.
      expect(socket.sent.map((s) => JSON.parse(s))).toEqual([
        { type: "subscribe", topics: ["shielded.generations"] },
        { type: "subscribe", topics: { [UNSHIELDED_TOPIC]: { address: [half.addressText] } } },
      ]);
      await until(() => view().inStep);
      await idle();
      // Every page of outputs once, then changes since its height; any later read is of the changes.
      expect(mock.requests.slice(0, 3)).toEqual(["outputs 200", "outputs cursor 200", "changes since=7 200"]);
      expect(mock.requests.slice(3).every((r) => r === "changes since=7 200")).toBe(true);
      expect(view()).toMatchObject({ served: true, topic: "subscribed", inStep: true, height: 7 });
      expect(view().balances).toEqual([{ type: NIGHT, value: "147", spendable: "147" }]);
      expect(wallet.view().socket).toMatchObject({ unshieldedTopic: "subscribed", unshieldedHeight: 7 });

      // A frame that spends and creates: applied at once. Its new output has no block time, so the routes are read
      // once for it, and the next frame waits for that read.
      const settled = mock.requests.length;
      socket.deliver(mock.block({ created: [[60n]], spent: [a] }));
      expect(half.state.height).toBe(8);
      expect(view().balances).toEqual([{ type: NIGHT, value: "107", spendable: "107" }]);
      socket.deliver(mock.block());
      await until(() => half.state.height === 9);
      await idle();
      expect([...new Set(mock.requests.slice(settled).map((r) => r.split(" ")[0]))]).toEqual(["changes", "outputs"]);
      expect(half.state.outputs.at(-1)).toMatchObject({ value: 60n, height: 8, blockTime: blockTime(8) });
      expect(half.timeless()).toEqual([]);
      // A frame with nothing new of the address: no request.
      const unasked = mock.requests.length;
      socket.deliver(mock.block());
      expect(half.state.height).toBe(10);
      await idle();
      expect(mock.requests.length).toBe(unasked);
      expect(view().inStep).toBe(true);
      const last = wallet.view().socket!.log.at(-3)!;
      expect(last.messages).toEqual([{ topic: UNSHIELDED_TOPIC, height: 8, entries: { created: 1, spent: 1 }, outcome: "applied" }]);
      // The rows and the height the frames moved them to are stored.
      const stored = new UnshieldedWallet(storage, half.prefix, half.address, half.addressText);
      await until(() => wallet.view().socket !== null);
      await sleep(400);
      await stored.load();
      expect(stored.state.outputs.map((o) => o.spentHeight)).toEqual([8, null, null, null]);
      expect(stored.state.outputs.map((o) => o.blockTime !== null)).toEqual([true, true, true, true]);

      // An incomplete message (its rows are not in it): the route is read from the synced height.
      socket.deliver(mock.block({ created: [[1n], [2n]], incomplete: true }));
      expect(view().inStep).toBe(false);
      await until(() => view().inStep);
      await idle();
      // The route's rows carry their block time: the outputs route is not asked.
      const afterIncomplete = mock.requests.slice(unasked);
      expect(afterIncomplete[0]).toBe("changes since=10 200");
      expect(afterIncomplete.every((r) => r.startsWith("changes since="))).toBe(true);
      expect(half.state.height).toBe(11);
      expect(view().balances).toEqual([{ type: NIGHT, value: "110", spendable: "110" }]);

      // A frame that is not the next height: nothing of it is applied, the route is read.
      const beforeGap = mock.requests.length;
      mock.block({ created: [[5n]] });
      socket.deliver(mock.block({ spent: [c] }));
      expect(half.state.height).toBe(11);
      await until(() => view().inStep);
      await idle();
      expect(mock.requests[beforeGap]).toBe("changes since=11 200");
      expect(half.state.height).toBe(13);
      expect(view().balances).toEqual([{ type: NIGHT, value: "108", spendable: "108" }]);
      expect(wallet.view().socket!.gaps).toBeGreaterThanOrEqual(2);

      // The socket closes; the chain moves meanwhile. On the new socket the wallet subscribes again and reads the
      // changes since the height it is synced to: never every output again.
      const beforeClose = mock.requests.length;
      socket.onclose?.({});
      expect(view()).toMatchObject({ topic: "none", inStep: false });
      mock.block({ created: [[1000n]] });
      await until(() => sockets.length > 1);
      const second = open("subscribed");
      expect(JSON.parse(second.sent[1]!)).toEqual({ type: "subscribe", topics: { [UNSHIELDED_TOPIC]: { address: [half.addressText] } } });
      await until(() => view().inStep && half.state.height === 14);
      await idle();
      const afterClose = mock.requests.slice(beforeClose);
      expect(afterClose[0]).toBe("changes since=13 200");
      expect(afterClose.every((r) => r.startsWith("changes since="))).toBe(true);
      expect(view().balances).toEqual([{ type: NIGHT, value: "1108", spendable: "1108" }]);
      // In step again: the next frame applies with no request.
      const quiet = mock.requests.length;
      second.deliver(mock.block());
      expect(half.state.height).toBe(15);
      await idle();
      expect(mock.requests.length).toBe(quiet);
    } finally {
      wallet.close();
    }
  });

  it("marks the outputs of a transfer it sent: in the balance, not spendable, until a row shows them spent or the chain stops taking it", async () => {
    const { wallet, mock, half, storage, open, idle, view } = await setup();
    try {
      const a = mock.create(3, 0, 100n);
      const b = mock.create(5, 1, 40n);
      const c = mock.create(6, 0, 7n);
      await wallet.readUnshielded();
      const record = (hash: string, goodUntil: string, output: ChainRow): SentTransfer => ({ hash, at: "2026-12-01T00:00:00.000Z", kind: "unshielded", type: NIGHT, amount: "1", to: "mn_addr_test1", fee: "1", goodUntil, status: "finalized", positions: [], outputs: [keyOf(output)], change: null });
      const later = new Date(Date.now() + 3_600_000).toISOString();
      const past = new Date(Date.now() - 3_600_000).toISOString();
      // Three transfers sent: one whose output the chain will spend, one the chain stopped taking, one still waiting.
      half.state.outputs[0]!.sentIn = "aa";
      half.state.outputs[1]!.sentIn = "bb";
      half.state.outputs[2]!.sentIn = "cc";
      wallet.transfers = [record("aa", later, a), record("bb", past, b), record("cc", later, c)];
      // Pending outputs stay in the balance and are left out of what a transfer can spend.
      expect(view().balances).toEqual([{ type: NIGHT, value: "147", spendable: "0" }]);
      expect(half.spendable(NIGHT)).toEqual([]);
      expect(view().outputs.map((o) => o.sentIn)).toEqual(["aa", "bb", "cc"]);
      expect(() => chooseOutputs(half.spendable(NIGHT), 1n)).toThrow("less than 1");
      // Block 8 spends the first transfer's output; the wallet reads the route.
      mock.block({ spent: [a] });
      await wallet.readUnshielded();
      expect(wallet.transfers.map((t) => t.settled)).toEqual(["spent", "expired", undefined]);
      expect(half.state.outputs.map((o) => o.sentIn)).toEqual([undefined, undefined, "cc"]);
      expect(half.spendable(NIGHT).map(outputKey)).toEqual([keyOf(b)]);
      expect(view().balances).toEqual([{ type: NIGHT, value: "47", spendable: "40" }]);
      // The marks and the records are stored.
      const stored = new UnshieldedWallet(storage, half.prefix, half.address, half.addressText);
      await stored.load();
      expect(stored.state.outputs.map((o) => o.sentIn)).toEqual([undefined, undefined, "cc"]);
      const key = (await storage.keys("wallet/")).find((k) => k.endsWith("/transfers"))!;
      expect((await storage.get<SentTransfer[]>(key))!.map((t) => t.settled)).toEqual(["spent", "expired", undefined]);
      // A mark survives a read of every output again (rows dropped, the mark kept in memory).
      half.state.height = null;
      await wallet.readUnshielded();
      expect(half.state.outputs.map((o) => o.sentIn)).toEqual([undefined, undefined, "cc"]);
      // The third transfer's output is spent by a frame of the topic: settled by the frame. The one read after it is
      // for the block time of the output the frame created.
      wallet.follow(() => undefined, { tailReadMs: 60, reconnectMs: 15 });
      const socket = open("subscribed");
      await until(() => view().inStep);
      await idle();
      const requests = mock.requests.length;
      socket.deliver(mock.block({ spent: [c], created: [[3n]] }));
      await until(() => wallet.transfers[2]!.settled === "spent");
      expect(half.state.outputs.map((o) => o.sentIn)).toEqual([undefined, undefined, undefined, undefined]);
      expect(view().balances).toEqual([{ type: NIGHT, value: "43", spendable: "43" }]);
      await until(() => half.timeless().length === 0);
      expect([...new Set(mock.requests.slice(requests).map((r) => r.split(" ")[0]))]).toEqual(["changes", "outputs"]);
    } finally {
      wallet.close();
    }
  });

  it("against a server without the module says so, and its shielded half syncs and follows as before", async () => {
    const { wallet, mock, module, half, open, idle, view } = await setup();
    try {
      mock.served = false;
      const report = await wallet.sync();
      // The sync passed: the missing module is the unshielded half's own state, not the sync's error.
      expect(report.error).toBeUndefined();
      expect(report.unshielded).toEqual({ served: false });
      expect(view()).toMatchObject({ served: false, problem: null, height: null, outputs: [], balances: [] });
      expect(wallet.view().shielded.height).toBe(7);
      expect(mock.requests).toEqual(["outputs 404"]);
      // A transfer of unshielded tokens is refused before anything is built.
      expect(() => wallet.planSend({ kind: "unshielded", to: wallet.view().addresses.unshielded!, type: NIGHT, amount: 1n })).toThrow("does not serve unshielded tokens");
      // The socket: the files' topics are held, the unshielded topic is refused, and the routes are not asked again
      // by updates or by a timer.
      wallet.follow(() => undefined, { tailReadMs: 60, reconnectMs: 15 });
      const socket = open("refused");
      await until(() => wallet.view().socket?.unshieldedTopic === "refused");
      await idle();
      expect(wallet.view().socket).toMatchObject({ state: "connected", unshieldedTopic: "refused" });
      const asked = mock.requests.length;
      expect(mock.requests.every((r) => r === "outputs 404")).toBe(true);
      await sleep(250);
      expect(mock.requests.length).toBe(asked);
      expect(view().served).toBe(false);
      // A frame of the files' topic is still followed.
      const before = module.requests.length;
      socket.deliver(JSON.stringify({ type: "height", height: "8", messages: [] }));
      await sleep(50);
      expect(wallet.view().socket!.frames).toBe(1);
      expect(module.requests.length).toBe(before);
      // The next sync asks once more: a server that gains the module is found then.
      mock.served = true;
      mock.create(3, 0, 5n);
      expect((await wallet.sync()).unshielded).toMatchObject({ served: true });
      expect(view().balances).toEqual([{ type: NIGHT, value: "5", spendable: "5" }]);
      expect(half.served).toBe(true);
    } finally {
      wallet.close();
    }
  });

  it("against a server that serves mod-unshielded only, shows shielded tokens and Dust unavailable and follows the unshielded topic", async () => {
    const platform0 = await platformOf();
    // Every path but the unshielded routes answers 404, as a server without mod-shielded and mod-dust does.
    const mock = new MockUnshielded("", 7);
    const sockets: FakeSocket[] = [];
    const asked: string[] = [];
    const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      asked.push(new URL(String(input)).pathname);
      return mock.fetch(input, init);
    }) as typeof globalThis.fetch;
    const platform: Platform = {
      ...platform0,
      storage: new MemoryStorage(),
      fetch,
      openSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    };
    const wallet = await Wallet.open(platform, "http://stand-in", MNEMONIC, { delayBlocks: 0, heightAheadMs: 10 });
    try {
      mock.address = wallet.unshielded!.addressText;
      mock.create(3, 0, 5n);
      const report = await wallet.sync();
      // Not an error: the two modules are not served, and the unshielded half read its rows.
      expect(report.error).toBeUndefined();
      expect(wallet.view().served).toEqual({ shielded: false, dust: false });
      expect(report.unshielded).toMatchObject({ served: true });
      expect(wallet.view().unshielded!.balances).toEqual([{ type: NIGHT, value: "5", spendable: "5" }]);
      expect(asked.filter((p) => !p.startsWith("/unshielded/"))).toEqual(["/shielded/file/commitments", "/dust/file/spends"]);
      // An update asks neither module again.
      asked.length = 0;
      expect((await wallet.update()).error).toBeUndefined();
      expect(asked.filter((p) => !p.startsWith("/unshielded/"))).toEqual([]);
      // A transfer is refused before anything is built: no Dust pays the fee.
      expect(wallet.view().send.feeReady).toBe(false);
      // The socket: no subscription to the files' topics, the unshielded topic only; the open socket is the connection.
      wallet.follow(() => undefined, { tailReadMs: 60, reconnectMs: 15 });
      const socket = sockets.at(-1)!;
      socket.onopen?.({});
      expect(socket.sent.map((m) => JSON.parse(m))).toEqual([{ type: "subscribe", topics: { [UNSHIELDED_TOPIC]: { address: [wallet.unshielded!.addressText] } } }]);
      expect(wallet.view().socket).toMatchObject({ state: "connected" });
      socket.deliver(JSON.stringify({ type: "subscribed", topics: [UNSHIELDED_TOPIC], height: "7" }));
      await until(() => wallet.view().unshielded!.inStep);
      // A frame of the next height that pays the address is applied at once; the routes are then read once for the
      // new output's block time.
      const before = mock.requests.length;
      socket.deliver(mock.block({ created: [[2n]] }));
      expect(wallet.view().unshielded!.height).toBe(8);
      await until(() => wallet.unshielded!.timeless().length === 0);
      expect([...new Set(mock.requests.slice(before).map((r) => r.split(" ")[0]))]).toEqual(["changes", "outputs"]);
      expect(wallet.view().unshielded!.balances).toEqual([{ type: NIGHT, value: "7", spendable: "7" }]);
      expect(asked.filter((p) => !p.startsWith("/unshielded/"))).toEqual([]);
    } finally {
      wallet.close();
    }
  });

  it("against a server that serves the routes and refuses the topic reads the changes about every tail-read time", async () => {
    const { wallet, mock, half, open, view } = await setup();
    try {
      mock.create(3, 0, 100n);
      wallet.follow(() => undefined, { tailReadMs: 60, reconnectMs: 15 });
      open("refused");
      await until(() => view().served === true && half.state.height === 7);
      expect(view()).toMatchObject({ topic: "refused", inStep: false });
      // No frame is delivered: the block is found by the next read of the route.
      mock.block({ created: [[11n]] });
      await until(() => half.state.height === 8);
      expect(view().balances).toEqual([{ type: NIGHT, value: "111", spendable: "111" }]);
      expect(mock.requests.filter((r) => r.startsWith("outputs"))).toHaveLength(1);
      expect(mock.requests.at(-1)).toBe("changes since=7 200");
    } finally {
      wallet.close();
    }
  });

  it("takes a refusal that names unshielded.changes as the topic's, also before the files' acknowledgement", async () => {
    const { wallet, mock, sockets, view } = await setup();
    try {
      mock.create(3, 0, 100n);
      // No timed read within the test's time: the read that follows is the refusal's own.
      wallet.follow(() => undefined, { tailReadMs: 60_000, reconnectMs: 60_000 });
      const socket = sockets.at(-1)!;
      socket.onopen?.({});
      // A refusal that names another topic, before any acknowledgement, is not the unshielded topic's.
      socket.deliver(JSON.stringify({ type: "error", error: { code: "not-found", message: "no topic is named dust.generations" } }));
      expect(wallet.view().socket?.unshieldedTopic).toBe("none");
      // The server's refusal of the topic, in its words, ahead of the files' acknowledgement.
      socket.deliver(JSON.stringify({ type: "error", error: { code: "not-found", message: `no topic is named ${UNSHIELDED_TOPIC}` } }));
      expect(wallet.view().socket?.unshieldedTopic).toBe("refused");
      await until(() => view().served === true);
    } finally {
      wallet.close();
    }
  });

  it("keeps a failure of the unshielded read out of the sync's error", async () => {
    const { wallet, mock, view } = await setup();
    try {
      mock.create(3, 0, 100n);
      mock.failAt = 1;
      const report = await wallet.sync();
      expect(report.error).toBeUndefined();
      expect(report.unshielded).toMatchObject({ served: null, error: expect.stringContaining("a failure of the test") });
      expect(view()).toMatchObject({ served: null, problem: expect.stringContaining("a failure of the test"), outputs: [] });
      delete mock.failAt;
      expect((await wallet.sync()).unshielded).toMatchObject({ served: true });
      expect(view().problem).toBeNull();
    } finally {
      wallet.close();
    }
  });
});

describe("the unshielded part of a transfer", () => {
  const output = (seed: number, outputNo: number, value: bigint, extra: Partial<UnshieldedOutput> = {}): UnshieldedOutput => ({ intentHash: toHex(drawn(2000 + seed, 32)), outputNo, tokenType: NIGHT, value, height: seed, txIndex: 0, blockTime: null, spentHeight: null, spentTxIndex: null, ...extra });

  it("spends the smallest output that holds the amount, or the largest first", () => {
    const outputs = [output(1, 0, 5n), output(2, 0, 50n), output(3, 1, 20n), output(4, 0, 7n)];
    const values = (amount: bigint) => chooseOutputs(outputs, amount).map((o) => o.value);
    expect(values(6n)).toEqual([7n]);
    expect(values(50n)).toEqual([50n]);
    expect(values(60n)).toEqual([50n, 20n]);
    expect(values(82n)).toEqual([50n, 20n, 7n, 5n]);
    expect(() => chooseOutputs(outputs, 83n)).toThrow("hold 82, less than 83");
    expect(() => chooseOutputs(outputs, 0n)).toThrow("must be positive");
  });

  it("builds an offer of the wallet's outputs, the payment and the change, signed with the key of its address", async () => {
    const { ledger, kernel } = await platformOf();
    const keys = await keysFromSecret(ledger, kernel, MNEMONIC);
    const other = await keysFromSecret(ledger, kernel, OTHER_MNEMONIC);
    const network = "preprod";
    const recipient = decodeUnshieldedAddress(addressesOf(other, network).unshielded!, network);
    expect(recipient).toBe(other.unshieldedAddress);
    const held = [output(1, 0, 700n), output(2, 1, 500n), output(3, 0, 90n), output(4, 0, 5000n, { sentIn: "aa" })];
    // What the Send screen does: from the outputs with no mark, the ones that pay the amount.
    const chosen = chooseOutputs(held.filter((o) => o.sentIn === undefined), 1000n);
    expect(chosen.map((o) => o.value)).toEqual([700n, 500n]);
    const ttl = new Date(Date.now() + 3_600_000);
    const transfer = unshieldedTransfer(ledger, keys, { outputs: chosen, recipient, amount: 1000n, ttl });
    expect(transfer.type).toBe(NIGHT);
    expect(transfer.change).toBe(200n);
    expect(transfer.inputs).toEqual(chosen.map((o) => ({ intentHash: o.intentHash, outputNo: o.outputNo, value: o.value })));

    const check = (transaction: ReturnType<typeof ledger.Transaction.fromParts>): void => {
      // The ledger's own check, signatures verified. Balancing is off: no Dust pays the fee here.
      const strictness = new ledger.WellFormedStrictness();
      strictness.enforceBalancing = false;
      strictness.verifySignatures = true;
      transaction.bind().wellFormed(ledger.LedgerState.blank(network), strictness, new Date());
    };
    const unsigned = () => ledger.Transaction.fromParts(network, undefined, undefined, unshieldedTransfer(ledger, keys, { outputs: chosen, recipient, amount: 1000n, ttl }).intent);
    // Without signatures the ledger refuses it.
    expect(() => check(unsigned())).toThrow(/signatures/);

    const signed = signUnshielded(ledger, keys, ledger.Transaction.fromParts(network, undefined, undefined, transfer.intent));
    const intent = signed.intents!.get(UNSHIELDED_SEGMENT)!;
    const offer = intent.guaranteedUnshieldedOffer!;
    expect(intent.ttl.getTime()).toBe(Math.floor(ttl.getTime() / 1000) * 1000);
    // The inputs: each output in full, owned by the wallet's verifying key. The ledger orders them itself.
    const byHash = <T extends { intentHash: string }>(list: readonly T[]) => [...list].sort((x, y) => x.intentHash.localeCompare(y.intentHash));
    expect(byHash(offer.inputs.map((i) => ({ intentHash: i.intentHash, outputNo: i.outputNo, value: i.value, type: i.type, owner: i.owner })))).toEqual(
      byHash(chosen.map((o) => ({ intentHash: o.intentHash, outputNo: o.outputNo, value: o.value, type: NIGHT, owner: { tag: "schnorr", value: keys.unshieldedVerifyingKey } }))),
    );
    // The outputs: the payment to the recipient's address, the change to this wallet's.
    const byValue = <T extends { value: bigint }>(list: readonly T[]) => [...list].sort((x, y) => Number(x.value - y.value));
    expect(byValue(offer.outputs.map((o) => ({ value: o.value, owner: o.owner, type: o.type })))).toEqual([
      { value: 200n, owner: keys.unshieldedAddress, type: NIGHT },
      { value: 1000n, owner: recipient, type: NIGHT },
    ]);
    // One signature an input, and the ledger verifies them.
    expect(offer.signatures).toHaveLength(2);
    expect(() => check(signed)).not.toThrow();

    // The fee's intent goes in a segment of its own: the signatures still verify with it merged in, and an intent in
    // the offer's segment cannot be merged.
    const feeIntent = (segment: number) => ledger.Transaction.fromParts(network).addIntent({ tag: "specific", value: segment }, ledger.Intent.new(ttl));
    const withFee = signed.merge(feeIntent(FEE_SEGMENT));
    expect([...withFee.intents!.keys()].sort()).toEqual([UNSHIELDED_SEGMENT, FEE_SEGMENT]);
    expect(() => check(withFee)).not.toThrow();
    expect(() => signed.merge(feeIntent(UNSHIELDED_SEGMENT))).toThrow();

    // A signature of another key: refused by the wallet before it is put in, and by the ledger when put in.
    const wrong: WalletKeys = { ...keys, unshieldedSigningKey: other.unshieldedSigningKey! };
    expect(() => signUnshielded(ledger, wrong, unsigned())).toThrow("does not verify against the wallet's unshielded key");
    const forged = unsigned();
    const forgedIntents = forged.intents!;
    const forgedIntent = forgedIntents.get(UNSHIELDED_SEGMENT)!;
    const signature = new ledger.SignatureEnabled(ledger.signData({ tag: "schnorr", value: toHex(other.unshieldedSigningKey!) }, forgedIntent.signatureData(UNSHIELDED_SEGMENT)));
    forgedIntent.guaranteedUnshieldedOffer = forgedIntent.guaranteedUnshieldedOffer!.addSignatures([signature, signature]);
    forgedIntents.set(UNSHIELDED_SEGMENT, forgedIntent);
    forged.intents = forgedIntents;
    expect(() => check(forged)).toThrow(/signature/);
  });

  it("pays the whole of its outputs with no change, and refuses what it cannot build", async () => {
    const { ledger, kernel } = await platformOf();
    const keys = await keysFromSecret(ledger, kernel, MNEMONIC);
    const recipient = "5a".repeat(32);
    const ttl = new Date(Date.now() + 3_600_000);
    const whole = unshieldedTransfer(ledger, keys, { outputs: [output(1, 0, 700n)], recipient, amount: 700n, ttl });
    expect(whole.change).toBeNull();
    expect(whole.intent.guaranteedUnshieldedOffer!.outputs.map((o) => ({ value: o.value, owner: o.owner }))).toEqual([{ value: 700n, owner: recipient }]);
    const build = (outputs: UnshieldedOutput[], amount: bigint) => () => unshieldedTransfer(ledger, keys, { outputs, recipient, amount, ttl });
    expect(build([], 1n)).toThrow("no output to spend");
    expect(build([output(1, 0, 700n)], 701n)).toThrow("not between 1 and the outputs' 700");
    expect(build([output(1, 0, 700n), output(2, 0, 5n, { tokenType: OTHER_TOKEN })], 1n)).toThrow("more than one token type");
    expect(build([output(1, 0, 700n, { spentHeight: 9, spentTxIndex: 0 })], 1n)).toThrow("already spent");
    // A wallet with no unshielded key (opened from a Zswap seed) builds and signs nothing.
    const seeded = await keysFromSecret(ledger, kernel, toHex(drawn(5, 32)));
    expect(() => unshieldedTransfer(ledger, seeded, { outputs: [output(1, 0, 700n)], recipient, amount: 1n, ttl })).toThrow("no unshielded key");
  });
});
