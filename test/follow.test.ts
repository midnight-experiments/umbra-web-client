import { createHash } from "node:crypto";

import * as L from "@midnightntwrk/ledger-v9";
import { describe, expect, it, vi } from "vitest";

import { fromHex, toHex } from "../src/lib/bytes.js";
import { etagOfBytes } from "../src/lib/etag.js";
import { parseManifest } from "../src/lib/umbradb.js";
import { readChanges } from "../src/net/unshielded.js";
import { nodePlatform } from "../src/platform/node.js";
import type { Platform, SocketLike } from "../src/platform/types.js";
import { MemoryStorage } from "../src/storage/storage.js";
import type { Submission } from "../src/send/node.js";
import type { PreparedTransfer, TransferReview } from "../src/send/transfer.js";
import type { DustChain } from "../src/sync/dust.js";
import type { UnshieldedOutput } from "../src/sync/unshielded.js";
import { isSpent } from "../src/sync/shielded.js";
import { readFrame, type SentTransfer, type SyncReport, Wallet } from "../src/wallet.js";
import { vectorJson } from "./helpers.js";
import { LedgerWorld, prove } from "./ledger-world.js";
import { drawn, shieldedManifest, StandInModule, zeroDecodes } from "./stand-in.js";

/** A node for `submitSend`: the test sets the answer; unset, the submission goes to the node as it would. */
const node = vi.hoisted(() => ({ answer: undefined as undefined | ((onStatus?: (status: string) => void) => Promise<Submission>) }));
vi.mock("../src/send/transfer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/send/transfer.js")>();
  return {
    ...actual,
    submitPrepared: (...args: Parameters<typeof actual.submitPrepared>) => node.answer?.(args[3]) ?? actual.submitPrepared(...args),
  };
});

const GENESIS = "a1".repeat(32);

/**
 * A test chain of mod-shielded: the fixture chain's commitments file at heights 0 to 7 (5, 5, 7, 9, 11, 14, 15 entries
 * at 1 to 7), then one entry a height, a copy of the fixture's entry `COPIED[h − 8]`; two nullifiers a height. Wallet A
 * of the scan's vector matches the fixture's entries 0, 1, 2, 6, 8, 9, 11, 12 and 13, so its matches after height 7 are
 * at heights 8 and 12 (copies of 6 and 8); the others are wallet B's.
 */
const chain = vectorJson("commitments-file/fixture-chain.json") as { heights: { height: number; file: string }[] };
const FIXTURE = fromHex(chain.heights[7]!.file);
const COPIED = [6, 3, 14, 14, 8, 14, 14, 14];
const NULLIFIERS = drawn(9, 7 * 40);
function commitments(h: number): Uint8Array {
  if (h <= 7) return fromHex(chain.heights[h]!.file);
  const out = new Uint8Array(FIXTURE.length + 36 * (h - 7));
  out.set(FIXTURE);
  for (let k = 8; k <= h; k++) out.set(FIXTURE.subarray(36 * COPIED[k - 8]!, 36 * COPIED[k - 8]! + 36), FIXTURE.length + 36 * (k - 8));
  return out;
}
const files = { commitments, nullifiers: (h: number) => NULLIFIERS.subarray(0, 7 * 2 * h) };
const SECRET = fromHex(vectorJson("commitments-file/scan.json").wallets[0].secret);

/** A height's message of `shielded.generations`, as the topic sends it: the height's new bytes of each file. */
function frame(h: number): string {
  const grown = (name: keyof typeof files) => toHex(files[name](h).subarray(files[name](h - 1).length));
  return JSON.stringify({ type: "height", messages: [{ topic: "shielded.generations", value: { height: h, entries: { commitments: grown("commitments"), nullifiers: grown("nullifiers") } } }] });
}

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

/**
 * A wallet (shielded only) of the scan vector's wallet A against a stand-in at `height`, holding the chain's files of
 * `at` as a sync leaves them (scanned, nothing pending, in step at `at`), and its sockets.
 */
async function setup(height: number, at: number, delayBlocks: number, options: { readonly secret?: string; readonly dust?: boolean; readonly wrap?: (inner: typeof fetch, module: StandInModule) => typeof fetch } = {}) {
  base ??= await nodePlatform({ scanThreads: 2 });
  const module = new StandInModule("shielded", height, files, (h) => shieldedManifest(GENESIS, h, files, false), (name, bytes) => etagOfBytes({ genesis: GENESIS, era: 0, module: "mod-shielded", name }, bytes));
  const sockets: FakeSocket[] = [];
  const storage = new MemoryStorage();
  const platform: Platform = {
    ...base,
    ipir: zeroDecodes(base.ipir),
    // A store of its own: every test's wallet has the same keys and address.
    storage,
    fetch: options.wrap?.(module.fetch, module) ?? module.fetch,
    openSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  };
  const wallet = await Wallet.open(platform, "http://stand-in", options.secret ?? toHex(drawn(5, 32)), { expectedGenesis: GENESIS, dust: options.dust ?? false, delayBlocks, heightAheadMs: 10 });
  // A copy: closing a wallet zeroes its keys.
  (wallet.keys as { scanSecret: Uint8Array }).scanSecret = SECRET.slice();
  wallet.shielded.state.genesis = GENESIS;
  wallet.shielded.state.manifest = parseManifest("mod-shielded", await shieldedManifest(GENESIS, at, files, false));
  wallet.shielded.commitments = files.commitments(at).slice();
  wallet.shielded.nullifiers = files.nullifiers(at).slice();
  wallet.shielded.state.scanned = files.commitments(at).length / 36;
  wallet.filesAt.shielded = at;
  /** Follows, the socket open and subscribed: in step at `at`. */
  const follow = (): FakeSocket => {
    wallet.follow(() => undefined, { tailReadMs: 60, reconnectMs: 15 });
    const socket = sockets.at(-1)!;
    socket.onopen?.({});
    socket.deliver(JSON.stringify({ type: "subscribed" }));
    return socket;
  };
  /** The requests since `from`, without their ranges, as `path status`. */
  const kinds = (from: number) => module.lines(from).map((l) => l.replace(/ bytes=\S+/, ""));
  /** No request of an update or a sync goes to the latest manifest's route. */
  const noLatestManifest = () => expect(module.requests.filter((r) => r.path === "shielded/manifest")).toEqual([]);
  const candidates = () => wallet.shielded.state.candidates.map((c) => c.position);
  return { module, wallet, sockets, follow, kinds, candidates, noLatestManifest, storage, platform };
}

/** A `height` frame of `shielded.generations` with the entries given, as hex. */
const frameOf = (h: number, entries: Record<string, string>): string => JSON.stringify({ type: "height", messages: [{ topic: "shielded.generations", value: { height: h, entries } }] });

/** Whether the requests hold what a private read of `mod-shielded` with no `paths` sends: the manifest, the masks of `commitments`, its call. */
const isRead = (lines: string[]) => lines.some((l) => /^shielded\/\d+\/manifest 200$/.test(l)) && lines.some((l) => /\/\d+\/masks\/commitments\/0\/0 200/.test(l)) && lines.some((l) => /\/\d+\/query\/commitments 200/.test(l));

/** Until a call was answered and the wallet's update ended. */
async function readDone(module: StandInModule, wallet: Wallet): Promise<void> {
  await until(() => module.requests.some((r) => r.path.includes("/query/") && r.status !== 0));
  await until(() => !wallet.busy);
}

