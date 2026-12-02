import { describe, expect, it } from "vitest";

import { fromHex, toHex } from "../src/lib/bytes.js";
import { etagOfBytes, FILE_ETAG_DOMAIN, fileEtag, fileEtagInput } from "../src/lib/etag.js";
import { vectorJson } from "./helpers.js";

interface Row {
  readonly label: string;
  readonly module: string;
  readonly name: string;
  readonly genesis: string;
  readonly era: number;
  readonly bytes: string;
  readonly contentHash: string;
  readonly hashed: string;
  readonly etag: string;
  readonly differsFrom?: string;
  readonly differsIn?: string;
}

describe("the file etag against UmbraDB's vectors", () => {
  const vector = vectorJson<{ domain: string; rows: Row[] }>("file-etag/etags.json");

  it("gives every row's bytes hashed and etag, with WebCrypto", async () => {
    expect(vector.domain).toBe(FILE_ETAG_DOMAIN);
    expect(vector.rows.length).toBeGreaterThanOrEqual(11);
    for (const row of vector.rows) {
      const context = { genesis: row.genesis, era: row.era, module: row.module, name: row.name };
      expect(toHex(fileEtagInput(context, fromHex(row.contentHash, 32))), row.label).toBe(row.hashed);
      expect(await fileEtag(context, fromHex(row.contentHash, 32)), row.label).toBe(row.etag);
      expect(await etagOfBytes(context, fromHex(row.bytes)), row.label).toBe(row.etag);
    }
  });

  it("names every file of both modules, spends-chunks included", () => {
    const names = new Set(vector.rows.map((r) => `${r.module} ${r.name}`));
    for (const name of ["commitments", "nullifiers", "paths", "date-map"]) expect(names.has(`mod-shielded ${name}`)).toBe(true);
    for (const name of ["spends", "spends-chunks", "paths", "generation-paths", "first-coins", "first-coins-changes", "date-map"]) expect(names.has(`mod-dust ${name}`)).toBe(true);
  });

  it("gives another etag for a row that differs from another in one field", () => {
    const byLabel = new Map(vector.rows.map((r) => [r.label, r]));
    const differing = vector.rows.filter((r) => r.differsFrom !== undefined);
    expect(new Set(differing.map((r) => r.differsIn))).toEqual(new Set(["bytes", "genesis", "era", "module", "name"]));
    for (const row of differing) expect(row.etag).not.toBe(byLabel.get(row.differsFrom!)!.etag);
  });

  it("refuses a context it cannot encode", async () => {
    const hash = new Uint8Array(32);
    const context = { genesis: "00".repeat(32), era: 0, module: "mod-dust", name: "spends" };
    expect(() => fileEtagInput({ ...context, genesis: "AB".repeat(32) }, hash)).toThrow(RangeError);
    expect(() => fileEtagInput({ ...context, era: -1 }, hash)).toThrow(RangeError);
    expect(() => fileEtagInput({ ...context, era: 1.5 }, hash)).toThrow(RangeError);
    expect(() => fileEtagInput({ ...context, name: "Spends" }, hash)).toThrow(RangeError);
    expect(() => fileEtagInput(context, new Uint8Array(31))).toThrow(RangeError);
    // An era past 2^32 is encoded in its 8 bytes.
    expect(await fileEtag({ ...context, era: 2 ** 32 }, hash)).not.toBe(await fileEtag(context, hash));
  });

  it("gives the etag of every example manifest's file, the bytes of its label", async () => {
    const examples = vectorJson<{ manifests: { file: string; module: string; genesis: string; era: number; etags: Record<string, { label: string; contentHash: string; etag: string }> }[] }>("manifest/etags.json");
    let checked = 0;
    for (const m of examples.manifests) {
      for (const [name, e] of Object.entries(m.etags)) {
        const context = { genesis: m.genesis, era: m.era, module: m.module, name };
        expect(await etagOfBytes(context, new TextEncoder().encode(e.label)), `${m.file} ${name}`).toBe(e.etag);
        expect(await fileEtag(context, fromHex(e.contentHash, 32)), `${m.file} ${name}`).toBe(e.etag);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(80);
  });
});
