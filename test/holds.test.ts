import * as L from "@midnightntwrk/ledger-v9";
import { afterEach, describe, expect, it, vi } from "vitest";

import { addressesOf, keysFromSecret } from "../src/keys.js";
import { nodePlatform } from "../src/platform/node.js";
import type { PreparedTransfer, TransferReview } from "../src/send/transfer.js";
import type { DustChain } from "../src/sync/dust.js";
import type { ShieldedCoin } from "../src/sync/shielded.js";
import { Wallet } from "../src/wallet.js";
import { NETWORK } from "./ledger-world.js";

/** BIP-39's published test phrase: a wallet of no one. */
const TEST_PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const TOKEN = "a5c902be8fff1a0c3f10a926b24c3eaa8a93215535915b5af47d2c6a59febab5";
const NOW = Date.parse("2026-12-15T00:00:00Z");
const HEIGHT = 100;

const coin = (position: number, value: bigint): ShieldedCoin => ({ position, value, type: TOKEN, commitment: "", nonce: "", nullifier: "", foundAt: HEIGHT, spentEntries: [], pathHeight: HEIGHT });
const chain = (index: number, nonce: bigint): DustChain => {
  const last = { initialValue: 1n, nonce, seq: 0, ctime: NOW, backingNight: "00", mtIndex: index };
  return { index, record: new Uint8Array(64), first: last, last, steps: 0, status: "checked" };
};

/** A wallet whose last sync holds two coins of 10 and one Dust chain, its transfers answered by `prepared`. */
async function walletWithCoins(prepared: PreparedTransfer) {
  const platform = await nodePlatform();
  const keys = await keysFromSecret(platform.ledger, platform.kernel, TEST_PHRASE);
  const wallet = await Wallet.withKeys(platform, "http://127.0.0.1:1", keys, { network: NETWORK });
  wallet.shielded.state.manifest = { height: HEIGHT } as never;
  wallet.shielded.state.coins = [coin(1, 10n), coin(2, 10n)];
  wallet.dust!.state.chains = [chain(7, 70n)];
  // Building and proving a transfer is the send path's own; here it is handed this one.
  Object.assign(wallet, {
    prepareSend: async () => {
      wallet.prepared = prepared;
      return prepared.review;
    },
  });
  const to = addressesOf(keys, NETWORK).shielded;
  const plan = (amount: bigint) => wallet.planSend({ type: TOKEN, amount, to });
  /** The positions a transfer of `amount` would spend, ascending. */
  const spends = (amount: bigint) => plan(amount).inputs.map((i) => i.position).sort((a, b) => a - b);
  return { wallet, plan, spends };
}

/** A finished transaction whose one intent expires at `ttl`. */
const finished = (ttl: Date): Uint8Array =>
  L.Transaction.fromParts(NETWORK, undefined, undefined, L.Intent.new(ttl).addDeploy(new L.ContractDeploy(new L.ContractState()))).mockProve().serialize();

const goodUntil = new Date(NOW + 2 * 3_600_000);
const ttl = new Date(NOW + 30 * 60_000);
const transfer: PreparedTransfer = { review: { goodUntil: goodUntil.toISOString() } as TransferReview, hash: "ab", bytes: finished(ttl), positions: [1], outputs: [], chainIndex: 7 };

afterEach(() => {
  vi.useRealTimers();
});

describe("a transfer handed out unsubmitted", () => {
  it("holds its coins and its Dust chain out of later selections until a sync sees its Dust spent", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const { wallet, plan, spends } = await walletWithCoins(transfer);
    expect(spends(15n)).toEqual([1, 2]);

    await wallet.prepareTransaction({ type: TOKEN, amount: 5n, to: "" });
    expect(spends(10n)).toEqual([2]);
    expect(() => plan(15n)).toThrow("the coins that can be spent now hold 10, less than 15");
    expect([...wallet.holds.chains()]).toEqual([7]);

    // The sync walks the Dust chain past the coin the fee spent: the transaction is on chain.
    wallet.dust!.state.chains = [chain(7, 71n)];
    expect(spends(15n)).toEqual([1, 2]);
    expect(wallet.holds.size).toBe(0);
  });

  it("frees them once a sync sees a coin it spends spent, once its time to live passes, and when the holds are released", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const { wallet, plan, spends } = await walletWithCoins(transfer);

    await wallet.prepareTransaction({ type: TOKEN, amount: 5n, to: "" });
    wallet.shielded.state.coins[0]!.spentEntries = [4];
    expect(spends(10n)).toEqual([2]);
    expect(wallet.holds.size).toBe(0);

    wallet.shielded.state.coins[0]!.spentEntries = [];
    await wallet.prepareTransaction({ type: TOKEN, amount: 5n, to: "" });
    vi.setSystemTime(ttl.getTime());
    expect(() => plan(15n)).toThrow();
    vi.setSystemTime(ttl.getTime() + 1);
    expect(spends(15n)).toEqual([1, 2]);

    vi.setSystemTime(NOW);
    await wallet.prepareTransaction({ type: TOKEN, amount: 5n, to: "" });
    expect(() => plan(15n)).toThrow();
    wallet.releaseHolds();
    expect(spends(15n)).toEqual([1, 2]);
  });
});
