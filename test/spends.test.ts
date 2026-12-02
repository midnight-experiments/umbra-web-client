import { describe, expect, it } from "vitest";

import type { WalletKeys } from "../src/keys.js";
import { toHex } from "../src/lib/bytes.js";
import { etagOfBytes } from "../src/lib/etag.js";
import { decodeSpendChunks, encodeSpendChunk, SPEND_CHUNK_ENTRIES, type SpendFileEntry, spendEntryOf, spendIndexEntry } from "../src/lib/umbradb.js";
import { ModuleClient } from "../src/net/http.js";
import { Meter } from "../src/net/meter.js";
import type { Platform } from "../src/platform/types.js";
import { MemoryStorage } from "../src/storage/storage.js";
import { DEFAULT_OPTIONS, type SyncContext, targetGone, TargetGone } from "../src/sync/common.js";
import { DustWallet, readSpendsTail, withChunks } from "../src/sync/dust.js";
import { drawn, StandInModule } from "./stand-in.js";

const GENESIS = "ef".repeat(32);
const ERA = 3_348_434;

/** 13,000 spends: entry i a drawn nullifier, a declared time, a fee and a rising position; ten a block from height 100. */
const ENTRIES: SpendFileEntry[] = Array.from({ length: 13_000 }, (_, i) => spendEntryOf(drawn(i + 1, 32), 1_700_000_000 + i, BigInt((i % 7) * 1000), 2 * i + 1));
const heightOf = (i: number) => 100 + Math.floor(i / 10);

/** The spend file and its index when it holds `n` entries: chunks of 4,096, the last one still filling. */
function spendFile(n: number): { bytes: Uint8Array; index: Uint8Array } {
  const chunks: Uint8Array[] = [];
  const index: Uint8Array[] = [];
  let at = 0;
  for (let first = 0; first < n; first += SPEND_CHUNK_ENTRIES) {
    const chunk = encodeSpendChunk(first, heightOf(first), ENTRIES.slice(first, Math.min(n, first + SPEND_CHUNK_ENTRIES)));
    index.push(spendIndexEntry(at));
    chunks.push(chunk);
    at += chunk.length;
  }
  const join = (parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  };
  return { bytes: join(chunks), index: join(index) };
}

const etagOf = (name: string, bytes: Uint8Array) => etagOfBytes({ genesis: GENESIS, era: ERA, module: "mod-dust", name }, bytes);

/** A stand-in mod-dust whose spend file holds `entries.n` entries at each request; answers of at most `limit` bytes. */
function server(entries: { n: number }, limit?: number, perHeight?: (h: number) => number): StandInModule {
  const n = (h: number) => (perHeight === undefined ? entries.n : perHeight(h));
  return new StandInModule(
    "mod-dust",
    0,
    { spends: (h) => spendFile(n(h)).bytes, "spends-chunks": (h) => spendFile(n(h)).index },
    async () => ({}),
    etagOf,
    limit === undefined ? {} : { limit },
  );
}

function context(module: StandInModule): SyncContext {
  const meter = new Meter();
  return {
    platform: {} as Platform,
    client: new ModuleClient("http://stand-in", "mod-dust", module.fetch, meter),
    meter,
    keys: {} as WalletKeys,
    options: DEFAULT_OPTIONS,
    log: () => undefined,
  };
}

function freshWallet(storage = new MemoryStorage(), start = 0): DustWallet {
  const wallet = new DustWallet(storage, "dust");
  wallet.state.genesis = GENESIS;
  wallet.state.eraFirstHeight = ERA;
  wallet.state.start = [start, 0];
  wallet.spends = { ...wallet.spends, first: start };
  wallet.spendsStored = start;
  return wallet;
}

/** The entries `wallet` holds in memory, against the generated ones from its first. */
function expectEntries(wallet: DustWallet, n: number): void {
  const s = wallet.spends;
  expect(s.first + s.prefixes.length).toBe(n);
  for (const i of [s.first, Math.floor((s.first + n) / 2), n - 1].filter((i) => i >= s.first && i < n)) {
    const e = ENTRIES[i]!;
    const word = (e.prefix[0]! | (e.prefix[1]! << 8) | (e.prefix[2]! << 16) | (e.prefix[3]! << 24)) >>> 0;
    expect(s.prefixes[i - s.first]).toBe(word);
    expect(s.positions[i - s.first]).toBe(e.position);
    expect(s.declaredTimes[i - s.first]).toBe(e.declaredTime);
    expect(s.fees[i - s.first]).toBe(e.fee);
  }
}

