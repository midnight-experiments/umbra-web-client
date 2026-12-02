import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { fromHex, sha256Hex, toHex } from "../src/lib/bytes.js";
import { instantiateIpirClient, shippedDigest } from "../src/lib/umbradb.js";
import { BLOCK_MASKS_BYTES, masksFile, setupIdentifier } from "../src/pir/masks.js";
import { vectorBytes, vectorJson } from "./helpers.js";

/** An instance of the client whose next request draws the 32 bytes a test sets; every other draw is fresh. */
async function seededClient() {
  const bytes = await readFile(new URL("../vendor/universal-client/ipir-sp-client.wasm", import.meta.url));
  const digest = shippedDigest(await readFile(new URL("../vendor/universal-client/ipir-sp-client.wasm.sha256", import.meta.url), "utf8"));
  const seed: { next: Uint8Array | undefined } = { next: undefined };
  const ipir = await instantiateIpirClient(bytes, {
    sha256: digest,
    random: (target) => {
      if (seed.next !== undefined && target.length === 32) {
        target.set(seed.next);
        seed.next = undefined;
      } else crypto.getRandomValues(target);
    },
  });
  return { ipir, seed };
}

describe("the IPIR+SP client against the vectors", () => {
  it("computes every setup identifier of the profile", async () => {
    const vector = vectorJson("setup-identifier/identifiers.json");
    expect(vector.setups).toHaveLength(16);
    for (const setup of vector.setups) expect(toHex(await setupIdentifier(setup.rows))).toBe(setup.setupId);
  });

  it("puts a table's masks file together from its blocks and decodes the recorded answers", async () => {
    const { ipir, seed } = await seededClient();
    const table = vectorJson("ipir-sp/table.json");
    const build = vectorBytes("ipir-sp/block-masks-build.bin");
    const grow = vectorBytes("ipir-sp/block-masks-grow.bin");
    const blocks = [build.subarray(0, BLOCK_MASKS_BYTES), build.subarray(BLOCK_MASKS_BYTES), grow];
    let decoded = 0;
    for (const step of table.steps) {
      const masks = await masksFile(table.rows, blocks.slice(0, step.served));
      expect(masks.length).toBe(step.masksFileBytes);
      expect(await sha256Hex(masks)).toBe(step.masksFileSha256);
      const answers = vectorBytes(`ipir-sp/${step.answers}`);
      const reads: { row: number; cellsSha256: string; firstCells: number[]; lastCells: number[] }[] = Array.isArray(step.reads) ? step.reads : [step.reads];
      const t = ipir.client({ rows: table.rows, cols: step.served * 2048, masks });
      for (const [i, request] of table.requests.entries()) {
        seed.next = fromHex(request.randomness);
        const built = t.request(request.row);
        expect(built.bytes.length).toBe(request.requestBytes);
        expect(await sha256Hex(built.bytes)).toBe(request.requestSha256);
        const cells = t.decode(built.state, answers.subarray(i * step.answerBytes, (i + 1) * step.answerBytes));
        const read = reads.find((r) => r.row === request.row);
        if (read === undefined) continue;
        expect(await sha256Hex(new Uint8Array(cells.buffer, cells.byteOffset, cells.byteLength))).toBe(read.cellsSha256);
        expect([...cells.subarray(0, 4)]).toEqual(read.firstCells);
        expect([...cells.subarray(cells.length - 4)]).toEqual(read.lastCells);
        decoded++;
      }
      t.free();
    }
    expect(decoded).toBeGreaterThan(0);
  });
});
