/**
 * A call the server has no room for. `503 server-busy` (as many answers in the making as the server takes at a time) is
 * sent again, the same bytes at the same height, after `Retry-After` and a random part of it, a bounded number of times;
 * `503 height-busy` (an older height whose tables the server has no room to prepare again) moves the update to the
 * latest height, as a height gone does. Against a stand-in answer, then in a whole sync against `PathsWorld`. The
 * stand-ins' `Retry-After` is a fraction of a second, so that no test waits a server's 2.
 */

import { describe, expect, it } from "vitest";

import { BUSY_RETRIES, busyWait, ModuleClient, Refusal, ServerBusy } from "../src/net/http.js";
import { Meter } from "../src/net/meter.js";
import { targetGone, withRestarts } from "../src/sync/common.js";
import { PathsWorld } from "./paths-world.js";

const GENESIS = "9a".repeat(32);
/** The refusal's body as UmbraDB writes it (its vector `calls/server-busy.txt`). */
const BUSY = '{"code":"server-busy","message":"this server is answering as many calls as it takes at a time: send the same call again later","latest":100,"manifest":"/shielded/100/manifest"}';

/** A server that refuses the first `refusals` calls `503 server-busy`, then answers. */
function busyServer(refusals: number) {
  const sent: { url: string; body: Uint8Array; at: number }[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), body: Uint8Array.from(init?.body as Uint8Array), at: performance.now() });
    if (sent.length <= refusals) return new Response(BUSY, { status: 503, headers: { "content-type": "application/json; charset=utf-8", "retry-after": "0.02", "x-umbra-height": "101" } });
    return new Response(Uint8Array.of(7, 8, 9), { status: 200 });
  }) as typeof fetch;
  const meter = new Meter();
  const lines: string[] = [];
  return { sent, meter, lines, client: new ModuleClient("http://stand-in", "mod-shielded", fetcher, meter, { onBusy: (text) => lines.push(text) }) };
}

describe("a call refused 503 server-busy", () => {
  it("is sent again, the same bytes at the same height, until the server answers it", async () => {
    const { sent, meter, lines, client } = busyServer(3);
    const body = Uint8Array.of(1, 2, 3, 4);
    expect(await client.query(100, "commitments", GENESIS, body, "1")).toEqual(Uint8Array.of(7, 8, 9));
    expect(sent.map((s) => s.url)).toEqual(Array(4).fill(`http://stand-in/shielded/100/query/commitments?genesis=${GENESIS}&counts=1`));
    expect(sent.every((s) => s.body.length === 4 && s.body.every((b, i) => b === body[i]))).toBe(true);
    // Never before the 20 ms of `Retry-After` (a timer may end a millisecond early).
    for (let i = 1; i < sent.length; i++) expect(sent[i]!.at - sent[i - 1]!.at).toBeGreaterThanOrEqual(19);
    // Each refusal counted, with the bytes it took up, and told to the sync's log.
    expect(meter.requests.map((r) => [r.status, r.bytesUp])).toEqual([[503, 4], [503, 4], [503, 4], [200, 4]]);
    expect(lines.length).toBe(3);
    expect(lines[0]).toMatch(/^a call to commitments: 503 server-busy; sent again in 0\.0 s$/);
  });

  it("ends with one clear error when the server never answers it, and the update does not start again", async () => {
    const { sent, client } = busyServer(Number.POSITIVE_INFINITY);
    let runs = 0;
    const error = await withRestarts(
      async () => undefined,
      () => {
        runs++;
        return client.query(100, "paths", GENESIS, Uint8Array.of(1));
      },
      () => undefined,
      100,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServerBusy);
    expect(String(error)).toBe("ServerBusy: the server is busy: it refused a call to paths 11 times (503 server-busy); try again later");
    expect(sent.length).toBe(BUSY_RETRIES + 1);
    expect(runs).toBe(1);
  });

  it("waits Retry-After, 2 seconds without one and 10 at most, and up to as much again at random", () => {
    expect([undefined, 2, 5, 3600].map((s) => busyWait(s, () => 0))).toEqual([2000, 2000, 5000, 10_000]);
    expect([undefined, 2, 5, 3600].map((s) => busyWait(s, () => 0.5))).toEqual([3000, 3000, 7500, 15_000]);
    const waits = Array.from({ length: 200 }, () => busyWait(2));
    expect(waits.every((w) => w >= 2000 && w < 4000)).toBe(true);
    expect(new Set(waits).size).toBeGreaterThan(100);
  });

  it("is no height gone, and 503 height-busy is", () => {
    const refusal = (code: string): Refusal => new Refusal(503, code, "", 101, "/shielded/101/manifest", 2);
    expect(targetGone(refusal("server-busy"), 100)).toBeUndefined();
    expect(targetGone(refusal("height-busy"), 100)?.latest).toBe(101);
  });
});