describe("the spend file read from the chunk still filling, kept as its bytes", () => {
  it("reads at each height from its chunk's start, holds the file's entries, and checks the bytes kept", async () => {
    const entries = { n: 0 };
    const module = server(entries, 40_000);
    const wallet = freshWallet();
    for (const n of [0, 3, 4095, 4096, 4096, 4097, 9000, 12288, 12290, 13_000]) {
      entries.n = n;
      const from = module.requests.length;
      const read = await readSpendsTail(context(module), wallet);
      expectEntries(wallet, n);
      expect(toHex(wallet.spendBytes)).toBe(toHex(spendFile(n).bytes));
      // Its own etag over the bytes as kept, when a read of the file reached its end.
      if (module.requests.slice(from).some((r) => r.path.endsWith("/spends"))) expect(read.checked).toBe(true);
      const lines = module.lines(from);
      const chunk = Math.floor(wallet.spendsStored === n ? (n - read.added) / SPEND_CHUNK_ENTRIES : 0);
      expect(lines[0]).toBe(`mod-dust/file/spends-chunks bytes=${chunk * 8}- ${lines[0]!.endsWith("416") ? 416 : 206}`);
      // A further range of one read names the first answer's ETag.
      const spends = module.requests.slice(from).filter((r) => r.path.endsWith("/spends"));
      expect(spends.slice(0, 1).every((r) => r.ifMatch === null)).toBe(true);
      expect(spends.slice(1).every((r) => r.ifMatch !== null)).toBe(true);
    }
    // 4,096 entries and no new spend: the index has no entry for chunk 1, and the file is not read.
    entries.n = 4096;
    const lone = freshWallet();
    await readSpendsTail(context(module), lone);
    const from = module.requests.length;
    await readSpendsTail(context(module), lone);
    expect(module.lines(from)).toEqual(["mod-dust/file/spends-chunks bytes=8- 416"]);
  });

  it("stores the bytes alone and decodes them at a start", async () => {
    const entries = { n: 9000 };
    const storage = new MemoryStorage();
    const wallet = freshWallet(storage);
    await readSpendsTail(context(server(entries)), wallet);
    wallet.state.manifest = null;
    await wallet.save();
    expect((await storage.keys("dust/")).sort()).toEqual(["dust/generation-roots", "dust/map", "dust/masks", "dust/roots", "dust/spend-bytes", "dust/state"]);
    const again = new DustWallet(storage, "dust");
    await again.load();
    expectEntries(again, 9000);
    expect(again.spendsStored).toBe(9000);
    expect(again.spendOffsets).toEqual(wallet.spendOffsets);
    // A store of the earlier layout (the entries decoded, no version) is dropped.
    await storage.set("dust/state", { ...wallet.state, version: undefined });
    const old = new DustWallet(storage, "dust");
    await old.load();
    expect(old.state.genesis).toBe("");
    expect(await storage.keys("dust/")).toEqual([]);
  });

  it("holds a topic's entries in memory only, and a read of the file keeps those past its end", async () => {
    const entries = { n: 4100 };
    const module = server(entries);
    const wallet = freshWallet();
    await readSpendsTail(context(module), wallet);
    // A message brings entries 4,100 to 4,109 as a chunk of their own: in memory, not in the bytes kept.
    const [chunk] = decodeSpendChunks(encodeSpendChunk(4100, heightOf(4100), ENTRIES.slice(4100, 4110)));
    wallet.spends = withChunks(wallet.spends, wallet.spendsHeld, [chunk!]);
    expectEntries(wallet, 4110);
    expect(wallet.spendsStored).toBe(4100);
    expect(toHex(wallet.spendBytes)).toBe(toHex(spendFile(4100).bytes));
    // The file read at 4,105: the bytes kept are the file's, the entries past it in memory stay.
    entries.n = 4105;
    await readSpendsTail(context(module), wallet);
    expect(toHex(wallet.spendBytes)).toBe(toHex(spendFile(4105).bytes));
    expectEntries(wallet, 4110);
  });

  it("reads again from the chunk's start when a block rewrites it between two answers", async () => {
    const entries = { n: 6000 };
    const module = server(entries, 20_000);
    const wallet = freshWallet();
    await readSpendsTail(context(module), wallet);
    entries.n = 12_000;
    let grown = false;
    module.afterFileAnswer = () => {
      // After the first answer of the spends read, a block adds entries to the chunk still filling.
      if (!grown && module.requests.at(-1)?.path.endsWith("/spends") === true) {
        grown = true;
        entries.n = 12_100;
      }
    };
    const from = module.requests.length;
    await readSpendsTail(context(module), wallet);
    expect(module.requests.slice(from).map((r) => r.status)).toContain(412);
    expectEntries(wallet, 12_100);
    expect(toHex(wallet.spendBytes)).toBe(toHex(spendFile(12_100).bytes));
  });

  it("reads a wallet's spends from a start date's chunk, unchecked", async () => {
    const entries = { n: 9000 };
    const module = server(entries);
    const wallet = freshWallet(new MemoryStorage(), 4096);
    const read = await readSpendsTail(context(module), wallet);
    expect(read.checked).toBe(false);
    expect(module.lines()[0]).toBe("mod-dust/file/spends-chunks bytes=8- 206");
    const start = Number(new DataView(spendFile(9000).index.buffer).getBigUint64(8, true));
    expect(wallet.state.spendsFrom).toBe(start);
    expect(module.lines()[1]).toBe(`mod-dust/file/spends bytes=${start}- 206`);
    expectEntries(wallet, 9000);
    expect(toHex(wallet.spendBytes)).toBe(toHex(spendFile(9000).bytes.subarray(start)));
  });

  it("reads spends as of a target height, and a file whose bytes of that height are gone is a target gone", async () => {
    // 100 spends a height: at height h the file holds 100 h entries.
    const module = server({ n: 0 }, 30_000, (h) => 100 * h);
    module.height = 95;
    const wallet = freshWallet();
    await readSpendsTail(context(module), wallet, 90);
    expectEntries(wallet, 9000);
    expect(module.requests.every((r) => r.path.startsWith("mod-dust/90/file/"))).toBe(true);
    // As of 94, while the chunk still filling has changed since: the server keeps spends of its latest height only.
    module.currentOnly.add("spends");
    const error = await readSpendsTail(context(module), wallet, 94).catch((e: unknown) => e);
    const gone = targetGone(error, 94);
    expect(gone).toBeInstanceOf(TargetGone);
    expect(gone?.latest).toBe(95);
    expectEntries(wallet, 9000);
  });
});