describe("one update path: what the scan finds is read after the delay, whatever brought it", () => {
  it("in step, delay 0: a message with nothing of the wallet's sends nothing; one with a candidate is read at once", async () => {
    const { module, wallet, follow, kinds, candidates } = await setup(7, 7, 0);
    try {
      const socket = follow();
      await sleep(150);
      expect(module.requests).toEqual([]);
      // Height 8 holds a copy of the wallet's entry: incoming, then the manifest, the masks, the call at once.
      module.height = 8;
      socket.deliver(frame(8));
      expect(candidates()).toEqual([15]);
      await readDone(module, wallet);
      expect(isRead(kinds(0))).toBe(true);
      expect(kinds(0).some((l) => l.includes("/file/"))).toBe(false);
      // A zero answer settles nothing: the candidate stays incoming, read once.
      expect(wallet.shielded.state.candidates.map((c) => [c.position, c.tries])).toEqual([[15, 1]]);
      expect(wallet.reports.at(-1)?.kind).toBe("update");
      // Height 9, nothing of the wallet's: nothing is sent.
      const after = module.requests.length;
      module.height = 9;
      socket.deliver(frame(9));
      await sleep(200);
      expect(module.requests.length).toBe(after);
    } finally {
      wallet.close();
    }
  });

  it("in step, delay 3: the candidate of height 8 is read once three more heights have passed", async () => {
    const { module, wallet, follow, kinds } = await setup(7, 7, 3);
    try {
      const socket = follow();
      expect(wallet.view().readIn).toBeNull();
      for (const h of [8, 9, 10]) {
        module.height = h;
        socket.deliver(frame(h));
        await sleep(120);
        expect(module.requests, `after height ${h}`).toEqual([]);
        // The blocks left before the private read, counted down as the heights arrive: 3, 2, 1.
        expect(wallet.view().readIn, `after height ${h}`).toBe(11 - h);
      }
      module.height = 11;
      socket.deliver(frame(11));
      await readDone(module, wallet);
      expect(isRead(kinds(0))).toBe(true);
      expect(wallet.shielded.state.foundAt).toBeUndefined();
      // Read once: the candidate a zero answer did not settle waits for no delay.
      expect(wallet.view().shielded.pending).toBe(1);
      expect(wallet.view().readIn).toBeNull();
    } finally {
      wallet.close();
    }
  });

  it("the socket down, delay 0: a round whose tails hold a candidate goes on to the manifest, masks and call", async () => {
    const { module, wallet, follow, sockets, kinds, candidates } = await setup(7, 7, 0);
    try {
      follow();
      module.height = 8;
      const refusing = setInterval(() => {
        for (const s of sockets.slice(1)) if (s.onclose !== null) s.onclose({});
      }, 5);
      sockets[0]!.onclose?.({});
      await readDone(module, wallet);
      clearInterval(refusing);
      const lines = kinds(0);
      // The server's height (a 416 of the latest route), every file as of it, then the read at that height.
      expect(lines[0]).toBe("shielded/file/commitments 416");
      expect(lines.slice(1, 3).sort()).toEqual(["shielded/8/file/commitments 206", "shielded/8/file/nullifiers 206"]);
      expect(lines[3]).toBe("shielded/8/manifest 200");
      expect(isRead(lines)).toBe(true);
      expect(candidates()).toEqual([15]);
    } finally {
      wallet.close();
    }
  });

  it("the socket down, delay 2: the heights of the tail answers (X-Umbra-Height) count the delay", async () => {
    const { module, wallet, follow, sockets, kinds } = await setup(7, 7, 2);
    try {
      follow();
      const refusing = setInterval(() => {
        for (const s of sockets.slice(1)) if (s.onclose !== null) s.onclose({});
      }, 5);
      module.height = 8;
      sockets[0]!.onclose?.({});
      // Rounds at heights 8 and 9: tails alone, the candidate found at 8 not yet due.
      await until(() => wallet.reports.filter((r) => r.kind === "update").length >= 2);
      module.height = 9;
      await until(() => wallet.reports.filter((r) => r.kind === "update").length >= 4);
      expect(kinds(0).every((l) => l.includes("/file/"))).toBe(true);
      expect(wallet.shielded.state.foundAt).toBe(8);
      // Height 10: due.
      module.height = 10;
      await readDone(module, wallet);
      clearInterval(refusing);
      expect(isRead(kinds(0))).toBe(true);
    } finally {
      wallet.close();
    }
  });

  it("a missed height runs an update: tails, the manifest to get in step, and the masks and call only for a candidate", async () => {
    // Nothing of the wallet's in heights 10 and 11: tails, the manifest, in step; no masks, no call.
    const quiet = await setup(9, 9, 0);
    try {
      const socket = quiet.follow();
      quiet.module.height = 11;
      socket.deliver(frame(11));
      await until(() => quiet.wallet.filesAt.shielded === 11);
      // Nothing found: every file as of the message's height, with no request for the server's height; no manifest, no
      // masks, no call. In step at 11.
      expect(quiet.kinds(0).sort()).toEqual(["shielded/11/file/commitments 206", "shielded/11/file/nullifiers 206"]);
    } finally {
      quiet.wallet.close();
    }
    // Height 12 holds the wallet's entry and the message of 13 comes first: the update reads it.
    const found = await setup(11, 11, 0);
    try {
      const socket = found.follow();
      found.module.height = 13;
      socket.deliver(frame(13));
      await readDone(found.module, found.wallet);
      await until(() => found.wallet.filesAt.shielded === 13);
      expect(isRead(found.kinds(0))).toBe(true);
      expect(found.kinds(0)).toContain("shielded/13/manifest 200");
      expect(found.kinds(0).filter((l) => l.startsWith("shielded/file/"))).toEqual([]);
      expect(found.candidates()).toEqual([19]);
      found.noLatestManifest();
    } finally {
      found.wallet.close();
    }
  });

  it("a return after a minute away is an update: tails alone for nothing new, the private read for a candidate", async () => {
    const { module, wallet, kinds, candidates } = await setup(9, 9, 0);
    try {
      const idle = await wallet.update();
      expect(idle.kind).toBe("update");
      expect(kinds(0).sort()).toEqual(["shielded/9/file/commitments 416", "shielded/9/file/nullifiers 416", "shielded/file/commitments 416"]);
      module.height = 12;
      const before = module.requests.length;
      const read = await wallet.update();
      expect(isRead(kinds(before))).toBe(true);
      expect(candidates()).toEqual([19]);
      // A sync, on the user's request, reads at once whatever was found: here nothing new, its call all the same.
      const sync = module.requests.length;
      const report = await wallet.sync();
      expect(report.kind).toBe("incremental");
      expect(kinds(sync).some((l) => /\/query\/commitments/.test(l))).toBe(true);
      expect(kinds(sync)).toContain("shielded/12/manifest 200");
    } finally {
      wallet.close();
    }
  });

  it("while the socket is down, tail rounds go on through refused reconnects; once back, one update puts the files in step", async () => {
    const { module, wallet, follow, sockets, kinds } = await setup(9, 9, 0);
    try {
      follow();
      module.height = 10;
      const cut = module.requests.length;
      let refusing = true;
      const refuse = setInterval(() => {
        for (const s of sockets.slice(1)) if (refusing && s.onclose !== null && s.sent.length === 0) s.onclose({});
      }, 5);
      sockets[0]!.onclose?.({});
      await until(() => wallet.reports.filter((r) => r.kind === "update").length >= 3);
      refusing = false;
      clearInterval(refuse);
      expect(sockets.length).toBeGreaterThan(5);
      // Counted apart: the updates run while the socket is down, and none yet to get in step.
      const down = wallet.view().socket!;
      expect(down.tailReads).toBeGreaterThanOrEqual(3);
      expect(down.steps).toBe(0);
      expect(kinds(cut).every((l) => l.includes("/file/"))).toBe(true);
      // Back: a socket that connected again is a missed height: tails, the manifest, in step; nothing more after.
      const opened = sockets.length;
      await until(() => sockets.length > opened);
      module.height = 11;
      const back = module.requests.length;
      const socket = sockets.at(-1)!;
      socket.onopen?.({});
      socket.deliver(JSON.stringify({ type: "subscribed" }));
      await until(() => wallet.filesAt.shielded === 11);
      // The files as of the server's height, nothing else: they are then in step at 11.
      expect(kinds(back).every((l) => l.includes("/file/"))).toBe(true);
      // One update with the socket up, to get in step.
      expect(wallet.view().socket!.steps).toBe(1);
      const settled = module.requests.length;
      socket.deliver(frame(11));
      await sleep(250);
      expect(module.requests.length).toBe(settled);
      expect(module.requests.some((r) => r.path.includes("/masks/") || r.path.includes("/query/") || r.path.endsWith("/manifest"))).toBe(false);
    } finally {
      wallet.close();
    }
  });

  it("a target height that left the window (410 height-gone) is followed by a newer one, every file read as of it", async () => {
    const { module, wallet, kinds, noLatestManifest } = await setup(40, 9, 0);
    try {
      // A topic's height of 12 while the server's window is 21 to 40: the files are read as of 40.
      const report = await wallet.update({ tails: true, height: 12 });
      expect(report.error).toBeUndefined();
      expect(report.log.join("\n")).toMatch(/every file read again as of height 40/);
      expect(wallet.filesAt.shielded).toBe(40);
      expect(kinds(0).filter((l) => / 410$/.test(l)).length).toBeGreaterThan(0);
      expect(kinds(0).filter((l) => / 20[06]$/.test(l)).every((l) => l.startsWith("shielded/40/"))).toBe(true);
      noLatestManifest();
    } finally {
      wallet.close();
    }
  });
  it("a missed message's height above the server's is dropped at its first 409, and no later sync asks for it", async () => {
    const { module, wallet, follow, kinds } = await setup(11, 9, 0);
    try {
      const socket = follow();
      // A frame names a height no server reached: a missed height, whose update reads every file as of it.
      socket.deliver(frameOf(1011, { commitments: "", nullifiers: "" }));
      await until(() => wallet.filesAt.shielded === 11);
      await until(() => !wallet.busy);
      // Each file refused once as of 1,011, then read as of the server's committed height: no height asked again.
      expect(kinds(0).sort()).toEqual([
        "shielded/1011/file/commitments 409",
        "shielded/1011/file/nullifiers 409",
        "shielded/11/file/commitments 206",
        "shielded/11/file/nullifiers 206",
      ]);
      expect(wallet.reports.at(-1)?.error).toBeUndefined();
      expect(wallet.reports.at(-1)?.log.join("\n")).toMatch(/height 1011 is above the server's committed height 11: every file read again as of height 11/);
      // The frame's height is the wallet's clock, not a height it asks a server for: a sync takes the server's.
      expect(wallet.height).toBe(1011);
      const before = module.requests.length;
      const report = await wallet.sync();
      expect(report.error).toBeUndefined();
      expect(kinds(before)[0]).toBe("shielded/file/commitments 416");
      expect(kinds(before).some((l) => l.includes("/1011/"))).toBe(false);
      expect(kinds(before)).toContain("shielded/11/manifest 200");
    } finally {
      wallet.close();
    }
  });

  it("after a gap, the update targets the latest message that did not apply", async () => {
    const { module, wallet, follow, kinds } = await setup(12, 12, 0);
    try {
      const socket = follow();
      module.height = 15;
      // 14 is past the next height (a gap); 15 arrives before the update starts, while the files are at no known height.
      socket.deliver(frame(14));
      socket.deliver(frame(15));
      await until(() => wallet.filesAt.shielded === 15);
      expect(kinds(0).sort()).toEqual(["shielded/15/file/commitments 206", "shielded/15/file/nullifiers 206"]);
    } finally {
      wallet.close();
    }
  });

  it("a frame that breaks the schema applies nothing, is logged unreadable, and an update at the server's height follows", async () => {
    // What a frame must hold to be read.
    expect(readFrame("not JSON")).toBeUndefined();
    expect(readFrame(JSON.stringify({ type: "height", messages: {} }))).toBeUndefined();
    expect(readFrame(JSON.stringify({ type: "height", messages: [{ topic: "shielded.generations", value: { entries: {} } }] }))).toBeUndefined();
    expect(readFrame(JSON.stringify({ type: "height", messages: [{ value: { height: 3, entries: {} } }] }))).toBeUndefined();
    expect(readFrame(frameOf(10, { commitments: "AB".repeat(36) }))).toBeUndefined();
    expect(readFrame(JSON.stringify({ type: "height", messages: [{ topic: "dust.generations", value: { height: 3, entries: { spends: "00" } } }] }))).toBeUndefined();
    expect(readFrame(JSON.stringify({ type: "subscribed" }))).toEqual({ type: "subscribed", messages: [] });
    expect(readFrame(frame(10))?.messages.map((m) => [m.topic, m.height, m.entries.commitments?.length, m.entries.nullifiers?.length])).toEqual([["shielded.generations", 10, 36, 14]]);

    for (const [what, entries] of [
      ["an entry that is not hex", { commitments: "zz".repeat(36), nullifiers: "" }],
      ["an entry that is not whole entries of its file", { commitments: "00".repeat(35), nullifiers: "" }],
      ["a later entry that is not whole entries, after one that is", { commitments: toHex(files.commitments(10).subarray(files.commitments(9).length)), nullifiers: "00".repeat(8) }],
    ] as const) {
      const { module, wallet, follow, kinds } = await setup(9, 9, 0);
      try {
        const socket = follow();
        const held = [wallet.shielded.commitmentsHeld, wallet.shielded.nullifiersHeld, wallet.shielded.state.scanned];
        const gaps = wallet.view().socket!.gaps;
        // The height the files would take next: before the check, its valid entries were applied.
        socket.deliver(frameOf(10, entries));
        expect([wallet.shielded.commitmentsHeld, wallet.shielded.nullifiersHeld, wallet.shielded.state.scanned], what).toEqual(held);
        const view = wallet.view().socket!;
        expect(view.log.at(-1)?.type, what).toBe("unreadable");
        expect(view.gaps, what).toBe(gaps + 1);
        expect(view.frames, what).toBe(0);
        // The files are at no known height until an update, at the server's height, puts them back in step.
        expect(wallet.filesAt.shielded, what).toBeNull();
        await until(() => wallet.filesAt.shielded === 9);
        expect(kinds(0).sort(), what).toEqual(["shielded/9/file/commitments 416", "shielded/9/file/nullifiers 416", "shielded/file/commitments 416"]);
        expect(module.requests.some((r) => r.path.includes("/10/")), what).toBe(false);
      } finally {
        wallet.close();
      }
    }
  });

  it("a spend in a topic message clears a coin's mark of not spent after all", async () => {
    const { module, wallet, follow } = await setup(9, 9, 0);
    try {
      // A coin whose nullifier begins as the second nullifier entry of height 10, marked by an earlier read of the
      // nullifier table that found no spend for an entry of the same first 7 bytes.
      const entry = files.nullifiers(10).subarray(files.nullifiers(9).length + 7, files.nullifiers(9).length + 14);
      const nullifier = new Uint8Array(32);
      nullifier.set(entry);
      const coin = { position: 2, commitment: "00".repeat(32), type: "00".repeat(32), nonce: "00".repeat(32), value: 5n, nullifier: toHex(nullifier), foundAt: 7, spentEntries: [3], spend: "none" as const };
      wallet.shielded.state.coins.push(coin as unknown as (typeof wallet.shielded.state.coins)[number]);
      expect(isSpent(wallet.shielded.state.coins[0]!)).toBe(false);
      const socket = follow();
      module.height = 10;
      socket.deliver(frame(10));
      const held = wallet.shielded.state.coins[0]!;
      expect(held.spentEntries).toEqual([3, 19]);
      expect(held.spend).toBeUndefined();
      expect(isSpent(held)).toBe(true);
    } finally {
      wallet.close();
    }
  });

  it("a module makes its private calls once a sync, whatever the other module's refusals move the target to", async () => {
    // mod-dust refuses every read as of T (`410 file-changed`, its bytes of T gone) and names T + 1, which the server
    // then serves: the sync moves its target five times, and mod-shielded, which read privately at the first, only
    // moves its files.
    const refusingDust = (inner: typeof fetch, module: StandInModule) =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const at = /^\/dust\/(\d+)\//.exec(new URL(String(input)).pathname);
        if (at === null) return inner(input, init);
        const latest = Number(at[1]) + 1;
        module.height = Math.max(module.height, latest);
        return new Response(JSON.stringify({ code: "file-changed", message: "the file was rewritten since", latest }), { status: 410, headers: { "x-umbra-height": String(latest) } });
      }) as typeof fetch;
    const phrase = `${"abandon ".repeat(23)}art`;
    const { module, wallet, kinds } = await setup(9, 9, 0, { secret: phrase, dust: true, wrap: refusingDust });
    try {
      expect(wallet.dust).toBeDefined();
      const report = await wallet.sync();
      const lines = kinds(0);
      // One set of calls, at the first target: the manifest, the masks, the call.
      expect(lines.filter((l) => l.includes("/query/"))).toEqual(["shielded/9/query/commitments 200"]);
      expect(lines.filter((l) => l.includes("/masks/"))).toEqual(["shielded/9/masks/commitments/0/0 200"]);
      expect(lines.filter((l) => l.endsWith("/manifest 200"))).toEqual(["shielded/9/manifest 200"]);
      // Its files moved with the target, read as of each newer height.
      expect(report.log.filter((l) => /every file read again as of height/.test(l)).length).toBe(5);
      expect(wallet.filesAt.shielded).toBe(14);
      expect(wallet.shielded.commitmentsHeld).toBe(files.commitments(14).length / 36);
      expect(module.height).toBe(15);
      // The report keeps the private read's summary, and the Dust half's refusal.
      expect(report.shielded?.calls).toBe(true);
      expect(report.shielded?.height).toBe(9);
      expect(report.error).toMatch(/^dust: TargetGone/);
      expect(report.dust).toBeUndefined();
    } finally {
      wallet.close();
    }
  });

  it("a half whose update fails goes back to what it held, in memory and in storage, and the next update asks the same ranges", async () => {
    let failing = true;
    const failingManifest = (inner: typeof fetch) =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (failing && /\/\d+\/manifest$/.test(new URL(String(input)).pathname)) return new Response(JSON.stringify({ error: { code: "internal", message: "down" } }), { status: 500 });
        return inner(input, init);
      }) as typeof fetch;
    const { module, wallet, storage, candidates } = await setup(12, 9, 0, { wrap: failingManifest });
    try {
      await wallet.saveFiles();
      const stored = async () => Object.fromEntries(await Promise.all((await storage.keys("wallet/")).map(async (key) => [key.split("/").slice(3).join("/"), await storage.get<unknown>(key)])));
      const held = () => [wallet.shielded.commitmentsHeld, wallet.shielded.nullifiersHeld, wallet.shielded.state.scanned, wallet.shielded.state.filesHeight, wallet.shielded.state.foundAt];
      const before = { held: held(), stored: await stored() };
      // Heights 10 to 12 hold a candidate: the update reads the files and scans, then its manifest fails.
      const failed = await wallet.update();
      expect(failed.error).toMatch(/^shielded: ServerError: 500/);
      const ranges = module.requests.filter((r) => r.path.includes("/12/file/")).map((r) => `${r.path} ${r.range}`);
      expect(ranges.sort()).toEqual([`shielded/12/file/commitments bytes=${files.commitments(9).length}-`, `shielded/12/file/nullifiers bytes=${files.nullifiers(9).length}-`]);
      expect(held()).toEqual(before.held);
      expect(candidates()).toEqual([]);
      expect(wallet.filesAt.shielded).toBe(9);
      expect(await stored()).toEqual(before.stored);
      // The next update starts from the same counts: the same ranges, then what the failed one could not do.
      failing = false;
      const cut = module.requests.length;
      const passed = await wallet.update();
      expect(passed.error).toBeUndefined();
      expect(module.requests.slice(cut).filter((r) => r.path.includes("/12/file/")).map((r) => `${r.path} ${r.range}`).sort()).toEqual(ranges.sort());
      expect(candidates()).toEqual([19]);
      expect(wallet.filesAt.shielded).toBe(12);
      expect(((await stored())["shielded/commitments"] as Uint8Array).length).toBe(files.commitments(12).length);
    } finally {
      wallet.close();
    }
  });
  it("keeps the last full sync, incremental sync and update apart from the last 60 reports, and saves the two syncs'", async () => {
    const { module, wallet, storage, platform } = await setup(9, 9, 0);
    const options = { expectedGenesis: GENESIS, dust: false, heightAheadMs: 10 };
    const reportsKey = async () => (await storage.keys("wallet/")).find((key) => key.endsWith("/reports"));
    try {
      // A wallet that holds a synced state: its sync is incremental.
      const incremental = await wallet.sync();
      expect(incremental.kind).toBe("incremental");
      expect(wallet.lastIncremental).toBe(incremental);
      expect(wallet.lastFull).toBeUndefined();
      expect(incremental.wallMs).toBeGreaterThan(0);
      // What is synced deleted, the key kept: the next sync is a first sync, which reads the commitments file whole.
      await wallet.forget();
      expect([wallet.lastFull, wallet.lastIncremental, wallet.lastUpdate]).toEqual([undefined, undefined, undefined]);
      expect(await storage.keys("wallet/")).toEqual([]);
      const cut = module.requests.length;
      const full = await wallet.sync();
      expect(full.error).toBeUndefined();
      expect(full.kind).toBe("first");
      expect(module.requests.slice(cut).some((r) => r.path === "shielded/9/file/commitments" && r.range === "bytes=0-")).toBe(true);
      expect(wallet.lastFull).toBe(full);
      expect(wallet.lastIncremental).toBeUndefined();
      // 62 updates fill the list of 60: the full sync is no longer in it, and is still the last full sync.
      let update: SyncReport | undefined;
      for (let i = 0; i < 62; i++) update = await wallet.update();
      expect(wallet.reports.length).toBe(60);
      expect(wallet.reports.includes(full)).toBe(false);
      expect(wallet.lastFull).toBe(full);
      expect(wallet.lastUpdate).toBe(update);
      // The wallet opened again from what is stored: the last full sync shows before any sync; an update's does not.
      const again = await Wallet.withKeys(platform, "http://stand-in", wallet.keys, options);
      expect(again.lastFull).toEqual(full);
      expect(again.lastIncremental).toBeUndefined();
      expect(again.lastUpdate).toBeUndefined();
      // A value of another format counts as none.
      const key = (await reportsKey())!;
      await storage.set(key, { format: 2, full });
      expect((await Wallet.withKeys(platform, "http://stand-in", wallet.keys, options)).lastFull).toBeUndefined();
      // Everything synced, from every server it was synced from: no key of the wallet is left.
      await storage.set(`wallet/${wallet.keys.walletId}/another-server/shielded/state`, { genesis: GENESIS });
      await wallet.forget(true);
      expect(await storage.keys(`wallet/${wallet.keys.walletId}/`)).toEqual([]);
    } finally {
      wallet.close();
    }
  });

  it("writes in a sent transfer's record what the syncs since found: its coins spent, or the chain no longer taking it", async () => {
    const { wallet, storage } = await setup(9, 9, 0);
    try {
      const coin = (position: number, sentIn: string, spentEntries: number[]) =>
        ({ position, commitment: "00".repeat(32), type: "00".repeat(32), nonce: "00".repeat(32), value: 5n, nullifier: toHex(drawn(position + 40, 32)), foundAt: 7, spentEntries, sentIn }) as unknown as (typeof wallet.shielded.state.coins)[number];
      const record = (hash: string, goodUntil: string): SentTransfer => ({ hash, at: "2026-12-01T00:00:00.000Z", type: "00".repeat(32), amount: "1", to: "mn_shield-addr_test1", fee: "1", goodUntil, status: "finalized", positions: [1], change: null });
      const later = new Date(Date.now() + 3_600_000).toISOString();
      const past = new Date(Date.now() - 3_600_000).toISOString();
      // Three transfers: one whose coin a sync saw spent, one the chain stopped taking, one still waiting.
      wallet.shielded.state.coins.push(coin(1, "aa", [3]), coin(2, "bb", []), coin(3, "cc", []));
      wallet.transfers = [record("aa", later), record("bb", past), record("cc", later)];
      const report = await wallet.sync();
      expect(report.error).toBeUndefined();
      expect(wallet.transfers.map((t) => t.settled)).toEqual(["spent", "expired", undefined]);
      expect(wallet.shielded.state.coins.map((c) => c.sentIn)).toEqual([undefined, undefined, "cc"]);
      const key = (await storage.keys("wallet/")).find((k) => k.endsWith("/transfers"))!;
      expect((await storage.get<SentTransfer[]>(key))!.map((t) => t.settled)).toEqual(["spent", "expired", undefined]);
      // The first finding stays.
      wallet.shielded.state.coins[2]!.spentEntries.push(4);
      await wallet.sync();
      expect(wallet.transfers.map((t) => t.settled)).toEqual(["spent", "expired", "spent"]);
    } finally {
      wallet.close();
    }
  });
});

