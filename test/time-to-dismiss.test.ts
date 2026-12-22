/**
 * Decision 13 of spec 00105: a NIGHT transfer whose whole takes longer to dismiss than the ledger allows for its size,
 * which the node refuses, is refused at the draft, before the review and the proof, with both times and the most one
 * transfer of the token can send, in the Rust library's words. Against the stand-in server whose tables answer real
 * records (`PathsWorld`), under Preprod's ledger parameters (2 µs a byte, at least 15 ms) unless a test gives others.
 */

import * as L from "@midnightntwrk/ledger-v9";
import { describe, expect, it } from "vitest";

import { fromHex, toHex } from "../src/lib/bytes.js";
import type { UnshieldedOutput } from "../src/sync/unshielded.js";
import type { Wallet } from "../src/wallet.js";
import { CHAIN_PARAMETERS, PathsWorld } from "./paths-world.js";
import { drawn } from "./stand-in.js";

/** NIGHT's token type: 32 zero bytes. */
const NIGHT_TYPE = "0".repeat(64);
/** One NIGHT in its base units (6 decimals). */
const ONE = 1_000_000n;
/** A million NIGHT, in stars: Dust for many fees. */
const MANY = 10n ** 12n;

/** A NIGHT output of this wallet's, as its unshielded sync keeps the row. */
const row = (n: number, value: bigint): UnshieldedOutput => ({
  intentHash: toHex(drawn(900 + n, 32)),
  outputNo: 0,
  tokenType: NIGHT_TYPE,
  value,
  height: 90 + n,
  txIndex: 0,
  blockTime: "2026-12-21T00:00:00.000Z",
  spentHeight: null,
  spentTxIndex: null,
});

const newWorld = () =>
  PathsWorld.create({ height: 100, coins: [{ position: 3, value: 1_000n }], shieldedSize: 10, chains: [{ index: 0, position: 0, nightValue: MANY, spentTime: null }], dustSize: 4, firstCoins: 2 });

/** A synced wallet of the world whose unshielded half holds `values` as NIGHT outputs, at the world's height. */
async function holding(world: PathsWorld, values: readonly bigint[]): Promise<Wallet> {
  const { wallet } = await world.wallet();
  expect((await wallet.sync()).error).toBeUndefined();
  const half = wallet.unshielded!;
  half.state.height = world.height;
  half.state.outputs = values.map((v, i) => row(i, v));
  return wallet;
}

/** A NIGHT transfer's review, or its refusal's words, with the steps it went through. */
async function review(wallet: Wallet, amount: bigint) {
  const steps: { step: string; state: string }[] = [];
  const to = wallet.view().addresses.unshielded!;
  try {
    const r = await wallet.reviewSend({ kind: "unshielded", type: NIGHT_TYPE, amount, to }, (p) => steps.splice(0, steps.length, ...p.steps));
    return { review: r, steps: steps.map((s) => `${s.step} ${s.state}`) };
  } catch (error) {
    return { refused: (error as Error).message, steps: steps.map((s) => `${s.step} ${s.state}`) };
  }
}

/** What a refused transfer left behind: no output marked sent, no coin or chain held, no transfer under review. */
const nothingLeft = (wallet: Wallet) => ({
  marked: wallet.unshielded!.state.outputs.filter((o) => o.sentIn !== undefined).length,
  held: [...wallet.holds.positions(), ...wallet.holds.chains()].length,
  reviewing: wallet.reviewed,
});

describe("a NIGHT transfer too slow to dismiss for its size is refused at the draft (Decision 13)", () => {
  it("the use case: 12 NIGHT from outputs of 8 and 6 is refused at step Fee in Dust, before the review and the proof, with both times and what one transfer can send; 5 NIGHT, one output with change, is drafted", async () => {
    const wallet = await holding(await newWorld(), [8n * ONE, 6n * ONE]);
    try {
      expect(await review(wallet, 12n * ONE)).toEqual({
        refused:
          "The transfer could not be built: spending 2 outputs, this transfer would take 16.690ms to dismiss, more than the 15.000ms the ledger allows for its size: one transfer can send any amount up to 8 NIGHT. Nothing was submitted.",
        steps: ["Outputs and signature done", "Fee in Dust failed"],
      });
      expect(nothingLeft(wallet)).toEqual({ marked: 0, held: 0, reviewing: null });

      const within = await review(wallet, 5n * ONE);
      expect(within.steps).toEqual(["Outputs and signature done", "Fee in Dust done"]);
      expect({ outputs: within.review?.outputs.map((o) => o.value), change: within.review?.change }).toEqual({ outputs: [String(6n * ONE)], change: String(ONE) });
    } finally {
      wallet.close();
    }
  });

  it("what one transfer can send is what the most outputs within the limit hold: past a count still over it, in NIGHT with its decimals", async () => {
    // 11 NIGHT takes all three outputs; two with change are still over the limit under Preprod's parameters, one is not.
    const wallet = await holding(await newWorld(), [5_250_000n, 4n * ONE, 3n * ONE]);
    try {
      expect((await review(wallet, 11n * ONE)).refused).toBe(
        "The transfer could not be built: spending 3 outputs, this transfer would take 20.162ms to dismiss, more than the 15.000ms the ledger allows for its size: one transfer can send any amount up to 5.25 NIGHT. Nothing was submitted.",
      );
      expect(nothingLeft(wallet)).toEqual({ marked: 0, held: 0, reviewing: null });
    } finally {
      wallet.close();
    }
  });

  it("under parameters where even one output with change is over the limit, the refusal says one transfer cannot spend one", async () => {
    // Preprod's parameters with the least time to dismiss (`min_time_to_dismiss`, 15 ms: picoseconds, little-endian) at
    // 5 ms: what a transaction may take is then 2 µs a byte. Nothing else differs.
    const hex = (CHAIN_PARAMETERS.parameters as string).replace(/^0x/, "");
    const at = hex.indexOf("00d6117e03");
    expect({ even: at % 2, once: hex.indexOf("00d6117e03", at + 1) }).toEqual({ even: 0, once: -1 });
    const changed = hex.slice(0, at) + "00f2052a01" + hex.slice(at + 10);
    const [was, now] = [hex, changed].map((h) => L.LedgerParameters.deserialize(fromHex(h)).toString().split("\n"));
    expect(was!.flatMap((line, i) => (line === now![i] ? [] : [line.trim(), now![i]!.trim()]))).toEqual(["min_time_to_dismiss: 15.000ms,", "min_time_to_dismiss: 5.000ms,"]);
    const world = await newWorld();
    world.chainParameters = { ...CHAIN_PARAMETERS, parameters: `0x${changed}` };
    const wallet = await holding(world, [6n * ONE]);
    try {
      expect(await review(wallet, 5n * ONE)).toEqual({
        refused: expect.stringMatching(
          /^The transfer could not be built: spending 1 output, this transfer would take 13\.219ms to dismiss, more than the 7\.\d{3}ms the ledger allows for its size: under the ledger's parameters in force, one transfer cannot spend even one output of this token and return change\. Nothing was submitted\.$/,
        ),
        steps: ["Outputs and signature done", "Fee in Dust failed"],
      });
      expect(nothingLeft(wallet)).toEqual({ marked: 0, held: 0, reviewing: null });
    } finally {
      wallet.close();
    }
  });
});
