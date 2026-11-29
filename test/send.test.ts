import { describe, expect, it } from "vitest";

import { scaleCompact } from "../src/keys.js";
import { fromHex, leToBigInt } from "../src/lib/bytes.js";
import { nodePlatform } from "../src/platform/node.js";
import { decodeCompact } from "../src/send/node.js";
import { chooseCoins } from "../src/send/shielded.js";
import { serializeCollapsedUpdate, updatesAround } from "../src/send/updates.js";
import type { ShieldedCoin } from "../src/sync/shielded.js";
import { vectorJson } from "./helpers.js";

describe("a transfer's pieces", () => {
  it("gives the ledger's local state a path's root from collapsed updates alone", async () => {
    const { ledger } = await nodePlatform();
    for (const name of ["merkle-path/full-group.json", "merkle-path/open-group.json"]) {
      const vector = vectorJson(name);
      if (vector.tree !== "zswap") continue;
      const position = vector.given.position as number;
      const siblings = (vector.computed.siblings as string[]).map((s) => fromHex(s, 32));
      const { left, right } = updatesAround(position, siblings);
      const update = (u: Parameters<typeof serializeCollapsedUpdate>[0]) => ledger.MerkleTreeCollapsedUpdate.deserialize(serializeCollapsedUpdate(u));
      let local = new ledger.ZswapLocalState();
      if (left !== null) local = local.applyCollapsedUpdate(update(left));
      expect(local.firstFree, name).toBe(BigInt(position));
      // The leaf itself as an update of one position, where a wallet inserts its coin.
      const leaf = leToBigInt(fromHex(vector.computed.leaf, 32));
      local = local.applyCollapsedUpdate(update({ start: BigInt(position), end: BigInt(position), hashes: [leaf] }));
      for (const u of right) local = local.applyCollapsedUpdate(update(u));
      expect(local.merkleTreeRoot, name).toBe(leToBigInt(fromHex(vector.computed.root, 32)));
    }
  });

  it("reads back the SCALE compact integers it writes", () => {
    for (const value of [0n, 1n, 63n, 64n, 16_383n, 16_384n, (1n << 30n) - 1n, 1n << 30n, (1n << 64n) - 1n, (1n << 254n) + 12_345n]) {
      expect(decodeCompact(scaleCompact(value))).toBe(value);
    }
    expect(() => decodeCompact(Uint8Array.of(0, 0))).toThrow();
  });

  it("spends the smallest coin that holds the amount, or the largest first", () => {
    const coin = (position: number, value: bigint): ShieldedCoin => ({ position, value, commitment: "", nonce: "", type: "t", nullifier: "", foundAt: 0, spentEntries: [] });
    const coins = [coin(1, 5n), coin(2, 50n), coin(3, 20n), coin(4, 7n)];
    expect(chooseCoins(coins, 6n).map((c) => c.position)).toEqual([4]);
    expect(chooseCoins(coins, 50n).map((c) => c.position)).toEqual([2]);
    expect(chooseCoins(coins, 60n).map((c) => c.position)).toEqual([2, 3]);
    expect(chooseCoins(coins, 82n).map((c) => c.position)).toEqual([2, 3, 4, 1]);
    expect(() => chooseCoins(coins, 83n)).toThrow();
    expect(() => chooseCoins(coins, 0n)).toThrow();
  });
});
