import { readFileSync } from "node:fs";

import * as L from "@midnightntwrk/ledger-v9";
import { describe, expect, it } from "vitest";

import type { WalletKeys } from "../src/keys.js";
import { firstCoinRecord } from "../src/lib/umbradb.js";
import { chooseFeeCoins, DustTooLow, feeChains, payFeeWithDust } from "../src/send/dust.js";
import type { DustChain, DustWallet } from "../src/sync/dust.js";
import { LedgerWorld, NETWORK, prove } from "./ledger-world.js";

/**
 * The shared case table (spec 00105, F1): midnight-wallet `c553042`'s Dust coin choice ported line for line onto
 * abstract coins (`resources/00105-wallet-shared-fixes/fee-cases/reference.mjs`). The Rust library tests its choice
 * against the same table: the same chains, in the same order, each paying the same share.
 */
interface FeeCase {
  readonly name: string;
  readonly coins: readonly { readonly id: string; readonly index: number; readonly value: string }[];
  /** `existing`: the Dust the transaction already carries (the dApp table's cases only). */
  readonly price: { readonly base: string; readonly intent: string; readonly perSpend: string; readonly existing?: string };
  readonly expected:
    | { readonly ok: true; readonly order: string; readonly fee: string; readonly passes: number; readonly taken: readonly { readonly id: string; readonly pays: string }[] }
    | { readonly ok: false; readonly reason: string };
}
const TABLE = JSON.parse(readFileSync(new URL("./fixtures/fee-cases.json", import.meta.url), "utf8")) as { readonly cases: readonly FeeCase[] };
/** The dApp fee's cases (Decision 6): the same choice with Dust the transaction already carries, netted on every pass. */
const DAPP_TABLE = JSON.parse(readFileSync(new URL("./fixtures/dapp-fee-cases.json", import.meta.url), "utf8")) as { readonly cases: readonly FeeCase[] };

const NIGHT = 5_000_000_000n;

