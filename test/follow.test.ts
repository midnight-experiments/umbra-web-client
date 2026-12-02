import { describe, expect, it } from "vitest";

import { fromHex, toHex } from "../src/lib/bytes.js";
import { etagOfBytes } from "../src/lib/etag.js";
import { nodePlatform } from "../src/platform/node.js";
import type { SocketLike } from "../src/platform/types.js";
import { Wallet } from "../src/wallet.js";
import { vectorJson } from "./helpers.js";
import { drawn, shieldedManifest, StandInModule } from "./stand-in.js";

const GENESIS = "a1".repeat(32);

/** The fixture chain's commitments file at each height (5, 5, 7, 9, 11, 14, 15 entries at 1 to 7), two nullifiers a height. */
const chain = vectorJson("commitments-file/fixture-chain.json") as { heights: { height: number; file: string }[] };
const NULLIFIERS = drawn(9, 7 * 20);
const files = {
  commitments: (h: number) => fromHex(chain.heights[Math.min(h, 7)]!.file),
  nullifiers: (h: number) => NULLIFIERS.subarray(0, 7 * 2 * h),
};
/** Wallet A of the scan's vector matches entries 0, 1, 2, 6, 8, 9, 11, 12 and 13. */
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

describe("the topic, applied only without a gap, and tail reads while it does not deliver", () => {
  it("sends nothing in step, puts the files in step with one manifest after a gap, and reads tails while the socket is down", async () => {
    const module = new StandInModule("mod-shielded", 2, files, (h) => shieldedManifest(GENESIS, h, files, false), (name, bytes) => etagOfBytes({ genesis: GENESIS, era: 0, module: "mod-shielded", name }, bytes));
    const sockets: FakeSocket[] = [];
    const platform = {
      ...(await nodePlatform({ fetch: module.fetch, scanThreads: 2 })),
      openSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    };
    const wallet = await Wallet.open(platform, "http://stand-in", toHex(drawn(5, 32)), { expectedGenesis: GENESIS, dust: false });
    (wallet.keys as { scanSecret: Uint8Array }).scanSecret = SECRET;
    // As a sync left it: the files of height 2, scanned, in step at 2.
    wallet.shielded.state.genesis = GENESIS;
    wallet.shielded.commitments = files.commitments(2).slice();
    wallet.shielded.nullifiers = files.nullifiers(2).slice();
    wallet.shielded.state.scanned = 5;
    wallet.filesAt.shielded = 2;
    const outcome = () => wallet.view().socket!.log.at(-1)!.messages[0]!.outcome;
    const pending = () => wallet.shielded.state.candidates.map((c) => c.position);
    try {
      // Tail reads every 60 ms; a socket that closes is opened again 15 ms later, as a refused one closes again at once.
      wallet.follow(0, () => undefined, { tailReadMs: 60, reconnectMs: 15 });
      const first = sockets[0]!;
      first.onopen?.({});
      expect(JSON.parse(first.sent[0]!)).toEqual({ type: "subscribe", topics: ["mod-shielded.generations"] });
      first.deliver(JSON.stringify({ type: "subscribed" }));
      await sleep(200);
      expect(module.requests).toEqual([]);

      // Height 3 follows 2: applied, its match shown as incoming, nothing sent.
      first.deliver(frame(3));
      expect(outcome()).toBe("applied");
      expect(wallet.filesAt.shielded).toBe(3);
      expect(pending()).toEqual([6]);
      await sleep(200);
      expect(module.requests).toEqual([]);

      // Height 5 after 3: a gap, not applied; one manifest and the files brought to exactly its counts, no mask, no call.
      module.height = 5;
      first.deliver(frame(5));
      expect(outcome()).toBe("gap");
      await until(() => wallet.filesAt.shielded === 5);
      expect(module.lines().sort()).toEqual(["mod-shielded/file/commitments bytes=252-395 206", "mod-shielded/file/nullifiers bytes=42-69 206", "mod-shielded/manifest 200"]);
      expect(toHex(wallet.shielded.commitments)).toBe(toHex(files.commitments(5)));
      expect(pending()).toEqual([6, 8, 9]);
      await sleep(200);
      expect(module.requests.length).toBe(3);

      // The socket cut: every attempt to open it again is refused (it closes at once), and the tail reads go on about
      // every interval, the files' reads alone; a coin of the wallet's in a block of the cut shows as incoming before
      // the socket is back.
      module.height = 6;
      const cut = module.requests.length;
      let refusing = true;
      const refused = sockets.length;
      const refuse = setInterval(() => {
        for (const s of sockets.slice(refused)) if (refusing && s.onclose !== null && !s.sent.length) s.onclose({});
      }, 5);
      first.onclose?.({});
      await until(() => pending().includes(13));
      await sleep(200);
      refusing = false;
      clearInterval(refuse);
      expect(sockets.length - refused).toBeGreaterThan(5);
      const during = module.lines(cut);
      expect(during.length).toBeGreaterThanOrEqual(4);
      expect(during.every((l) => /^mod-shielded\/file\/(commitments|nullifiers) bytes=\d+- (206|416)$/.test(l))).toBe(true);
      expect(pending()).toEqual([6, 8, 9, 11, 12, 13]);
      expect(wallet.filesAt.shielded).toBeNull();
      expect(wallet.view().socket!.tailReads).toBeGreaterThanOrEqual(2);

      // Back: out of step, so one manifest and the files brought to its counts; then in step, nothing more is sent.
      const opened = sockets.length;
      await until(() => sockets.length > opened);
      module.height = 7;
      const second = sockets.at(-1)!;
      second.onopen?.({});
      const back = module.requests.length;
      second.deliver(JSON.stringify({ type: "subscribed" }));
      await until(() => wallet.filesAt.shielded === 7);
      expect(module.lines(back).sort()).toEqual(["mod-shielded/file/commitments bytes=504-539 206", "mod-shielded/file/nullifiers bytes=84-97 206", "mod-shielded/manifest 200"]);
      second.deliver(frame(7));
      expect(outcome()).toBe("already held");
      const settled = module.requests.length;
      await sleep(250);
      expect(module.requests.length).toBe(settled);
      // No sync ran on its own: no mask, no call, whatever the messages and the scan found.
      expect(module.requests.some((r) => r.path.includes("/masks/") || r.path.includes("/query/"))).toBe(false);
      expect(wallet.reports.map((r) => r.kind).every((k) => k === "tail reads" || k === "in step")).toBe(true);
    } finally {
      wallet.close();
    }
  });
});
