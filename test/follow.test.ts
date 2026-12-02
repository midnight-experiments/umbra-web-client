import { describe, expect, it } from "vitest";

import { fromHex, toHex } from "../src/lib/bytes.js";
import { etagOfBytes } from "../src/lib/etag.js";
import { type IpirClient, parseManifest } from "../src/lib/umbradb.js";
import { nodePlatform } from "../src/platform/node.js";
import type { Platform, SocketLike } from "../src/platform/types.js";
import { MemoryStorage } from "../src/storage/storage.js";
import { Wallet } from "../src/wallet.js";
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

/** A height's message of `mod-shielded.generations`, as the topic sends it: the height's new bytes of each file. */
function frame(h: number): string {
  const grown = (name: keyof typeof files) => toHex(files[name](h).subarray(files[name](h - 1).length));
  return JSON.stringify({ type: "height", messages: [{ topic: "mod-shielded.generations", value: { height: h, entries: { commitments: grown("commitments"), nullifiers: grown("nullifiers") } } }] });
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
async function setup(height: number, at: number, delayBlocks: number) {
  base ??= await nodePlatform({ scanThreads: 2 });
  const module = new StandInModule("mod-shielded", height, files, (h) => shieldedManifest(GENESIS, h, files, false), (name, bytes) => etagOfBytes({ genesis: GENESIS, era: 0, module: "mod-shielded", name }, bytes));
  const sockets: FakeSocket[] = [];
  const platform: Platform = {
    ...base,
    ipir: zeroDecodes(base.ipir),
    // A store of its own: every test's wallet has the same keys and address.
    storage: new MemoryStorage(),
    fetch: module.fetch,
    openSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  };
  const wallet = await Wallet.open(platform, "http://stand-in", toHex(drawn(5, 32)), { expectedGenesis: GENESIS, dust: false, delayBlocks, heightAheadMs: 10 });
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
  const noLatestManifest = () => expect(module.requests.filter((r) => r.path === "mod-shielded/manifest")).toEqual([]);
  const candidates = () => wallet.shielded.state.candidates.map((c) => c.position);
  return { module, wallet, sockets, follow, kinds, candidates, noLatestManifest };
}

/** Whether the requests hold what a private read of `mod-shielded` with no `paths` sends: the manifest, the masks of `commitments`, its call. */
const isRead = (lines: string[]) => lines.some((l) => /^mod-shielded\/\d+\/manifest 200$/.test(l)) && lines.some((l) => /\/\d+\/masks\/commitments\/0\/0 200/.test(l)) && lines.some((l) => /\/\d+\/query\/commitments 200/.test(l));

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
      expect(lines[0]).toBe("mod-shielded/file/commitments 416");
      expect(lines.slice(1, 3).sort()).toEqual(["mod-shielded/8/file/commitments 206", "mod-shielded/8/file/nullifiers 206"]);
      expect(lines[3]).toBe("mod-shielded/8/manifest 200");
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
      expect(quiet.kinds(0).sort()).toEqual(["mod-shielded/11/file/commitments 206", "mod-shielded/11/file/nullifiers 206"]);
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
      expect(found.kinds(0)).toContain("mod-shielded/13/manifest 200");
      expect(found.kinds(0).filter((l) => l.startsWith("mod-shielded/file/"))).toEqual([]);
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
      expect(kinds(0).sort()).toEqual(["mod-shielded/9/file/commitments 416", "mod-shielded/9/file/nullifiers 416", "mod-shielded/file/commitments 416"]);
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
      expect(kinds(sync)).toContain("mod-shielded/12/manifest 200");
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
      expect(kinds(0).filter((l) => / 20[06]$/.test(l)).every((l) => l.startsWith("mod-shielded/40/"))).toBe(true);
      noLatestManifest();
    } finally {
      wallet.close();
    }
  });
});

