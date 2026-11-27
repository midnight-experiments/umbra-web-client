import { describe, expect, it } from "vitest";

import { fromHex, toHex } from "../src/lib/bytes.js";
import { nodePlatform } from "../src/platform/node.js";
import { settleOutput } from "../src/sync/shielded-crypto.js";
import { vectorJson } from "./helpers.js";

describe("the shielded steps against the vectors", () => {
  it("scans the fixture chain's commitments file with each wallet's secret", async () => {
    const { kernel } = await nodePlatform();
    const chain = vectorJson("commitments-file/fixture-chain.json");
    const file = fromHex(chain.heights.at(-1).file);
    const scan = vectorJson("commitments-file/scan.json");
    for (const wallet of scan.wallets) {
      expect(kernel.scan(file, fromHex(wallet.secret)), `wallet ${wallet.name}`).toEqual(wallet.matches);
      // Pad 0 of each entry's point is the vector's (null for the entry of zeros).
      for (const [i, pad] of (wallet.pads as (string | null)[]).entries()) {
        const pads = kernel.pads(file.subarray(36 * i, 36 * i + 32), fromHex(wallet.secret));
        if (pad === null) expect(pads).toBeNull();
        else expect(toHex(pads!.subarray(0, 32))).toBe(pad);
      }
    }
    // A forged entry matches the scan and is a candidate like the wallet's own; only the record settles them.
    const a = scan.wallets.find((w: { name: string }) => w.name === scan.candidates.wallet);
    expect(kernel.scan(fromHex(scan.candidates.file), fromHex(a.secret))).toEqual(scan.candidates.matches);
  });

  it("settles each match with its read record, and drops the other wallet's outputs", async () => {
    const { kernel, ledger } = await nodePlatform();
    const vector = vectorJson("read-record/decrypt.json");
    let settled = 0;
    for (const wallet of vector.wallets) {
      const keys = { scanSecret: fromHex(wallet.secret), coinPublicKey: wallet.coinPublicKey as string };
      for (const output of wallet.outputs) {
        const result = settleOutput(ledger, kernel, fromHex(output.entry), fromHex(output.record), keys);
        if ("reason" in result) throw new Error(`position ${output.position}: ${result.reason}`);
        expect(result.commitment).toBe(output.commitment);
        expect({ ...result.coin, value: result.coin.value.toString() }).toEqual(output.coin);
        settled++;
      }
      for (const other of wallet.others) {
        const result = settleOutput(ledger, kernel, fromHex(other.entry), fromHex(other.record), keys);
        expect("reason" in result, `position ${other.position}`).toBe(true);
      }
    }
    expect(settled).toBeGreaterThan(5);
  });
});
