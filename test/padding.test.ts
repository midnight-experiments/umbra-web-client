import { describe, expect, it } from "vitest";

import { parseManifest } from "../src/lib/umbradb.js";
import { paddedCount, planPadded } from "../src/pir/reader.js";
import { vectorJson } from "./helpers.js";

describe("how a call is padded", () => {
  it("gives each policy's count for the rows read of a table", () => {
    const counts = (padding: Parameters<typeof paddedCount>[0]): number[] => [0, 1, 2, 3, 4, 5, 8, 9, 16, 17, 32].map((n) => paddedCount(padding, n, 32));
    expect(counts("full")).toEqual([32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32]);
    expect(counts("pad8")).toEqual([8, 8, 8, 8, 8, 8, 8, 32, 32, 32, 32]);
    expect(counts("pad4")).toEqual([4, 4, 4, 4, 4, 16, 16, 16, 16, 32, 32]);
    expect(counts("pow2")).toEqual([1, 1, 2, 4, 4, 8, 8, 16, 16, 32, 32]);
    expect(counts("none")).toEqual([0, 1, 2, 3, 4, 5, 8, 9, 16, 17, 32]);
    // Never more than a call sends to one table (11 with three tables).
    expect(paddedCount("pad4", 5, 11)).toBe(11);
    expect(paddedCount("pow2", 9, 11)).toBe(11);
  });

  it("plans the wallet's rows first, then dummies, and no call only without padding", () => {
    const manifest = parseManifest("mod-shielded", vectorJson("manifest/shielded-mainnet.json"));
    const reads = [
      { table: 0, row: 7 },
      { table: 0, row: 7 },
      { table: 0, row: 9 },
      { table: 0, row: 300 },
    ];
    const [plan] = planPadded(manifest, "commitments", reads, "pow2");
    expect(plan!.requests.map((r) => r.real)).toEqual([true, true, true, false]);
    expect(plan!.requests.slice(0, 3).map((r) => r.row)).toEqual([7, 9, 300]);
    expect(plan!.layout.counts).toEqual([4]);
    expect(plan!.layout.bodyBytes).toBe(4 * 40_228);
    expect(planPadded(manifest, "commitments", [], "pow2").map((p) => p.requests.length)).toEqual([1]);
    expect(planPadded(manifest, "commitments", [], "pad8").map((p) => p.requests.length)).toEqual([8]);
    expect(planPadded(manifest, "commitments", [], "none")).toEqual([]);
    const full = planPadded(manifest, "commitments", reads, "full");
    expect(full).toHaveLength(1);
    expect(full[0]!.layout.full).toBe(true);
    // 33 rows of one table are two calls under every policy.
    const many = Array.from({ length: 33 }, (_, row) => ({ table: 0, row }));
    expect(planPadded(manifest, "commitments", many, "pow2").map((p) => p.requests.length)).toEqual([32, 1]);
  });
});
