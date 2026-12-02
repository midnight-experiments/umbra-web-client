import { describe, expect, it } from "vitest";

import type { WalletKeys } from "../src/keys.js";
import { fromHex, toHex } from "../src/lib/bytes.js";
import { etagOfBytes } from "../src/lib/etag.js";
import { ModuleClient } from "../src/net/http.js";
import { Meter } from "../src/net/meter.js";
import { nodePlatform } from "../src/platform/node.js";
import type { Platform } from "../src/platform/types.js";
import { MemoryStorage } from "../src/storage/storage.js";
import { DEFAULT_OPTIONS, Restart, type SyncContext, type UpdateHow } from "../src/sync/common.js";
import { ShieldedWallet, updateShielded } from "../src/sync/shielded.js";
import { vectorJson } from "./helpers.js";
import { drawn, shieldedManifest, StandInModule } from "./stand-in.js";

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
    options: { ...DEFAULT_OPTIONS, expectedGenesis: GENESIS },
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

/** An update with the socket down (no step to take): the tails, the scan, nothing more for nothing found. */
const DOWN: UpdateHow = { sync: false, inStep: false, tails: true, delay: 0 };
/** An update that must put the files in step (the socket up, out of step), after reading the tails. */
const STEP: UpdateHow = { sync: false, inStep: true, tails: true, delay: 0 };
/** The manifest alone and the files to its counts, as when a topic message in step was the tails. */
const TO_COUNTS: UpdateHow = { sync: false, inStep: true, tails: false, delay: 0 };
const watchShielded = async (ctx: SyncContext, w: ShieldedWallet) => {
  const before = w.commitmentsHeld + w.nullifiersHeld;
  const result = await updateShielded(ctx, w, DOWN);
  expect(result.summary).toBeUndefined();
  return w.commitmentsHeld + w.nullifiersHeld - before;
};
const stepShielded = async (ctx: SyncContext, w: ShieldedWallet) => {
  const result = await updateShielded(ctx, w, TO_COUNTS);
  expect(result.summary?.calls).toBe(false);
  return result.filesAt;
};

const held = (w: ShieldedWallet) => ({ commitments: toHex(w.commitments), nullifiers: toHex(w.nullifiers), roots: toHex(w.roots) });
const at = (h: number) => ({ commitments: toHex(files.commitments(h)), nullifiers: toHex(files.nullifiers(h)), roots: toHex(files.paths(h)) });