describe("a sync at a busy server", () => {
  const world = (): Promise<PathsWorld> =>
    PathsWorld.create({ height: 100, coins: [{ position: 5, value: 1n }], shieldedSize: 10, chains: [{ index: 0, position: 0, nightValue: 10n ** 12n, spentTime: null }], dustSize: 4, firstCoins: 2 });

  it("passes at the height it began at when a call is refused server-busy twice", async () => {
    const server = await world();
    let refusals = 2;
    server.busy = (area, name) => (area === "shielded" && name === "paths" && refusals-- > 0 ? "server-busy" : undefined);
    const { wallet } = await server.wallet();
    try {
      const report = await wallet.sync();
      expect(report.error).toBeUndefined();
      expect(server.calls("shielded", "paths").map((q) => [q.height, q.status])).toEqual([[100, 503], [100, 503], [100, 200]]);
      // No other call was sent again.
      expect(server.calls("shielded", "commitments").length).toBe(1);
      expect(wallet.shielded.state.coins.map((c) => c.pathHeight)).toEqual([100]);
      expect(report.log.filter((line) => line.startsWith("mod-shielded: a call to paths: 503 server-busy; sent again in ")).length).toBe(2);
    } finally {
      wallet.close();
    }
  });

  it("ends with the busy server named when a call is always refused, the other module's result kept", async () => {
    const server = await world();
    server.busy = (area, name) => (area === "shielded" && name === "paths" ? "server-busy" : undefined);
    const { wallet } = await server.wallet();
    try {
      const report = await wallet.sync();
      expect(report.error).toBe("shielded: ServerBusy: the server is busy: it refused a call to paths 11 times (503 server-busy); try again later");
      expect(server.calls("shielded", "paths").map((q) => [q.height, q.status])).toEqual(Array(11).fill([100, 503]));
      expect(wallet.shielded.state.manifest).toBeNull();
      expect(wallet.dust?.state.manifest?.height).toBe(100);
      // The server has room again: the next sync passes.
      delete server.busy;
      expect((await wallet.sync()).error).toBeUndefined();
      expect(wallet.shielded.state.coins.map((c) => c.pathHeight)).toEqual([100]);
    } finally {
      wallet.close();
    }
  });

  it("moves to the latest height when a call is refused height-busy", async () => {
    const server = await world();
    // Height 101 is ready; the server shows 100 until the first call to `paths`.
    await server.spendNight(0, server.time - 60n);
    const at = (h: number): void => void (server.height = server.shieldedModule.height = server.dustModule.height = h);
    at(100);
    server.busy = (area, name, height) => {
      if (area !== "shielded" || name !== "paths" || height !== 100) return undefined;
      at(101);
      return "height-busy";
    };
    const { wallet } = await server.wallet();
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      expect(server.calls("shielded", "paths").map((q) => [q.height, q.status])).toEqual([[100, 503], [101, 200]]);
      expect(wallet.shielded.state.coins.map((c) => c.pathHeight)).toEqual([101]);
    } finally {
      wallet.close();
    }
  });
});