describe("a transfer whose fee two Dust chains paid", () => {
  const phrase = `${"abandon ".repeat(23)}art`;
  const dustChain = (index: number): DustChain => {
    const last = { initialValue: 1n, nonce: BigInt(70 + index), seq: 0, ctime: Date.parse("2026-12-01T00:00:00Z"), backingNight: "00".repeat(32), mtIndex: index };
    return { index, record: new Uint8Array(64), first: last, last, steps: 0, status: "checked" };
  };

  it("marks each chain that paid once the node takes it, keeps them in the record, and a sync after the chain stopped taking it frees each", async () => {
    const { wallet, storage } = await setup(9, 9, 0, { secret: phrase, dust: true });
    try {
      // A proof server is set: the in-page prover's material is not needed to submit.
      Object.assign(wallet, { prover: "http://127.0.0.1:1" });
      wallet.dust!.state.chains = [dustChain(3), dustChain(5), dustChain(8)];
      const goodUntil = new Date(Date.now() + 3_600_000).toISOString();
      const review = { kind: "shielded", type: "00".repeat(32), amount: "1", to: "mn_shield-addr_test1", fee: "1", change: null, goodUntil, steps: [] } as unknown as TransferReview;
      wallet.prepared = { review, hash: "dd".repeat(32), bytes: new Uint8Array(0), positions: [], outputs: [], chains: [3, 5] } satisfies PreparedTransfer;
      const marked: (string | undefined)[][] = [];
      node.answer = async (onStatus) => {
        onStatus?.("ready");
        marked.push(wallet.dust!.state.chains.map((c) => c.sentIn));
        return { inBlock: null, finalized: { hash: "ee".repeat(32), height: 10 }, toInBlockMs: null, toFinalizedMs: 1 };
      };
      const record = await wallet.submitSend();
      // From the node's first status: both chains that paid, and not the third.
      expect(marked).toEqual([["dd".repeat(32), "dd".repeat(32), undefined]]);
      expect(record.feeChains).toEqual([3, 5]);
      const key = (await storage.keys("wallet/")).find((k) => k.endsWith("/transfers"))!;
      expect((await storage.get<SentTransfer[]>(key))!.map((t) => t.feeChains)).toEqual([[3, 5]]);

      // A sync after the chain stopped taking it: no coin of it was seen spent, and both chains are free again.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(goodUntil) + 1000 });
      expect((await wallet.sync()).error).toBeUndefined();
      expect(wallet.dust!.state.chains.map((c) => c.sentIn)).toEqual([undefined, undefined, undefined]);
      expect(wallet.transfers.map((t) => t.settled)).toEqual(["expired"]);
    } finally {
      vi.useRealTimers();
      node.answer = undefined;
      wallet.close();
    }
  });

  it("reads a record stored when a fee took one chain as a list of one", async () => {
    const { wallet, storage, platform } = await setup(9, 9, 0);
    try {
      const prefix = `wallet/${wallet.keys.walletId}/${createHash("sha256").update("http://stand-in").digest("hex").slice(0, 12)}`;
      const stored = { hash: "aa", at: "2026-12-01T00:00:00.000Z", type: "00".repeat(32), amount: "1", to: "mn_shield-addr_test1", fee: "1", feeChain: 7, goodUntil: "2026-12-01T01:00:00.000Z", status: "finalized", positions: [1], change: null };
      await storage.set(`${prefix}/transfers`, [stored, { ...stored, hash: "bb", feeChains: [4, 2] }, { ...stored, hash: "cc", feeChain: undefined }]);
      const again = await Wallet.withKeys(platform, "http://stand-in", wallet.keys, { expectedGenesis: GENESIS });
      expect(again.transfers.map((t) => t.feeChains)).toEqual([[7], [4, 2], undefined]);
      expect(again.transfers.some((t) => "feeChain" in t)).toBe(false);
    } finally {
      wallet.close();
    }
  });
});