describe("the files of the update path against a stand-in mod-shielded", () => {
  it("an update that finds nothing reads the tails alone with the socket down, and a manifest with no mask or call to get in step", async () => {
    const module = new StandInModule("mod-shielded", 8, files, (h) => shieldedManifest(GENESIS, h, files), etagIn(GENESIS));
    const wallet = walletAt(3);
    const down = await updateShielded(await context(module), wallet, DOWN);
    expect(down.summary).toBeUndefined();
    expect(down.filesAt).toBeNull();
    expect(down.height).toBe(8);
    expect(module.lines().map((l) => l.split(" ")[0]).sort()).toEqual(["mod-shielded/file/commitments", "mod-shielded/file/nullifiers", "mod-shielded/file/paths"]);
    module.height = 9;
    const before = module.requests.length;
    const step = await updateShielded(await context(module), wallet, STEP);
    expect(step.summary?.calls).toBe(false);
    expect(step.filesAt).toBe(9);
    expect(step.reasons).toEqual([]);
    const lines = module.lines(before);
    expect(lines.filter((l) => l.includes("/file/")).length).toBe(3);
    expect(lines.filter((l) => !l.includes("/file/"))).toEqual(["mod-shielded/manifest 200"]);
    expect(held(wallet)).toEqual(at(9));
  });

  it("brings the files to a manifest ahead of them by closed ranges, and reads no file for one equal to them", async () => {
    const module = new StandInModule("mod-shielded", 6, files, (h) => shieldedManifest(GENESIS, h, files), etagIn(GENESIS));
    const wallet = walletAt(3);
    // The tails are not read (a topic message in step would have been them): the manifest, then closed ranges.
    expect(await stepShielded(await context(module), wallet)).toBe(6);
    expect(held(wallet)).toEqual(at(6));
    const c = count(3).commitments * 36;
    const n = count(3).nullifiers * 7;
    expect(module.lines().sort()).toEqual(
      [
        "mod-shielded/manifest 200",
        `mod-shielded/file/commitments bytes=${c}-${count(6).commitments * 36 - 1} 206`,
        `mod-shielded/file/nullifiers bytes=${n}-${count(6).nullifiers * 7 - 1} 206`,
        `mod-shielded/file/paths bytes=32-${2 * 32 - 1} 206`,
      ].sort(),
    );
    // Equal: the manifest alone.
    const before = module.requests.length;
    expect(await stepShielded(await context(module), wallet)).toBe(6);
    expect(module.lines(before)).toEqual(["mod-shielded/manifest 200"]);
  });

  it("keeps everything it holds past a manifest behind its files, and is then at no known height", async () => {
    const module = new StandInModule("mod-shielded", 8, files, (h) => shieldedManifest(GENESIS, h, files), etagIn(GENESIS));
    const wallet = walletAt(3);
    // The tails: open ranges, no If-Match, each copy checked against its ETag.
    const log: string[] = [];
    const ctx = await context(module, log);
    expect(await watchShielded(ctx, wallet)).toBe(count(8).commitments - count(3).commitments + count(8).nullifiers - count(3).nullifiers);
    expect(held(wallet)).toEqual(at(8));
    expect(module.requests.every((r) => r.ifMatch === null && r.range?.endsWith("-") === true)).toBe(true);
    expect(ctx.meter.phases.find((p) => p.phase === "shielded · files")?.note).toContain("etag checked: commitments, nullifiers, paths");
    // A server behind the files (another behind one address): nothing is read and nothing dropped.
    module.manifestHeight = 6;
    const before = module.requests.length;
    expect(await stepShielded(await context(module), wallet)).toBeNull();
    expect(module.lines(before)).toEqual(["mod-shielded/manifest 200"]);
    expect(held(wallet)).toEqual(at(8));
  });

  it("takes a 416 of the size held as nothing new, the copy checked against its ETag", async () => {
    const module = new StandInModule("mod-shielded", 5, files, (h) => shieldedManifest(GENESIS, h, files), etagIn(GENESIS));
    const wallet = walletAt(5);
    const ctx = await context(module);
    expect(await watchShielded(ctx, wallet)).toBe(0);
    expect(module.requests.map((r) => r.status)).toEqual([416, 416, 416]);
    expect(ctx.meter.phases[0]?.note).toContain("etag checked: commitments, nullifiers, paths");
  });

  it("appends nothing of a read whose ETag the copy does not give, reads the manifest, and reads the file again from its start", async () => {
    const module = new StandInModule("mod-shielded", 8, files, (h) => shieldedManifest(GENESIS, h, files), etagIn(GENESIS));
    const wallet = walletAt(6);
    wallet.commitments[5]! ^= 1;
    const log: string[] = [];
    await watchShielded(await context(module, log), wallet);
    expect(held(wallet)).toEqual(at(8));
    const lines = module.lines();
    expect(lines.slice(3)).toEqual(["mod-shielded/manifest 200", "mod-shielded/file/commitments bytes=0- 206"]);
    expect(log.join("\n")).toMatch(/file\/commitments as held.*nothing of it kept, reading the manifest/);
  });

  it("reads the manifest after a 416 below the bytes held, and starts again for another chain", async () => {
    // A file shorter than the copy, of the same chain: read again from its start.
    const shorter = new StandInModule("mod-shielded", 6, files, (h) => shieldedManifest(GENESIS, h, files), etagIn(GENESIS));
    const wallet = walletAt(8);
    await watchShielded(await context(shorter), wallet);
    expect(held(wallet)).toEqual(at(6));
    expect(shorter.lines().slice(3)).toContain("mod-shielded/manifest 200");

    // Another chain: the files' ETags hash its genesis, the manifest names it, and the path starts again from nothing:
    // what was held is dropped, the manifest is read first, and the files from their first byte.
    const other = new StandInModule("mod-shielded", 8, files, (h) => shieldedManifest(OTHER, h, files), etagIn(OTHER));
    const mine = walletAt(6);
    const log: string[] = [];
    const ctx = await context(other, log);
    await updateShielded({ ...ctx, options: { ...ctx.options, expectedGenesis: undefined } }, mine, DOWN);
    expect(log.join("\n")).toMatch(/starting again: the server's genesis is not the copy's/);
    expect(mine.state.genesis).toBe(OTHER);
    expect(held(mine)).toEqual(at(8));
    const lines = other.lines();
    const restart = lines.indexOf("mod-shielded/manifest 200", 4);
    expect(lines.slice(restart + 1, restart + 4).map((l) => l.split(" ")[1]).sort()).toEqual(["bytes=0-", "bytes=0-", "bytes=0-"]);
    expect(Restart).toBeDefined();
  });

  it("does not check a copy held from a start date's pointer", async () => {
    const module = new StandInModule("mod-shielded", 8, files, (h) => shieldedManifest(GENESIS, h, files), etagIn(GENESIS));
    const wallet = new ShieldedWallet(new MemoryStorage(), "dated");
    wallet.state.genesis = GENESIS;
    wallet.state.start = [400, 100];
    wallet.state.scanned = 400;
    const ctx = await context(module);
    await watchShielded(ctx, wallet);
    expect(toHex(wallet.commitments)).toBe(toHex(files.commitments(8).subarray(400 * 36)));
    expect(module.lines().filter((l) => l.includes("file/")).map((l) => l.split(" ")[1])).toEqual(expect.arrayContaining([`bytes=${400 * 36}-`, `bytes=${100 * 7}-`, "bytes=0-"]));
    expect(ctx.meter.phases[0]?.note).toContain("etag checked: paths");
  });
});
