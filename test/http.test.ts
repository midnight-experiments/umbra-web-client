import { describe, expect, it } from "vitest";

import { sha256Hex } from "../src/lib/bytes.js";
import { FileShrank, heightAheadWait, ModuleClient, MovedOn, ServerError, TargetAhead } from "../src/net/http.js";
import { Meter } from "../src/net/meter.js";
import { standInFile, type StandInFile } from "./stand-in.js";

const bytes = (n: number, seed = 1): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 0xff);

function client(file: StandInFile): ModuleClient {
  return new ModuleClient("http://stand-in", "mod-shielded", file.fetch, new Meter());
}

describe("a tail read against a stand-in file route", () => {
  it("reads in parts from the byte after the last received, the file growing between two answers", async () => {
    let content = bytes(20);
    const file = standInFile(() => content, { limit: 8 });
    file.afterAnswer = (n) => {
      if (n === 1) content = bytes(30);
    };
    const tail = await client(file).tail("commitments", 0);
    expect(tail.bytes).toEqual(bytes(30));
    expect(tail.size).toBe(30);
    expect(tail.reachedEnd).toBe(true);
    expect(tail.etag).toBe(await sha256Hex(bytes(30)));
    expect(tail.answers).toBe(4);
    // Open ranges from the byte after the last received, and no If-Match on an append-only file.
    expect(file.requests.map((r) => r.range)).toEqual(["bytes=0-", "bytes=8-", "bytes=16-", "bytes=24-"]);
    expect(file.requests.every((r) => r.ifMatch === null)).toBe(true);
  });

  it("takes the bytes from the byte asked on when a range is answered 200 with the whole file", async () => {
    const file = standInFile(() => bytes(40), { ignoreRange: true });
    const tail = await client(file).tail("nullifiers", 12, { align: 7 });
    expect(tail.bytes).toEqual(bytes(40).subarray(12));
    expect(tail.size).toBe(40);
    expect(tail.reachedEnd).toBe(true);
  });

  it("takes a 416 whose size is the bytes held as nothing new, with the file's ETag", async () => {
    const file = standInFile(() => bytes(36));
    const tail = await client(file).tail("commitments", 36, { align: 36 });
    expect(tail.bytes.length).toBe(0);
    expect(tail.size).toBe(36);
    expect(tail.reachedEnd).toBe(true);
    expect(tail.etag).toBe(await sha256Hex(bytes(36)));
    expect(file.statuses).toEqual([416]);
  });

  it("refuses a 416 whose size is below the bytes held: the file is not the one held", async () => {
    const file = standInFile(() => bytes(30));
    const error = await client(file)
      .tail("commitments", 36)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FileShrank);
    expect((error as FileShrank).size).toBe(30);
    expect((error as FileShrank).held).toBe(36);
  });

  it("refuses an answer shorter than its Content-Range, and one that does not begin at the byte asked", async () => {
    const short = standInFile(() => bytes(20), { cut: 3 });
    await expect(client(short).tail("paths", 0)).rejects.toThrow(ServerError);
    const elsewhere = standInFile(() => bytes(20), { shift: 1 });
    await expect(client(elsewhere).tail("paths", 4)).rejects.toThrow(/wrong-range/);
  });

  it("keeps nothing of bytes that are not whole entries", async () => {
    const file = standInFile(() => bytes(25));
    await expect(client(file).tail("first-coins", 0, { align: 4 })).rejects.toThrow(/not-whole-entries/);
  });

  it("reads a closed range to a manifest's count, in parts, and refuses a file shorter than the count", async () => {
    const file = standInFile(() => bytes(50), { limit: 16 });
    const tail = await client(file).tail("commitments", 10, { to: 40 });
    expect(tail.bytes).toEqual(bytes(50).subarray(10, 40));
    expect(tail.reachedEnd).toBe(false);
    expect(file.requests.map((r) => r.range)).toEqual(["bytes=10-39", "bytes=26-39"]);
    await expect(client(file).tail("commitments", 10, { to: 60 })).rejects.toThrow(/short-file/);
    const atEnd = await client(file).tail("commitments", 40, { to: 50 });
    expect(atEnd.reachedEnd).toBe(true);
    expect(atEnd.etag).toBe(await sha256Hex(bytes(50)));
  });

  it("names the first answer's ETag in If-Match on the further ranges of a spends read, and reports a 412", async () => {
    let content = bytes(20, 3);
    const file = standInFile(() => content, { limit: 8 });
    const first = await sha256Hex(content);
    const whole = await client(file).tail("spends", 0, { pinAfterFirst: true });
    expect(whole.bytes).toEqual(content);
    expect(file.requests.map((r) => r.ifMatch)).toEqual([null, `"${first}"`, `"${first}"`]);

    // A block rewrites the chunk still filling between two answers: the next range is refused, nothing is kept.
    const moving = standInFile(() => content, { limit: 8 });
    moving.afterAnswer = (n) => {
      if (n === 1) content = bytes(24, 4);
    };
    const error = await client(moving)
      .tail("spends", 0, { pinAfterFirst: true })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MovedOn);
    expect(moving.statuses).toEqual([206, 412]);
  });

  it("reads a range as of a height with the manifest's etag in If-Match, and reports a 412", async () => {
    const content = bytes(96, 5);
    const paths: string[] = [];
    const file = standInFile(() => content);
    const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
      paths.push(new URL(String(input)).pathname);
      return file.fetch(input, init);
    }) as typeof fetch;
    const etag = await sha256Hex(content);
    const read = await new ModuleClient("http://stand-in", "mod-dust", fetcher, new Meter()).fileRange("generation-paths", 32, 96, etag, 32, { height: 12 });
    expect(read).toEqual(content.subarray(32));
    // The route of the height, the range closed and under the etag.
    expect(paths).toEqual(["/dust/12/file/generation-paths"]);
    expect(file.requests).toEqual([{ range: "bytes=32-95", ifMatch: `"${etag}"` }]);
    // The file changed in place since the manifest: its etag is another, the read is refused and nothing is returned.
    const other = await sha256Hex(bytes(64, 6));
    const error = await client(standInFile(() => bytes(64, 5)))
      .fileRange("generation-paths", 0, 64, other, 32, { height: 12 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MovedOn);
  });
});

