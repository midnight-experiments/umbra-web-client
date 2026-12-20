import { describe, expect, it } from "vitest";

import { fromHex, toHex } from "../src/lib/bytes.js";
import { etagOfBytes } from "../src/lib/etag.js";
import { type IpirClient, parseManifest } from "../src/lib/umbradb.js";
import { nodePlatform } from "../src/platform/node.js";
import type { Platform, SocketLike } from "../src/platform/types.js";
import { MemoryStorage } from "../src/storage/storage.js";
import { isSpent } from "../src/sync/shielded.js";
import { readFrame, type SentTransfer, type SyncReport, Wallet } from "../src/wallet.js";
import { vectorJson } from "./helpers.js";
import { drawn, shieldedManifest, StandInModule } from "./stand-in.js";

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
 * The IPIR+SP client with its decode replaced: requests are built by the real client (their bytes and count are what a
 * server receives), and every answer decodes to a row of zeros, which is no record. The stand-in server cannot make an
 * answer the real decode takes (an answer is bound to its request), and these tests count requests, not records.
 */
function zeroDecodes(real: IpirClient): IpirClient {
  return {
    client: (table: { readonly rows: number; readonly cols: number; readonly masks: Uint8Array }) => {
      const c = real.client(table);
      return { request: (row: number) => c.request(row), decode: () => new Uint16Array(table.cols), free: () => c.free() };
    },
    sizes: (rows: number, cols: number) => real.sizes(rows, cols),
  } as unknown as IpirClient;
}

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

