import { describe, expect, it } from "vitest";

import { bigIntToLe, fromHex, leToBigInt, toHex } from "../src/lib/bytes.js";
import { decodeSpendChunk, firstCoinChangesOf, firstCoinMatches, firstCoinRecordParts, generationValue, type LedgerHashFunctions, merklePath, withSpentTime } from "../src/lib/umbradb.js";
import { nodePlatform } from "../src/platform/node.js";
import { kernelTreeHash } from "../src/sync/common.js";
import { firstCoinOf } from "../src/sync/dust.js";
import { vectorJson } from "./helpers.js";

describe("the Dust steps against the vectors", () => {
  it("computes a first coin's nonce, commitment and generation leaf from its record and the owner's key", async () => {
    const { ledger } = await nodePlatform();
    const vector = vectorJson("first-coins/records.json");
    expect(vector.firstCoins.length).toBeGreaterThan(0);
    for (const first of vector.firstCoins) {
      const owner = leToBigInt(fromHex(first.owner, 32));
      const record = fromHex(first.record, 64);
      expect(firstCoinMatches(fromHex(first.mapEntry), [fromHex(first.owner)])).toEqual([{ index: 0, key: 0 }]);
      const coin = firstCoinOf(ledger, owner, record);
      expect(toHex(bigIntToLe(coin.nonce, 32))).toBe(first.nonce);
      const commitment = ledger.dustCommitment({ ...coin, owner, ctime: new Date(coin.ctime), mtIndex: BigInt(coin.mtIndex) });
      expect(toHex(bigIntToLe(commitment, 32))).toBe(first.commitment);
      const parts = firstCoinRecordParts(record);
      const leaf = generationValue(ledger as unknown as LedgerHashFunctions, { value: parts.nightValue, owner, nonce: parts.initialNonce, dtime: parts.spentTime ?? undefined });
      expect(toHex(leaf)).toBe(first.generationLeaf);
    }
    // A Night spent: the change log's entry rewrites the record's spent time, and the leaf follows.
    const s = vector.spentInPlace;
    const owner = leToBigInt(fromHex(s.owner, 32));
    const [change] = firstCoinChangesOf(fromHex(s.change), [s.index]);
    const after = withSpentTime(fromHex(s.before, 64), change!.spentTime);
    expect(toHex(after)).toBe(s.after);
    for (const [record, leaf] of [
      [fromHex(s.before, 64), s.leafBefore],
      [after, s.leafAfter],
    ] as const) {
      const parts = firstCoinRecordParts(record);
      expect(toHex(generationValue(ledger as unknown as LedgerHashFunctions, { value: parts.nightValue, owner, nonce: parts.initialNonce, dtime: parts.spentTime ?? undefined }))).toBe(leaf);
    }
  });

  it("decodes the spend file's chunks", () => {
    const vector = vectorJson("dust-spends/chunks.json");
    for (const chunk of vector.chunks) {
      const decoded = decodeSpendChunk(fromHex(chunk.bytes));
      expect(decoded.first).toBe(chunk.first);
      expect(decoded.count).toBe(chunk.count);
      expect(decoded.firstHeight).toBe(chunk.firstHeight);
    }
  });
});

describe("Merkle paths with the kernel's hash", () => {
  it("assembles the Mainnet Zswap vectors' paths to their roots", async () => {
    const { kernel } = await nodePlatform();
    const hash = kernelTreeHash(kernel);
    for (const file of ["merkle-path/full-group.json", "merkle-path/open-group.json"]) {
      const { given, computed } = vectorJson(file);
      const path = merklePath(hash, { size: given.size, closedRoots: fromHex(given.closedRoots), openRoot: fromHex(given.openRoot, 32) }, given.position, fromHex(given.record), {
        expectedRoot: fromHex(given.root, 32),
      });
      expect(toHex(path.leaf)).toBe(computed.leaf);
      expect(path.siblings.map(toHex)).toEqual(computed.siblings);
      expect(path.goesLeft).toEqual(computed.goesLeft);
      expect(toHex(path.root)).toBe(computed.root);
    }
  });

  it("assembles the generation tree's paths, whose leaves change in place", async () => {
    const { kernel, ledger } = await nodePlatform();
    const hash = kernelTreeHash(kernel);
    const vector = vectorJson("dust-generation-path/groups.json");
    let checked = 0;
    for (const height of vector.heights) {
      const manifest = typeof height.manifest === "string" ? JSON.parse(height.manifest) : height.manifest;
      const size = manifest["first-coins"].entries;
      const roots = { size, closedRoots: fromHex(height.fileGenerationPaths), openRoot: fromHex(manifest["generation-paths"].openRoot, 32) };
      for (const read of height.reads) {
        const owner = leToBigInt(fromHex(read.owner, 32));
        const parts = firstCoinRecordParts(fromHex(read.firstCoinRecord, 64));
        const leaf = generationValue(ledger as unknown as LedgerHashFunctions, { value: parts.nightValue, owner, nonce: parts.initialNonce, dtime: parts.spentTime ?? undefined });
        expect(toHex(leaf)).toBe(read.leaf);
        const record = fromHex(read.record);
        expect(toHex(record.subarray(32 * read.slot, 32 * read.slot + 32))).toBe(read.leaf);
        const path = merklePath(hash, roots, read.index, record, { expectedRoot: fromHex(manifest["generation-paths"].root, 32), tree: { name: "test/dust-generations", inPlace: true } });
        expect(path.siblings.map(toHex)).toEqual(read.siblings);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5);
  });
});