describe("a read as of a height the server has not reached (409 height-ahead)", () => {
  /** A server at `served()` that refuses a read as of a height above it, with its height as `X-Umbra-Height`. */
  function ahead(served: () => number, content: Uint8Array) {
    const statuses: number[] = [];
    const file = standInFile(() => content);
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const at = Number(/\/(\d+)\/file\//.exec(new URL(String(input)).pathname)?.[1]);
      if (at <= served()) {
        const answer = await file.fetch(input, init);
        statuses.push(answer.status);
        return answer;
      }
      statuses.push(409);
      return new Response(JSON.stringify({ code: "height-ahead", message: `height ${at} is ahead`, latest: served() }), { status: 409, headers: { "x-umbra-height": String(served()) } });
    }) as typeof fetch;
    return { fetcher, statuses };
  }

  it("is asked again until served, after 1, 2, 4 and 8 times the first wait, then every 10", async () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((waits) => heightAheadWait(1000, waits))).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000, 10_000]);
    let height = 8;
    const { fetcher, statuses } = ahead(() => height, bytes(20));
    const waited: string[] = [];
    const reading = new ModuleClient("http://stand-in", "mod-shielded", fetcher, new Meter()).tail("commitments", 0, { height: 9, waitMs: 2, onWait: (text) => waited.push(text) });
    setTimeout(() => (height = 9), 20);
    expect((await reading).bytes).toEqual(bytes(20));
    expect(statuses.at(-1)).toBe(206);
    expect(statuses.slice(0, -1).every((status) => status === 409)).toBe(true);
    expect(waited[0]).toBe("waiting for the server to reach height 9 (it serves 8)");
  });

  it("throws TargetAhead at the first refusal for a client that does not wait beyond the server's committed height", async () => {
    const { fetcher, statuses } = ahead(() => 8, bytes(20));
    const impatient = new ModuleClient("http://stand-in", "mod-shielded", fetcher, new Meter(), { waitsBeyondCommitted: false });
    const error = await impatient.tail("commitments", 0, { height: 1008, waitMs: 2 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TargetAhead);
    expect([(error as TargetAhead).target, (error as TargetAhead).served]).toEqual([1008, 8]);
    expect(statuses).toEqual([409]);
    const ranged = await impatient.fileRange("generation-paths", 0, 20, "00", 1, { height: 1008, waitMs: 2 }).catch((e: unknown) => e);
    expect(ranged).toBeInstanceOf(TargetAhead);
  });
});

