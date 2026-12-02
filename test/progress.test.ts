import { describe, expect, it } from "vitest";

import type { PhaseCost } from "../src/net/meter.js";
import { firstSyncPhases, phaseWords, syncProgress } from "../src/ui/progress.js";

/** A phase as the meter lists it: ended with a time, or under way with none. */
const phase = (name: string, ms: number): PhaseCost => ({ phase: name, at: 0, requests: 0, calls: 0, bytesUp: 0, bytesDown: 0, ms, networkMs: 0 });

describe("how far a first sync has come", () => {
  it("counts the phases a first sync runs: 21 with Dust, 10 without", () => {
    expect(firstSyncPhases(true).length).toBe(21);
    expect(firstSyncPhases(false).length).toBe(10);
    expect(firstSyncPhases(false).every((name) => name === "parameters" || name.startsWith("shielded"))).toBe(true);
  });

  it("says Starting before the first phase, then the phases under way, the shielded half's first", () => {
    expect(syncProgress([], true)).toEqual({ done: 0, total: 21, step: "Starting" });
    // The server's height is named while it is asked, and counts nothing.
    expect(syncProgress([phase("height", 0)], true)).toEqual({ done: 0, total: 21, step: "Asking the server its height" });
    const both = [phase("height", 40), phase("dust · files", 0), phase("shielded · files", 0)];
    expect(syncProgress(both, true)).toEqual({ done: 0, total: 21, step: "Reading the commitments file; Reading the Dust files" });
    const later = [phase("height", 40), phase("dust · files", 300), phase("shielded · files", 900), phase("dust · scan", 2), phase("dust · manifest", 0), phase("shielded · scan", 0)];
    expect(syncProgress(later, true)).toEqual({ done: 3, total: 21, step: "Scanning for this wallet's coins; Asking the server what it holds of the Dust" });
  });

  it("takes a phase with no time as ended once the next phase of its half began", () => {
    // `shielded · check` ended within the clock's resolution: its time is 0, and `shielded · masks` runs.
    const phases = [phase("shielded · files", 100), phase("shielded · scan", 30), phase("shielded · manifest", 20), phase("shielded · check", 0), phase("shielded · masks", 0)];
    expect(syncProgress(phases, false)).toEqual({ done: 4, total: 10, step: "Preparing the private reads" });
  });

  it("counts a phase's name once when a sync reads its files again at a newer height, and never a phase outside the list", () => {
    const again = [
      phase("shielded · files", 100),
      phase("shielded · scan", 30),
      phase("shielded · date map", 12),
      phase("dust · spends", 9),
      phase("shielded · files", 80),
      phase("shielded · scan", 0),
    ];
    // Two names ended (`files`, and `scan` at its first pass); the date map and a topic update's spends count nothing.
    expect(syncProgress(again, false)).toEqual({ done: 2, total: 10, step: "Scanning for this wallet's coins" });
  });

  it("reaches its total when every phase ended, and names the last phase when none runs", () => {
    const all = firstSyncPhases(true).map((name) => phase(name, 5));
    expect(syncProgress(all, true)).toEqual({ done: 21, total: 21, step: "Reading the ledger's parameters" });
  });

  it("has words for every phase a first sync runs, and gives an unknown phase its own name", () => {
    for (const name of ["height", ...firstSyncPhases(true)]) expect(phaseWords(name), name).not.toBe(name);
    expect(phaseWords("history · masks")).toBe("history · masks");
  });
});