describe("the names a wallet sends: its topics and the ledger parameters' route", () => {
  const phrase = `${"abandon ".repeat(23)}art`;

  it("subscribes to shielded.generations and dust.generations, then to unshielded.changes with its address", async () => {
    const { wallet, sockets } = await setup(9, 9, 0, { secret: phrase, dust: true });
    try {
      wallet.follow(() => undefined, { tailReadMs: 60_000, reconnectMs: 60_000 });
      const socket = sockets.at(-1)!;
      socket.onopen?.({});
      expect(wallet.unshielded).toBeDefined();
      expect(socket.sent.map((s) => JSON.parse(s))).toEqual([
        { type: "subscribe", topics: ["shielded.generations", "dust.generations"] },
        { type: "subscribe", topics: { "unshielded.changes": { address: [wallet.unshielded!.addressText] } } },
      ]);
    } finally {
      wallet.close();
    }
  });

  it("a sync that read the tables asks /chain/parameters once and keeps its answer", async () => {
    const answer = (vectorJson("parameters/parameters.json") as { answers: { network: string; ledger: string; answer: Record<string, unknown> }[] }).answers.find((a) => a.network === "preprod" && a.ledger === "v9")!.answer;
    const asked: string[] = [];
    const withParameters = (inner: typeof fetch) =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (!path.startsWith("/shielded/")) asked.push(`${init?.method ?? "GET"} ${path}`);
        return path === "/chain/parameters" ? new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }) : inner(input, init);
      }) as typeof fetch;
    const { wallet } = await setup(9, 9, 0, { wrap: withParameters });
    try {
      expect(wallet.view().parameters).toBeNull();
      const report = await wallet.sync();
      expect(report.error).toBeUndefined();
      expect(report.shielded?.calls).toBe(true);
      // The one request that is not of `/shielded/…`, by its path as sent.
      expect(asked).toEqual(["GET /chain/parameters"]);
      expect(report.requests.filter((r) => r.path === "chain/parameters").map((r) => r.status)).toEqual([200]);
      expect(report.phases.find((p) => p.phase === "parameters")?.note).toBe("shieldedRootTtl 1209600 s");
      // What a transfer and a dApp's balance read their fee prices from (`Wallet.prepareSend`, `Wallet.draftBalance`).
      expect(wallet.parameters).toEqual(answer);
      expect(wallet.view().parameters).toEqual(answer);
    } finally {
      wallet.close();
    }
  });
});

