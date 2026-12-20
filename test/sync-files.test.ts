import { describe, expect, it } from "vitest";

import type { WalletKeys } from "../src/keys.js";
import { fromHex, toHex } from "../src/lib/bytes.js";
import { etagOfBytes } from "../src/lib/etag.js";
import { parseManifest } from "../src/lib/umbradb.js";
import { ModuleClient } from "../src/net/http.js";
import { Meter } from "../src/net/meter.js";
import { nodePlatform } from "../src/platform/node.js";
import type { Platform } from "../src/platform/types.js";
import { deleteUnder, MemoryStorage } from "../src/storage/storage.js";
import { DEFAULT_OPTIONS, type SyncContext, TargetGone, type UpdateHow } from "../src/sync/common.js";
import { ShieldedWallet, updateShielded } from "../src/sync/shielded.js";
import { vectorJson } from "./helpers.js";
import { drawn, shieldedManifest, StandInModule, zeroDecodes } from "./stand-in.js";

const GENESIS = "ab".repeat(32);
const OTHER = "cd".repeat(32);

/** A test chain of mod-shielded: at height h, 100 h + 50 commitments, 40 h + 10 nullifiers, the full groups' roots. */
const COMMITMENTS = drawn(1, 36 * 2000);
const NULLIFIERS = drawn(2, 7 * 1000);
const ROOTS = drawn(3, 32 * 10);
const etagIn = (genesis: string) => (name: string, bytes: Uint8Array) => etagOfBytes({ genesis, era: 0, module: "mod-shielded", name }, bytes);
const count = (h: number) => ({ commitments: 100 * h + 50, nullifiers: 40 * h + 10 });
const files = {
  commitments: (h: number) => COMMITMENTS.subarray(0, count(h).commitments * 36),
  nullifiers: (h: number) => NULLIFIERS.subarray(0, count(h).nullifiers * 7),
  paths: (h: number) => ROOTS.subarray(0, Math.floor(count(h).commitments / 256) * 32),
};

let shared: Platform | undefined;
async function context(module: StandInModule, log: string[] = []): Promise<SyncContext> {
  shared ??= await nodePlatform({ scanThreads: 2 });
  const secret = fromHex(vectorJson("commitments-file/scan.json").wallets[0].secret);
  const meter = new Meter();
  return {
    platform: shared,
    client: new ModuleClient("http://stand-in", "mod-shielded", module.fetch, meter),
    meter,
    keys: { scanSecret: secret } as unknown as WalletKeys,
    options: { ...DEFAULT_OPTIONS, expectedGenesis: GENESIS, heightAheadMs: 10 },
    log: (text) => log.push(text),
  };
}

/** A wallet that holds the chain's files of height h from byte 0, scanned. */
function walletAt(h: number): ShieldedWallet {
  const wallet = new ShieldedWallet(new MemoryStorage(), "test");
  wallet.state.genesis = GENESIS;
  wallet.commitments = files.commitments(h).slice();
  wallet.nullifiers = files.nullifiers(h).slice();
  wallet.roots = files.paths(h).slice();
  wallet.state.scanned = count(h).commitments;
  return wallet;
}

/** An update at target height T that finds nothing to read privately: every file as of T, the scan, nothing more. */
const update = (target: number): UpdateHow => ({ sync: false, tails: true, delay: 0, target, privateRead: true });

const held = (w: ShieldedWallet) => ({ commitments: toHex(w.commitments), nullifiers: toHex(w.nullifiers), roots: toHex(w.roots) });
const at = (h: number) => ({ commitments: toHex(files.commitments(h)), nullifiers: toHex(files.nullifiers(h)), roots: toHex(files.paths(h)) });
const stand = (height: number, genesis = GENESIS) => new StandInModule("shielded", height, files, (h) => shieldedManifest(genesis, h, files), etagIn(genesis));
/** No request of an update or a sync goes to the latest manifest's route. */
const noLatestManifest = (module: StandInModule) => expect(module.requests.filter((r) => r.path === "shielded/manifest")).toEqual([]);