describe("the paths a module's requests are sent to", () => {
  /** Every request's method, path and query, as sent; each is answered `404`, which no read asks again. */
  function recording(): { fetcher: typeof fetch; sent: string[] } {
    const sent: string[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      sent.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
      return new Response(JSON.stringify({ error: { code: "not-found", message: url.pathname } }), { status: 404 });
    }) as typeof fetch;
    return { fetcher, sent };
  }

  /** One request of each route of a sync module, in a fixed order: the file routes of `name`, the table routes of `table`. */
  async function everyRoute(module: "mod-shielded" | "mod-dust", name: string, table: string): Promise<string[]> {
    const { fetcher, sent } = recording();
    const client = new ModuleClient("http://stand-in/", module, fetcher, new Meter());
    const genesis = "a1".repeat(32);
    const reads: (() => Promise<unknown>)[] = [
      () => client.serverHeight(name),
      () => client.latestManifest(),
      () => client.manifestAt(12),
      () => client.manifestAt(12, genesis),
      () => client.tail(name, 0),
      () => client.tail(name, 0, { height: 12 }),
      () => client.fileRange(name, 0, 8, "00"),
      () => client.fileRange(name, 0, 8, "00", 1, { height: 12 }),
      () => client.masks(12, table, 3, 4, genesis),
      () => client.query(12, table, genesis, new Uint8Array(4)),
      () => client.query(12, table, genesis, new Uint8Array(4), "2,1"),
    ];
    for (const read of reads) await expect(read()).rejects.toThrow();
    return sent;
  }

  it("names mod-shielded's routes /shielded/… and mod-dust's /dust/…, with no version and no module name", async () => {
    const g = "a1".repeat(32);
    expect(await everyRoute("mod-shielded", "commitments", "commitments")).toEqual([
      "GET /shielded/file/commitments",
      "GET /shielded/manifest",
      "GET /shielded/12/manifest",
      `GET /shielded/12/manifest?genesis=${g}`,
      "GET /shielded/file/commitments",
      "GET /shielded/12/file/commitments",
      "GET /shielded/file/commitments",
      "GET /shielded/12/file/commitments",
      `GET /shielded/12/masks/commitments/3/4?genesis=${g}`,
      `POST /shielded/12/query/commitments?genesis=${g}`,
      `POST /shielded/12/query/commitments?genesis=${g}&counts=2,1`,
    ]);
    expect(await everyRoute("mod-dust", "spends", "paths")).toEqual([
      "GET /dust/file/spends",
      "GET /dust/manifest",
      "GET /dust/12/manifest",
      `GET /dust/12/manifest?genesis=${g}`,
      "GET /dust/file/spends",
      "GET /dust/12/file/spends",
      "GET /dust/file/spends",
      "GET /dust/12/file/spends",
      `GET /dust/12/masks/paths/3/4?genesis=${g}`,
      `POST /dust/12/query/paths?genesis=${g}`,
      `POST /dust/12/query/paths?genesis=${g}&counts=2,1`,
    ]);
  });

  it("reads the ledger parameters at /chain/parameters, whichever module's client asks", async () => {
    for (const module of ["mod-shielded", "mod-dust"] as const) {
      const { fetcher, sent } = recording();
      await expect(new ModuleClient("http://stand-in", module, fetcher, new Meter()).parameters()).rejects.toThrow(/the ledger parameters/);
      expect(sent).toEqual(["GET /chain/parameters"]);
    }
  });
});