/** The stand-in's fetch, answering `/chain/parameters` with Preprod's answer as recorded. */
const withParameters = (inner: typeof fetch) => {
  const answer = (vectorJson("parameters/parameters.json") as { answers: { network: string; ledger: string; answer: Record<string, unknown> }[] }).answers.find((a) => a.network === "preprod" && a.ledger === "v9")!.answer;
  return (async (input: RequestInfo | URL, init?: RequestInit) =>
    new URL(String(input)).pathname === "/chain/parameters" ? new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }) : inner(input, init)) as typeof fetch;
};

describe("a dApp's transaction whose own Dust pays its fee, through the wallet", () => {
  it("is balanced by a wallet with no Dust and no prover of its own: no chain taken, nothing proved, the transaction bound as it is; one that needs a chain is refused as before", async () => {
    const { wallet, platform } = await setup(9, 9, 0, { wrap: withParameters });
    // Another wallet's Dust, which the dApp's deploy spends toward its fee.
    const world = LedgerWorld.withDust([], [5_000_000_000n]);
    // The finished transaction is checked at the clock's time: the clock is the world's.
    vi.useFakeTimers({ toFake: ["Date"], now: world.time });
    try {
      expect({ dust: wallet.dust, prover: platform.prover }).toEqual({ dust: undefined, prover: undefined });
      expect((await wallet.sync()).error).toBeUndefined();
      const carries = 50n * 10n ** 15n;
      const review = await wallet.draftBalance((await prove(world.deploy(carries).tx)).serialize());
      expect({ carried: review.carried, segment: review.segment }).toEqual({ carried: review.fee, segment: undefined });
      const back = L.Transaction.deserialize("signature", "proof", "binding", await wallet.finishBalance(review.id));
      expect([...back.intents!.keys()]).toEqual([1]);
      expect(back.intents!.get(1)!.dustActions!.spends.map((s) => s.vFee)).toEqual([carries]);
      expect(world.apply(back).type).toBe("success");

      const bare = (await prove(world.deploy().tx)).serialize();
      await expect(wallet.draftBalance(bare)).rejects.toMatchObject({ code: "InternalError", message: "the wallet has no Dust key: it cannot pay a fee" });
    } finally {
      vi.useRealTimers();
      wallet.close();
    }
  });
});

