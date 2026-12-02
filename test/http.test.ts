import { describe, expect, it } from "vitest";

import { sha256Hex } from "../src/lib/bytes.js";
import { FileShrank, ModuleClient, MovedOn, ServerError } from "../src/net/http.js";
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
});