describe("the Dust that pays a fee, chosen as midnight-wallet chooses it: the shared case table", () => {
  for (const c of TABLE.cases) {
    it(c.name, () => {
      // The pool in its order: ascending generation index.
      const pool = c.coins.map((coin) => ({ id: coin.id, index: coin.index, value: BigInt(coin.value) })).toSorted((a, b) => a.index - b.index);
      const base = BigInt(c.price.base);
      // The table's price: the fee with n Dust inputs.
      const feeWith = (inputs: readonly unknown[]) => base + BigInt(c.price.intent) + BigInt(c.price.perSpend) * BigInt(inputs.length);
      if (c.expected.ok) {
        const choice = chooseFeeCoins(pool, base, feeWith);
        expect({ order: choice.order, fee: choice.fee.toString(), passes: choice.passes, taken: choice.taken.map((t) => ({ id: t.coin.id, pays: t.pays.toString() })) }).toEqual({
          order: c.expected.order,
          fee: c.expected.fee,
          passes: c.expected.passes,
          taken: c.expected.taken,
        });
      } else {
        let refused: unknown;
        try {
          chooseFeeCoins(pool, base, feeWith);
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(DustTooLow);
        expect((refused as DustTooLow).reason).toBe(c.expected.reason);
        // What the refusal says is so: the fee it gives is more than the coins worth more than 0 hold.
        const said = /^the fee(?:, | with every coin spent, about )(\d+) specks, is more than the Dust coins that can pay now hold at the declared time \((\d+) in /.exec((refused as DustTooLow).message);
        expect(said).not.toBeNull();
        expect(BigInt(said![1]!)).toBeGreaterThan(BigInt(said![2]!));
      }
    });
  }

  // Not in the shared table: a case where what a spend adds to the fee decides the coins. Its expected figures are
  // reference.mjs's, run on this case.
  it("takes a third coin when the cost of each spend leaves two short, though two would hold the fee without it", () => {
    const pool = [
      { id: "a", value: 200n },
      { id: "b", value: 260n },
      { id: "c", value: 1000n },
    ];
    const choice = chooseFeeCoins(pool, 200n, (inputs) => 250n + 100n * BigInt(inputs.length));
    expect({ order: choice.order, fee: choice.fee, passes: choice.passes, taken: choice.taken.map((t) => [t.coin.id, t.pays]) }).toEqual({
      order: "smallest-first",
      fee: 550n,
      passes: 2,
      taken: [
        ["a", 200n],
        ["b", 260n],
        ["c", 90n],
      ],
    });
  });
});

describe("the Dust a dApp's transaction carries, netted as midnight-wallet nets it: the shared dApp case table", () => {
  for (const c of DAPP_TABLE.cases) {
    it(c.name, () => {
      const pool = c.coins.map((coin) => ({ id: coin.id, index: coin.index, value: BigInt(coin.value) })).toSorted((a, b) => a.index - b.index);
      const base = BigInt(c.price.base);
      const existing = BigInt(c.price.existing!);
      const priced: number[] = [];
      const feeWith = (inputs: readonly unknown[]) => (priced.push(inputs.length), base + BigInt(c.price.intent) + BigInt(c.price.perSpend) * BigInt(inputs.length));
      if (c.expected.ok) {
        const choice = chooseFeeCoins(pool, base, feeWith, existing);
        expect({ order: choice.order, fee: choice.fee.toString(), passes: choice.passes, taken: choice.taken.map((t) => ({ id: t.coin.id, pays: t.pays.toString() })) }).toEqual({
          order: c.expected.order,
          fee: c.expected.fee,
          passes: c.expected.passes,
          taken: c.expected.taken,
        });
        // The shares pay the fee less the carried Dust; with none taken the carried Dust covers it, and nothing is priced.
        const paid = choice.taken.reduce((sum, t) => sum + t.pays, 0n);
        if (choice.taken.length > 0) expect(paid).toBe(choice.fee - existing);
        else expect({ covered: existing >= choice.fee, priced }).toEqual({ covered: true, priced: [] });
      } else {
        let refused: unknown;
        try {
          chooseFeeCoins(pool, base, feeWith, existing);
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(DustTooLow);
        expect((refused as DustTooLow).reason).toBe(c.expected.reason);
        // What the refusal says is so: the fee less the carried Dust is more than the coins worth more than 0 hold.
        const said = /^the fee(?: with every coin spent)? less the (\d+) specks the transaction carries, (?:about )?(\d+) specks, is more than the Dust coins that can pay now hold at the declared time \((\d+) in /.exec(
          (refused as DustTooLow).message,
        );
        expect(said).not.toBeNull();
        expect(BigInt(said![1]!)).toBe(existing);
        expect(BigInt(said![2]!)).toBeGreaterThan(BigInt(said![3]!));
      }
    });
  }
});

describe("the chains that can pay a fee, and a transfer's fee paid by two", () => {
  it("gives every chain that can pay now, those worth 0 included, in ascending generation index", () => {
    const parameters = L.LedgerParameters.initialParameters().dust;
    const height = 100;
    const blockTime = new Date("2026-12-15T00:00:00Z");
    const made = new Date(blockTime.getTime() - 30 * 86_400_000);
    const sk = L.sampleDustSecretKey();
    const keys = { dust: sk, dustPublicKey: sk.publicKey } as unknown as WalletKeys;
    const chain = (index: number, nightValue: bigint, change: Partial<DustChain> & { readonly spentTime?: bigint; readonly ctime?: number } = {}): DustChain => {
      const { spentTime, ctime, ...rest } = change;
      const last = { initialValue: 0n, nonce: BigInt(index + 1), seq: 0, ctime: ctime ?? made.getTime(), backingNight: "00".repeat(32), mtIndex: index };
      const record = firstCoinRecord({ initialNonce: new Uint8Array(32).fill(index), initialValue: 0n, creationTime: BigInt(Math.floor(made.getTime() / 1000)), position: BigInt(index), nightValue, spentTime: spentTime ?? null });
      return { index, record, first: last, last, steps: 0, status: "checked", commitmentPathHeight: height, generationPathHeight: height, commitmentPath: [], generationPath: [], ...rest };
    };
    const wallet = {
      state: {
        manifest: {
          height,
          blockTime: blockTime.toISOString(),
          parameters: { nightDustRatio: String(parameters.nightDustRatio), generationDecayRate: String(parameters.generationDecayRate), dustGracePeriodSeconds: String(parameters.dustGracePeriodSeconds) },
        },
        chains: [
          chain(9, 2_000_000n),
          // Its Night spent 20 days ago: worth 0 now, and in the pool.
          chain(2, 1_000_000n, { spentTime: BigInt(Math.floor(made.getTime() / 1000) + 10 * 86_400) }),
          chain(5, 3_000_000n),
          chain(4, 9_000_000n, { status: "waiting" }),
          chain(7, 9_000_000n, { sentIn: "ab".repeat(32) }),
          chain(6, 9_000_000n),
          chain(3, 9_000_000n, { commitmentPathHeight: height - 1 }),
          chain(8, 9_000_000n, { ctime: blockTime.getTime() + 1000 }),
        ],
      },
    } as unknown as DustWallet;
    const pool = feeChains(L, keys, wallet, new Set([6]));
    expect(pool.map((c) => c.chain.index)).toEqual([2, 5, 9]);
    expect(pool.map((c) => c.value > 0n)).toEqual([false, true, true]);
    expect(pool.every((c) => c.ctime.getTime() === blockTime.getTime() && c.height === height)).toBe(true);
  });

  it("pays a transfer's fee the smaller chain does not hold with two: the smaller's whole value, the rest from the next, each spent from its own local state, two spends in one set of Dust actions that the ledger takes", async () => {
    const world = LedgerWorld.withDust([60_000n, NIGHT]);
    const chains = world.feeChains();
    const [small, big] = chains.toSorted((a, b) => (a.value < b.value ? -1 : 1));
    // The chains whose local state the draft asked for.
    const asked: number[] = [];
    const localFor = (from: { readonly chain: DustChain }) => (asked.push(from.chain.index), world.dust);
    // The transfer's own part: a deploy at segment 1, its fee's intent at segment 2.
    const paid = payFeeWithDust(L, world.keys, { network: NETWORK, base: world.deploy().tx, chains, localFor, ttl: world.ttl(), parameters: world.parameters, segment: 2 });
    expect(small!.value).toBeLessThan(paid.fee);
    expect({ order: paid.order, chains: paid.shares.map((s) => s.coin.chain.index) }).toEqual({ order: "smallest-first", chains: [small!.chain.index, big!.chain.index] });
    expect(asked).toEqual([small!.chain.index, big!.chain.index]);
    expect(paid.shares[0]!.pays).toBe(small!.value);
    expect(paid.shares[0]!.pays + paid.shares[1]!.pays).toBe(paid.fee);
    const actions = paid.transaction.intents!.get(2)!.dustActions!;
    expect(actions.spends.map((s) => s.vFee)).toEqual(paid.shares.map((s) => s.pays));
    expect(actions.ctime.getTime()).toBe(world.time.getTime());
    // Proved and bound, the two spends together cover the finished transaction's fee, and the ledger applies it with
    // balancing and fees enforced.
    const finished = (await prove(paid.transaction)).bind();
    expect(paid.fee).toBeGreaterThanOrEqual(finished.fees(world.parameters));
    expect(world.apply(finished).type).toBe("success");
  });
});