describe("a dApp's transaction registering this wallet's NIGHT with a fee allowance, on a server that may not say which NIGHT generates Dust (Decision 11)", () => {
  it("is refused InvalidRequest at the draft when the server's rows give no flag, with nothing held, proved or asked for, InternalError when the read for the flag fails; with the flag it drafts and goes back; a row that loses its flag after the draft is counted 0 by the check", async () => {
    const server = { height: 0, rows: [] as UnshieldedOutput[] };
    const asked: string[] = [];
    let failChanges = false;
    const json = (r: UnshieldedOutput) => ({ ...r, intentHash: `0x${r.intentHash}`, tokenType: `0x${r.tokenType}`, value: r.value.toString() });
    const page = (rows: UnshieldedOutput[]) =>
      new Response(JSON.stringify({ height: server.height, hash: `0x${"22".repeat(32)}`, outputs: rows.map(json), nextCursor: null }), { status: 200, headers: { "content-type": "application/json" } });
    const withRoutes = (inner: typeof fetch) =>
      (async (request: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(request));
        if (url.pathname === "/unshielded/outputs") {
          asked.push("outputs");
          return page(server.rows);
        }
        if (url.pathname !== "/unshielded/changes") return inner(request, init);
        asked.push(`changes since=${url.searchParams.get("since")}`);
        if (failChanges) return new Response(JSON.stringify({ code: "internal", message: "the stand-in fails this call" }), { status: 500, headers: { "content-type": "application/json" } });
        return page(server.rows.filter((r) => r.height > Number(url.searchParams.get("since"))));
      }) as typeof fetch;
    const { wallet, platform } = await setup(9, 9, 0, { secret: `${"abandon ".repeat(23)}art`, wrap: (inner) => withRoutes(withParameters(inner)) });
    const world = LedgerWorld.withDust([]);
    vi.useFakeTimers({ toFake: ["Date"], now: world.time });
    try {
      const own = { tag: "schnorr", value: toHex(wallet.keys.unshieldedSigningKey!) } as L.SigningKey;
      world.time = new Date(world.time.getTime() + 700);
      const received = world.receiveNight(L.signatureVerifyingKey(own), 5_000_000_000n);
      // The server has the NIGHT's block, and no `core-dust-generations`: its rows carry no flag.
      server.height = 1;
      server.rows = [received.row];
      expect(received.row.registeredForDustGeneration).toBeUndefined();
      expect((await wallet.sync()).error).toBeUndefined();
      expect(wallet.unshielded!.state.outputs.map((o) => o.registeredForDustGeneration)).toEqual([undefined]);
      world.step(3600);
      vi.setSystemTime(world.time);
      const allowance = world.generated([{ value: 5_000_000_000n, ctime: new Date(received.row.blockTime!) }], world.time);
      const deploy = (await prove(world.registeringDeploy(own, [received.spend], allowance).tx)).serialize();

      // The sync before the draft (the last is an hour old), then the rows read again for the flag; the server still
      // gives none: refused, before anything is held.
      const from = asked.length;
      await expect(wallet.draftBalance(deploy)).rejects.toThrow(
        expect.objectContaining({ code: "InvalidRequest", message: "the server does not say which NIGHT already generates Dust, so this transaction's fee allowance cannot be checked" }),
      );
      expect(asked.slice(from).at(-1)).toBe("changes since=0");
      expect({ chains: [...wallet.holds.chains()], positions: [...wallet.holds.positions()], prover: platform.prover }).toEqual({ chains: [], positions: [], prover: undefined });

      // When the read for the flag fails, whether the server would give one is not known: refused with the failure.
      failChanges = true;
      await expect(wallet.draftBalance(deploy)).rejects.toThrow(
        expect.objectContaining({ code: "InternalError", message: expect.stringMatching(/^whether this wallet's NIGHT the transaction registers already generates Dust could not be read: .*the stand-in fails this call/) }),
      );
      failChanges = false;

      // The same transaction on a server that gives the flag (false: the NIGHT does not generate yet) drafts and goes back.
      server.rows = [{ ...received.row, registeredForDustGeneration: false }];
      const review = await wallet.draftBalance(deploy);
      expect(wallet.unshielded!.state.outputs.map((o) => o.registeredForDustGeneration)).toEqual([false]);
      const back = L.Transaction.deserialize("signature", "proof", "binding", await wallet.finishBalance(review.id));
      expect(back.intents!.get(1)!.dustActions!.registrations.map((r) => r.allowFeePayment)).toEqual([allowance]);
      expect(world.apply(back).type).toBe("success");

      // NIGHT the server's rows do not hold at the draft counts 0: its allowance is more than it generated, refused at the
      // draft, before anything is held (Decision 10).
      const later = world.receiveNight(L.signatureVerifyingKey(own), 5_000_000_000n);
      world.step(3600);
      vi.setSystemTime(world.time);
      const laterAllowance = world.generated([{ value: 5_000_000_000n, ctime: new Date(later.row.blockTime!) }], world.time);
      const laterDeploy = (await prove(world.registeringDeploy(own, [later.spend], laterAllowance).tx)).serialize();
      await expect(wallet.draftBalance(laterDeploy)).rejects.toThrow(
        expect.objectContaining({
          code: "InvalidRequest",
          message: `this transaction's fee allowance is more than its NIGHT has generated: its Dust registration in segment 1 lets ${laterAllowance} specks of the fee be paid, and the NIGHT of this wallet it counts has generated 0`,
        }),
      );
      // Its row held with the flag, the draft passes. A row that then loses the flag (the rows read again from a server
      // without `core-dust-generations` before the finish) counts 0 in the check before the hand-back, which refuses.
      const half = wallet.unshielded!;
      half.apply([{ ...later.row, registeredForDustGeneration: false }]);
      const laterReview = await wallet.draftBalance(laterDeploy);
      half.state.outputs = half.state.outputs.map(({ registeredForDustGeneration, ...row }) => (row.intentHash === later.row.intentHash ? row : { ...row, ...(registeredForDustGeneration === undefined ? {} : { registeredForDustGeneration }) }));
      await expect(wallet.finishBalance(laterReview.id)).rejects.toThrow(`insufficient dust to cover registration fee allowance: 0 available, ${laterAllowance} requested`);
    } finally {
      vi.useRealTimers();
      wallet.close();
    }
  });
});

describe("a dApp's transaction registering this wallet's NIGHT with a fee allowance, through the wallet (Decision 10)", () => {
  it("goes back checked with the NIGHT's creation time from the wallet's unshielded rows, the allowance paying the whole fee; NIGHT another key owns is refused at the draft", async () => {
    const { wallet, platform } = await setup(9, 9, 0, { secret: `${"abandon ".repeat(23)}art`, wrap: withParameters });
    const world = LedgerWorld.withDust([]);
    vi.useFakeTimers({ toFake: ["Date"], now: world.time });
    try {
      expect({ dust: wallet.dust, prover: platform.prover }).toEqual({ dust: undefined, prover: undefined });
      expect((await wallet.sync()).error).toBeUndefined();
      // This wallet's Night key, not registered, receives NIGHT in a block 0.7 s past a second; its row is kept as the
      // sync keeps rows. An hour on, a dApp's deploy registers the key with an allowance of the Dust it generated since.
      const own = { tag: "schnorr", value: toHex(wallet.keys.unshieldedSigningKey!) } as L.SigningKey;
      const verifying = L.signatureVerifyingKey(own);
      expect(verifying.value).toBe(wallet.keys.unshieldedVerifyingKey);
      world.time = new Date(world.time.getTime() + 700);
      const received = world.receiveNight(verifying, 5_000_000_000n);
      wallet.unshielded!.apply([{ ...received.row, registeredForDustGeneration: false }]);
      world.step(3600);
      vi.setSystemTime(world.time);
      const allowance = world.generated([{ value: 5_000_000_000n, ctime: new Date(received.row.blockTime!) }], world.time);
      const review = await wallet.draftBalance((await prove(world.registeringDeploy(own, [received.spend], allowance).tx)).serialize());
      expect({ carried: review.carried, segment: review.segment }).toEqual({ carried: review.fee, segment: undefined });
      expect(allowance).toBeGreaterThan(BigInt(review.fee));
      const back = L.Transaction.deserialize("signature", "proof", "binding", await wallet.finishBalance(review.id));
      expect(back.intents!.get(1)!.dustActions!.registrations.map((r) => r.allowFeePayment)).toEqual([allowance]);
      expect(world.apply(back).type).toBe("success");

      const foreign = L.sampleSigningKey();
      const theirs = world.receiveNight(L.signatureVerifyingKey(foreign), 5_000_000_000n);
      world.step(60);
      vi.setSystemTime(world.time);
      const theirDeploy = (await prove(world.registeringDeploy(foreign, [theirs.spend], 1n).tx)).serialize();
      await expect(wallet.draftBalance(theirDeploy)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringMatching(/^this transaction registers NIGHT this wallet does not hold for a fee allowance: /) });
    } finally {
      vi.useRealTimers();
      wallet.close();
    }
  });

  it("reads NIGHT its rows do not hold yet (its frame missed), within the minutes a sync stays fresh, before the draft, and the transaction goes back", async () => {
    const server = { height: 0, rows: [] as UnshieldedOutput[] };
    const asked: string[] = [];
    const json = (r: UnshieldedOutput) => ({ ...r, intentHash: `0x${r.intentHash}`, tokenType: `0x${r.tokenType}`, value: r.value.toString() });
    const page = (rows: UnshieldedOutput[]) =>
      new Response(JSON.stringify({ height: server.height, hash: `0x${"22".repeat(32)}`, outputs: rows.map(json), nextCursor: null }), { status: 200, headers: { "content-type": "application/json" } });
    // The two routes of a server at `server.height` holding `server.rows`.
    const withRoutes = (inner: typeof fetch) =>
      (async (request: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(request));
        if (url.pathname === "/unshielded/outputs") {
          asked.push("outputs");
          return page(server.rows);
        }
        if (url.pathname !== "/unshielded/changes") return inner(request, init);
        const since = Number(url.searchParams.get("since"));
        asked.push(`changes since=${since}`);
        return page(server.rows.filter((r) => r.height > since));
      }) as typeof fetch;
    const { wallet } = await setup(9, 9, 0, { secret: `${"abandon ".repeat(23)}art`, wrap: (inner) => withRoutes(withParameters(inner)) });
    const world = LedgerWorld.withDust([]);
    vi.useFakeTimers({ toFake: ["Date"], now: world.time });
    try {
      const own = { tag: "schnorr", value: toHex(wallet.keys.unshieldedSigningKey!) } as L.SigningKey;
      world.time = new Date(world.time.getTime() + 700);
      const received = world.receiveNight(L.signatureVerifyingKey(own), 5_000_000_000n);
      world.step(3600);
      vi.setSystemTime(world.time);
      // A sync before the server has the NIGHT's block: no row.
      expect((await wallet.sync()).error).toBeUndefined();
      expect(wallet.unshielded!.state).toMatchObject({ height: 0, outputs: [] });
      // Block 1 brings it and its frame is missed; the draft comes while the sync is fresh.
      server.height = 1;
      server.rows = [{ ...received.row, registeredForDustGeneration: false }];
      const allowance = world.generated([{ value: 5_000_000_000n, ctime: new Date(received.row.blockTime!) }], world.time);
      const from = asked.length;
      const review = await wallet.draftBalance((await prove(world.registeringDeploy(own, [received.spend], allowance).tx)).serialize());
      expect(asked.slice(from)).toEqual(["changes since=0"]);
      const back = L.Transaction.deserialize("signature", "proof", "binding", await wallet.finishBalance(review.id));
      expect(world.apply(back).type).toBe("success");
    } finally {
      vi.useRealTimers();
      wallet.close();
    }
  });

  it("refuses NIGHT another key owns, InvalidRequest, before reading anything for this wallet's own NIGHT in the same transaction", async () => {
    const failing = (inner: typeof fetch) =>
      (async (request: RequestInfo | URL, init?: RequestInit) =>
        new URL(String(request)).pathname.startsWith("/unshielded/") ? new Response(JSON.stringify({ error: { code: "unavailable", message: "a failure of the test" } }), { status: 503 }) : inner(request, init)) as typeof fetch;
    const { wallet } = await setup(9, 9, 0, { secret: `${"abandon ".repeat(23)}art`, wrap: (inner) => failing(withParameters(inner)) });
    const world = LedgerWorld.withDust([]);
    vi.useFakeTimers({ toFake: ["Date"], now: world.time });
    try {
      const own = { tag: "schnorr", value: toHex(wallet.keys.unshieldedSigningKey!) } as L.SigningKey;
      const mine = world.receiveNight(L.signatureVerifyingKey(own), 5_000_000_000n);
      const foreign = L.sampleSigningKey();
      const theirs = world.receiveNight(L.signatureVerifyingKey(foreign), 5_000_000_000n);
      world.step(60);
      vi.setSystemTime(world.time);
      expect((await wallet.sync()).error).toBeUndefined();
      // This wallet's row as a frame brings it: no block time, which a read would ask for, and the routes fail.
      wallet.unshielded!.apply([{ ...mine.row, blockTime: null }]);
      const both = (await prove(world.registeringDeploy(own, [mine.spend], 1n, [{ key: foreign, night: [theirs.spend], allowance: 1n }]).tx)).serialize();
      await expect(wallet.draftBalance(both)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringMatching(/^this transaction registers NIGHT this wallet does not hold for a fee allowance: /) });
      // The same with another key's registration that has no NIGHT input of that key.
      const bare = (await prove(world.registeringDeploy(own, [mine.spend], 1n, [{ key: foreign, night: [], allowance: 1n }]).tx)).serialize();
      await expect(wallet.draftBalance(bare)).rejects.toMatchObject({ code: "InvalidRequest", message: expect.stringMatching(/^this transaction registers NIGHT this wallet does not hold for a fee allowance: /) });
    } finally {
      vi.useRealTimers();
      wallet.close();
    }
  });

  it("reads the block time of NIGHT a topic's message brought, which carries none, from the changes route before the draft, and the transaction goes back", async () => {
    let world: LedgerWorld | undefined;
    let received: { readonly spend: L.UtxoSpend; readonly row: UnshieldedOutput } | undefined;
    const asked: string[] = [];
    const hash = `0x${"11".repeat(32)}`;
    const row = (r: UnshieldedOutput) => ({ ...r, intentHash: `0x${r.intentHash}`, tokenType: `0x${r.tokenType}`, value: r.value.toString(), registeredForDustGeneration: false });
    // The changes route answers the row, with its block time, above the height before it; nothing above it.
    const withChanges = (inner: typeof fetch) =>
      (async (request: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(request));
        if (url.pathname !== "/unshielded/changes" || received === undefined) return inner(request, init);
        asked.push(url.searchParams.get("since")!);
        const outputs = url.searchParams.get("since") === "0" ? [row(received.row)] : [];
        return new Response(JSON.stringify({ height: 1, hash, outputs, nextCursor: null }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;
    const { wallet } = await setup(9, 9, 0, { secret: `${"abandon ".repeat(23)}art`, wrap: (inner) => withChanges(withParameters(inner)) });
    world = LedgerWorld.withDust([]);
    vi.useFakeTimers({ toFake: ["Date"], now: world.time });
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      const own = { tag: "schnorr", value: toHex(wallet.keys.unshieldedSigningKey!) } as L.SigningKey;
      world.time = new Date(world.time.getTime() + 700);
      received = world.receiveNight(L.signatureVerifyingKey(own), 5_000_000_000n);
      // The NIGHT comes in a topic's message at height 1: its row has no block time.
      const half = wallet.unshielded!;
      half.state.height = 0;
      const message = readChanges({ address: half.addressText, spent: [], created: [{ ...row(received.row), height: undefined, blockTime: undefined, spentHeight: undefined, spentTxIndex: undefined }] })!;
      expect(half.applyFrame(1, hash.slice(2), message).outcome).toBe("applied");
      expect(half.state.outputs.map((o) => [o.blockTime, o.registeredForDustGeneration])).toEqual([[null, false]]);
      world.step(3600);
      vi.setSystemTime(world.time);
      const allowance = world.generated([{ value: 5_000_000_000n, ctime: new Date(received.row.blockTime!) }], world.time);
      const review = await wallet.draftBalance((await prove(world.registeringDeploy(own, [received.spend], allowance).tx)).serialize());
      expect(asked).toContain("0");
      expect(half.state.outputs.map((o) => o.blockTime)).toEqual([received.row.blockTime]);
      const back = L.Transaction.deserialize("signature", "proof", "binding", await wallet.finishBalance(review.id));
      expect(world.apply(back).type).toBe("success");
    } finally {
      vi.useRealTimers();
      wallet.close();
    }
  });
});