describe("the files of the update path, every file as of one target height, against a stand-in mod-shielded", () => {
  it("reads every file's missing bytes as of T, with no manifest when nothing is to be read privately", async () => {
    const module = stand(8);
    const wallet = walletAt(3);
    const result = await updateShielded(await context(module), wallet, update(8));
    expect(result.summary).toBeUndefined();
    expect(result.filesAt).toBe(8);
    expect(wallet.state.filesHeight).toBe(8);
    expect(held(wallet)).toEqual(at(8));
    expect(module.lines().sort()).toEqual(
      [`shielded/8/file/commitments bytes=${count(3).commitments * 36}- 206`, `shielded/8/file/nullifiers bytes=${count(3).nullifiers * 7}- 206`, "shielded/8/file/paths bytes=32- 206"].sort(),
    );
    expect(module.requests.every((r) => r.ifMatch === null)).toBe(true);
    noLatestManifest(module);
  });

  it("keeps every file at T when a block lands while the files are read: none at T + 1", async () => {
    const module = stand(8);
    module.afterFileAnswer = (n) => {
      if (n === 1) module.height = 9;
    };
    const wallet = walletAt(3);
    await updateShielded(await context(module), wallet, update(8));
    expect(held(wallet)).toEqual(at(8));
    expect(module.requests.every((r) => r.path.startsWith("shielded/8/file/"))).toBe(true);
  });

  it("asks again on 409 height-ahead until the server reaches T", async () => {
    const module = stand(8);
    let refusals = 0;
    module.onAhead = (n) => {
      refusals = n;
      if (n === 9) module.height = 9;
    };
    const wallet = walletAt(3);
    const ctx = await context(module);
    const result = await updateShielded(ctx, wallet, update(9));
    expect(refusals).toBe(9);
    expect(result.filesAt).toBe(9);
    expect(held(wallet)).toEqual(at(9));
    // Three files, each refused three times before the server reached 9.
    expect(module.requests.filter((r) => r.status === 409).length).toBe(9);
    expect(ctx.meter.phases.find((p) => p.phase === "shielded · files")?.note).toContain("as of height 9");
  });

  it("throws TargetGone on 410 height-gone: the wallet takes a newer T for every file", async () => {
    const module = stand(40);
    const wallet = walletAt(3);
    const error = await updateShielded(await context(module), wallet, update(12)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TargetGone);
    expect((error as TargetGone).latest).toBe(40);
    expect(held(wallet)).toEqual(at(3));
  });

  it("a first update with no genesis reads the files first, then the manifest of T, and checks every file against it", async () => {
    const module = stand(8);
    const wallet = new ShieldedWallet(new MemoryStorage(), "first");
    const ctx = await context(module);
    const result = await updateShielded(ctx, wallet, update(8));
    expect(wallet.state.genesis).toBe(GENESIS);
    expect(held(wallet)).toEqual(at(8));
    expect(result.summary?.calls).toBe(false);
    const lines = module.lines();
    expect(lines.slice(0, 3).every((l) => l.startsWith("shielded/8/file/"))).toBe(true);
    expect(lines[3]).toBe("shielded/8/manifest 200");
    expect(ctx.meter.phases.find((p) => p.phase === "shielded · files")?.note).toContain("etag checked: none");
    expect(ctx.meter.phases.find((p) => p.phase === "shielded · check")?.note).toContain("commitments, nullifiers, paths");
    noLatestManifest(module);
  });

  it("takes a 416 of the size held as nothing new, the copy checked against T's ETag", async () => {
    const module = stand(5);
    const wallet = walletAt(5);
    const ctx = await context(module);
    await updateShielded(ctx, wallet, update(5));
    expect(module.requests.map((r) => r.status)).toEqual([416, 416, 416]);
    expect(ctx.meter.phases[0]?.note).toContain("etag checked: commitments, nullifiers, paths");
  });

  it("an update after a topic message reads the group roots as of T before the check: a group filled since they were read", async () => {
    // The roots were read at 5 (two full groups); messages brought the commitments and nullifiers to 8, where a third
    // group is full, and a candidate of height 8 is due. A message carries no group roots.
    const module = stand(8);
    const wallet = walletAt(8);
    wallet.roots = files.paths(5).slice();
    wallet.state.manifest = parseManifest("mod-shielded", await shieldedManifest(GENESIS, 5, files));
    const position = count(8).commitments - 1;
    wallet.state.candidates = [{ position, entry: files.commitments(8).slice(position * 36, (position + 1) * 36), tries: 0 }];
    const ctx = await context(module);
    const result = await updateShielded({ ...ctx, platform: { ...ctx.platform, ipir: zeroDecodes(ctx.platform.ipir) } }, wallet, { ...update(8), tails: false });
    expect(result.summary?.calls).toBe(true);
    expect(held(wallet)).toEqual(at(8));
    // The one file read: the group roots, from the bytes held, as of T.
    expect(module.lines().filter((l) => l.includes("/file/"))).toEqual([`shielded/8/file/paths bytes=${files.paths(5).length}- 206`]);
    expect(ctx.meter.phases.find((p) => p.phase === "shielded · check")?.note).toContain("commitments, nullifiers, paths");
  });

  it("appends nothing of a read whose ETag the copy does not give, reads the manifest of T, and reads the file again from its start", async () => {
    const module = stand(8);
    const wallet = walletAt(6);
    wallet.commitments[5]! ^= 1;
    const log: string[] = [];
    await updateShielded(await context(module, log), wallet, update(8));
    expect(held(wallet)).toEqual(at(8));
    expect(module.lines().slice(3)).toEqual(["shielded/8/manifest 200", "shielded/8/file/commitments bytes=0- 206"]);
    expect(log.join("\n")).toMatch(/file\/commitments as held.*nothing of it kept, reading the manifest of height 8/);
    noLatestManifest(module);
  });

  it("starts again from nothing for another chain: its files from their first byte, then the manifest of T", async () => {
    const other = stand(8, OTHER);
    const mine = walletAt(6);
    const log: string[] = [];
    const ctx = await context(other, log);
    await updateShielded({ ...ctx, options: { ...ctx.options, expectedGenesis: undefined } }, mine, update(8));
    expect(log.join("\n")).toMatch(/starting again: the server's genesis is not the copy's/);
    expect(mine.state.genesis).toBe(OTHER);
    expect(held(mine)).toEqual(at(8));
    noLatestManifest(other);
  });

  it("does not check a copy held from a start date's pointer", async () => {
    const module = stand(8);
    const wallet = new ShieldedWallet(new MemoryStorage(), "dated");
    wallet.state.genesis = GENESIS;
    wallet.state.start = [400, 100];
    wallet.state.scanned = 400;
    const ctx = await context(module);
    await updateShielded(ctx, wallet, update(8));
    expect(toHex(wallet.commitments)).toBe(toHex(files.commitments(8).subarray(400 * 36)));
    expect(module.lines().map((l) => l.split(" ")[1])).toEqual(expect.arrayContaining([`bytes=${400 * 36}-`, `bytes=${100 * 7}-`, "bytes=0-"]));
    expect(ctx.meter.phases[0]?.note).toContain("etag checked: paths");
  });
  it("a new chain's update that fails leaves storage as it was, and the half goes back to the chain it held", async () => {
    // The wallet holds chain GENESIS, saved. The server now serves another chain, and fails after the wallet dropped
    // what it held in memory and read the new files.
    const storage = new MemoryStorage();
    const wallet = new ShieldedWallet(storage, "kept");
    wallet.state.genesis = GENESIS;
    wallet.state.manifest = parseManifest("mod-shielded", await shieldedManifest(GENESIS, 6, files));
    wallet.commitments = files.commitments(6).slice();
    wallet.nullifiers = files.nullifiers(6).slice();
    wallet.roots = files.paths(6).slice();
    wallet.state.scanned = count(6).commitments;
    await wallet.save();
    const stored = async () => Object.fromEntries(await Promise.all((await storage.keys("kept/")).map(async (key) => [key, await storage.get<unknown>(key)])));
    const before = await stored();
    const other = stand(8, OTHER);
    let manifests = 0;
    const failing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      // The first manifest shows the other chain; the one the files are then checked against fails.
      if (String(input).endsWith("/8/manifest") && ++manifests > 1) return new Response(JSON.stringify({ error: { code: "internal", message: "down" } }), { status: 500 });
      return other.fetch(input, init);
    }) as typeof fetch;
    const log: string[] = [];
    const ctx = await context(other, log);
    const snapshot = wallet.snapshot();
    const error = await updateShielded({ ...ctx, client: new ModuleClient("http://stand-in", "mod-shielded", failing, ctx.meter), options: { ...ctx.options, expectedGenesis: undefined } }, wallet, update(8)).catch((e: unknown) => e);
    expect(String(error)).toMatch(/500 internal/);
    expect(log.join("\n")).toMatch(/starting again: the server's genesis is not the copy's/);
    // In memory the half dropped its chain and holds the files read since, unsaved; storage was not touched.
    expect(wallet.state.genesis).toBe("");
    expect(wallet.state.manifest).toBeNull();
    expect(held(wallet)).toEqual(at(8));
    expect(await stored()).toEqual(before);
    wallet.restore(snapshot);
    expect(wallet.state.genesis).toBe(GENESIS);
    expect(held(wallet)).toEqual(at(6));
    // The update run again, the server answering: the other chain's files are saved, and nothing of the first is left.
    await updateShielded({ ...(await context(other)), options: { ...ctx.options, expectedGenesis: undefined } }, wallet, update(8));
    expect(wallet.state.genesis).toBe(OTHER);
    const after = await stored();
    expect(toHex(after["kept/commitments"] as Uint8Array)).toBe(toHex(files.commitments(8)));
    // No manifest is kept before a private read: the first chain's state, masks and groups are deleted with the save.
    expect(Object.keys(after).sort()).toEqual(["kept/commitments", "kept/nullifiers", "kept/roots"]);
  });

  it("a save is every value or none", async () => {
    const storage = new MemoryStorage();
    await storage.set("a/one", 1);
    await storage.set("a/two", 2);
    // A function cannot be copied into the store: nothing of the change is kept.
    await expect(storage.apply([{ key: "a/one", value: 10 }, { key: "a/two", deleted: true }, { key: "a/three", value: () => 0 }])).rejects.toThrow();
    expect([await storage.get("a/one"), await storage.get("a/two"), await storage.get("a/three")]).toEqual([1, 2, undefined]);
    await storage.apply([{ key: "a/one", value: 10 }, { key: "a/two", deleted: true }]);
    expect([await storage.get("a/one"), await storage.get("a/two")]).toEqual([10, undefined]);
  });
  it("deletes everything stored for a wallet, from every server, and nothing of another wallet's", async () => {
    const storage = new MemoryStorage();
    for (const key of ["wallet/aa11/server-one/shielded/state", "wallet/aa11/server-one/reports", "wallet/aa11/server-two/dust/map", "wallet/aa1/server-one/shielded/state", "wallet/bb22/server-one/transfers"]) await storage.set(key, key);
    await deleteUnder(storage, "wallet/aa11/");
    expect((await storage.keys("wallet/")).sort()).toEqual(["wallet/aa1/server-one/shielded/state", "wallet/bb22/server-one/transfers"]);
    // Nothing stored: nothing to do.
    await deleteUnder(storage, "wallet/aa11/");
    expect((await storage.keys("wallet/")).length).toBe(2);
  });
});
