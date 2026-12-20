import * as L from "@midnightntwrk/ledger-v9";
import { describe, expect, it } from "vitest";

import { fromHex, toHex } from "../src/lib/bytes.js";
import { ModuleClient } from "../src/net/http.js";
import { Meter } from "../src/net/meter.js";
import { BalanceRefusal, Balances, type BalanceSource, draftBalance, type DraftInput, dustText, earliestTtl, sealBalance } from "../src/send/balance.js";
import { FEE_BLOCKS_MARGIN } from "../src/send/dust.js";
import { Holds } from "../src/send/holds.js";
import type { ShieldedCoin } from "../src/sync/shielded.js";
import { vectorJson } from "./helpers.js";
import { LedgerWorld, mockProver, NETWORK, noEffects, prove } from "./ledger-world.js";

const NIGHT = 5_000_000_000n;
const HALF_HOUR = 30 * 60 * 1000;

/** The draft's input as the wallet gives it, from the world's Dust as of now. */
const input = (world: LedgerWorld, bytes: Uint8Array, change: Partial<DraftInput> = {}): DraftInput => ({
  network: NETWORK,
  bytes,
  chains: world.feeChains(),
  localFor: () => world.dust,
  parameters: world.parameters,
  graceSeconds: world.parameters.dust.dustGracePeriodSeconds,
  ttl: new Date(world.time.getTime() + HALF_HOUR),
  now: world.time,
  ...change,
});

const source = (world: LedgerWorld): BalanceSource => ({
  ledger: L,
  keys: world.keys,
  network: NETWORK,
  chains: (held) => world.feeChains(held),
  localFor: () => world.dust,
  parameters: world.parameters,
  graceSeconds: world.parameters.dust.dustGracePeriodSeconds,
});

const refusal = (work: () => unknown): { code: string; message: string } => {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(BalanceRefusal);
    return { code: (error as BalanceRefusal).code, message: (error as Error).message };
  }
  throw new Error("nothing was refused");
};

/** What midnight-js reads back: even-length hex without `0x`, a finalized ledger 9 transaction. */
const asMidnightJsReads = (hex: string): L.FinalizedTransaction => {
  expect(hex).toMatch(/^([0-9a-f]{2})+$/);
  return L.Transaction.deserialize("signature", "proof", "binding", fromHex(hex));
};

describe("balancing a dApp's proven, unbound transaction", () => {
  it("pays a deploy's fee in an intent at segment 2, binds it, and the ledger applies it with balancing and fees enforced", async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const { tx, address } = world.deploy();
    const dapp = await prove(tx);
    expect([...dapp.intents!.keys()]).toEqual([1]);

    const draft = draftBalance(L, world.keys, input(world, dapp.serialize()));
    expect(draft.segment).toBe(2);
    expect(draft.contents).toEqual({ deploys: [{ address }], calls: [], maintenanceUpdates: 0 });
    const sealed = await sealBalance(L, draft, mockProver);
    const hex = toHex(sealed.serialize());
    const back = asMidnightJsReads(hex);

    expect([...back.intents!.keys()]).toEqual([1, 2]);
    const spends = back.intents!.get(2)!.dustActions!.spends;
    expect(spends.map((s) => s.vFee)).toEqual([draft.fee]);
    // The fee covers the finished transaction's fee with margin, as priced: no more than a round's rise above it.
    const finished = back.feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN);
    expect(draft.fee).toBeGreaterThanOrEqual(finished);
    expect(draft.fee - finished).toBeLessThan(finished / 1000n);
    // The dApp's identifiers are kept, and the first identifier is one of the transaction's own.
    const identifiers = back.identifiers();
    for (const id of dapp.identifiers()) expect(identifiers).toContain(id);
    expect(identifiers[0]).toMatch(/^[0-9a-f]+$/);

    const result = world.apply(back);
    expect(result.type).toBe("success");
    expect(world.state.index(address)).toBeDefined();
  });

  it("covers the finished transaction whatever its binding draws, where a proof-erased or an unbound merge prices it too low", async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const dapp = await prove(world.deploy().tx);
    const draft = draftBalance(L, world.keys, input(world, dapp.serialize()));
    const provedFee = await draft.balancing.prove(mockProver, L.CostModel.initialCostModel());
    const merged = dapp.merge(provedFee);
    // Each binding draws its own randomness: the finished size varies by a byte, and the fee with it.
    const finished = Array.from({ length: 40 }, () => merged.bind().feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN));
    const most = finished.reduce((a, b) => (a > b ? a : b));
    expect(draft.fee).toBeGreaterThanOrEqual(most);
    expect(draft.fee - most).toBeLessThan(most / 1000n);
    const erased = dapp.eraseProofs().merge(draft.balancing.eraseProofs()).feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN);
    const unbound = merged.feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN);
    for (const fee of [erased, unbound]) expect(fee).toBeLessThan(finished.reduce((a, b) => (a < b ? a : b)));
    // Twenty balances in a row, each sealed with a binding its fee covers.
    for (let i = 0; i < 20; i++) {
      const next = draftBalance(L, world.keys, input(world, (await prove(world.deploy().tx)).serialize()));
      const sealed = await sealBalance(L, next, mockProver);
      expect(next.fee).toBeGreaterThanOrEqual(sealed.feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN));
    }
  });

  it("pays a call's fee at segment 1, the call sitting at a segment from 2 up, and the ledger applies it after the deploy", async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const { tx, address } = world.deploy();
    const deployed = await sealBalance(L, draftBalance(L, world.keys, input(world, (await prove(tx)).serialize())), mockProver);
    world.apply(deployed);

    const call = await prove(world.call(address));
    const callSegment = [...call.intents!.keys()][0]!;
    expect(callSegment).toBeGreaterThanOrEqual(2);
    const draft = draftBalance(L, world.keys, input(world, call.serialize()));
    expect(draft.segment).toBe(1);
    expect(draft.contents.calls).toEqual([{ address, entryPoint: "increment" }]);
    const back = asMidnightJsReads(toHex((await sealBalance(L, draft, mockProver)).serialize()));
    expect([...back.intents!.keys()].sort((a, b) => a - b)).toEqual([1, callSegment]);
    expect(draft.fee).toBeGreaterThanOrEqual(back.feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN));
    expect(world.apply(back).type).toBe("success");
  });

  it("takes the lowest segment the transaction leaves free: 3 when 1 and 2 are taken", async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const first = world.deploy();
    const second = world.deploy();
    const two = first.tx.addIntent({ tag: "specific", value: 2 }, second.tx.intents!.get(1)!);
    const dapp = await prove(two);
    expect([...dapp.intents!.keys()]).toEqual([1, 2]);
    const draft = draftBalance(L, world.keys, input(world, dapp.serialize()));
    expect(draft.segment).toBe(3);
    expect(draft.contents.deploys.map((d) => d.address)).toEqual([first.address, second.address]);
    const back = asMidnightJsReads(toHex((await sealBalance(L, draft, mockProver)).serialize()));
    expect(world.apply(back).type).toBe("success");
  });

  it("refuses a maintenance update, a token owed or left over, another network and what is not a proven, unbound transaction InvalidRequest", async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const { tx, address } = world.deploy();
    world.apply(await sealBalance(L, draftBalance(L, world.keys, input(world, (await prove(tx)).serialize())), mockProver));

    const maintenance = await prove(L.Transaction.fromParts(NETWORK, undefined, undefined, L.Intent.new(world.ttl()).addMaintenanceUpdate(new L.MaintenanceUpdate(address, [], 0n))));
    expect(refusal(() => draftBalance(L, world.keys, input(world, maintenance.serialize())))).toEqual({
      code: "InvalidRequest",
      message: "maintenance updates are not implemented by the Umbra web client yet",
    });

    const token = "a5c902be8fff1a0c3f10a926b24c3eaa8a93215535915b5af47d2c6a59febab5";
    const owes = await prove(world.call(address, noEffects({ unshieldedInputs: new Map([[{ tag: "unshielded", raw: token }, 5n]]) })));
    const owed = refusal(() => draftBalance(L, world.keys, input(world, owes.serialize())));
    expect(owed.code).toBe("InvalidRequest");
    expect(owed.message).toBe(`balancing token inputs and outputs is not implemented by the Umbra web client yet: the transaction owes 5 of the unshielded token ${token} in segment 0`);

    const mints = await prove(world.call(address, noEffects({ shieldedMints: new Map([["22".repeat(32), 7n]]) })));
    const minted = refusal(() => draftBalance(L, world.keys, input(world, mints.serialize())));
    expect(minted.code).toBe("InvalidRequest");
    expect(minted.message).toMatch(/^balancing token inputs and outputs is not implemented by the Umbra web client yet: the transaction leaves over 7 of the shielded token [0-9a-f]{64} in segment 0$/);

    const preview = world.deploy().tx;
    const elsewhere = await prove(L.Transaction.fromParts("preview", undefined, undefined, preview.intents!.get(1)!));
    expect(refusal(() => draftBalance(L, world.keys, input(world, elsewhere.serialize())))).toEqual({
      code: "InvalidRequest",
      message: "the transaction is for the network preview, and the wallet is set to preprod",
    });

    for (const bytes of [Uint8Array.of(1, 2, 3), world.deploy().tx.serialize(), (await prove(world.deploy().tx)).bind().serialize()]) {
      const refused = refusal(() => draftBalance(L, world.keys, input(world, bytes)));
      expect(refused.code).toBe("InvalidRequest");
      expect(refused.message).toMatch(/^the transaction is not a proven, unbound ledger 9 transaction: /);
    }
  });

  it("fails InsufficientFunds with no Dust chain free, and with a coin that holds less than the fee", async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const bytes = (await prove(world.deploy().tx)).serialize();
    expect(refusal(() => draftBalance(L, world.keys, input(world, bytes, { chains: [] }))).code).toBe("InsufficientFunds");
    const [chain] = world.feeChains();
    const poor = refusal(() => draftBalance(L, world.keys, input(world, bytes, { chains: [{ ...chain!, value: 1_000n }] })));
    expect(poor.code).toBe("InsufficientFunds");
    expect(poor.message).toMatch(/^no Dust coin of this wallet holds the fee: the fee, \d+ specks, is more than the Dust coin holds at the declared time \(1000\)$/);
  });

  it("fails InternalError, saying to sync again, when the Dust paths are too old for the chain to take a spend dated then", async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const bytes = (await prove(world.deploy().tx)).serialize();
    const grace = Number(world.parameters.dust.dustGracePeriodSeconds) * 1000;
    const late = new Date(world.time.getTime() + grace - 30_000);
    const old = refusal(() => draftBalance(L, world.keys, input(world, bytes, { now: late })));
    expect(old.code).toBe("InternalError");
    expect(old.message).toBe(`the Dust paths are of ${world.time.toISOString()}, too old for the chain to take a spend dated then: sync again`);
    // A minute and more in hand passes.
    expect(draftBalance(L, world.keys, input(world, bytes, { now: new Date(late.getTime() - 31_000) })).segment).toBe(2);
  });

  it("writes a fee in DUST with every digit", () => {
    expect(dustText(606_991_240_276_776n)).toBe("0.606991240276776");
    expect(dustText(2n * 10n ** 15n)).toBe("2");
    expect(dustText(1n)).toBe("0.000000000000001");
  });
});

describe("two balances at once, and what a returned transaction holds", () => {
  it("pays a second balance with another Dust chain while the first holds its own, and fails a third InsufficientFunds", async () => {
    const world = LedgerWorld.withDust([NIGHT, 3_000_000_000n]);
    const [rich, poor] = world.feeChains();
    const balances = new Balances(new Holds());
    const bytes = async () => (await prove(world.deploy().tx)).serialize();

    const first = balances.draft(source(world), await bytes(), world.time);
    const second = balances.draft(source(world), await bytes(), world.time);
    expect([...balances.holds.chains()]).toEqual([rich!.chain.index, poor!.chain.index]);
    const third = await bytes();
    expect(refusal(() => balances.draft(source(world), third, world.time)).code).toBe("InsufficientFunds");

    // A refused approval frees its chain for the next balance.
    balances.drop(second.id);
    const again = balances.draft(source(world), third, world.time);
    expect(balances.holds.chains()).toEqual(new Set([rich!.chain.index, poor!.chain.index]));

    // Both returned transactions are taken by the chain, one after the other: no coin is spent twice.
    world.apply(asMidnightJsReads(toHex((await balances.finish(L, first.id, mockProver)).serialize())));
    world.apply(asMidnightJsReads(toHex((await balances.finish(L, again.id, mockProver)).serialize())));
  });

  it("holds the returned transaction's chain until it is seen on chain, until its time to live, or until the connection ends", async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const holds = new Holds();
    const balances = new Balances(holds);
    const coins: ShieldedCoin[] = [];
    const draftAndFinish = async () => {
      const review = balances.draft(source(world), (await prove(world.deploy().tx)).serialize(), world.time);
      return { review, sealed: await balances.finish(L, review.id, mockProver) };
    };

    // Seen on chain: the sync walks the chain past the coin the fee spent.
    const { review, sealed } = await draftAndFinish();
    expect(holds.has(review.id)).toBe(true);
    expect(holds.settle(coins, world.chains(), world.time.getTime())).toEqual([]);
    world.apply(sealed);
    expect(holds.settle(coins, world.chains(), world.time.getTime())).toEqual([review.id]);
    expect(holds.size).toBe(0);

    // Its time to live: the earliest of its intents' and its Dust spend's grace period.
    const later = await draftAndFinish();
    const until = Math.min(earliestTtl(later.sealed), later.sealed.intents!.get(2)!.dustActions!.ctime.getTime() + Number(world.parameters.dust.dustGracePeriodSeconds) * 1000);
    expect(holds.settle(coins, world.chains(), until)).toEqual([]);
    expect(holds.settle(coins, world.chains(), until + 1)).toEqual([later.review.id]);

    // The connection's end, and a finish after it.
    const ended = balances.draft(source(world), (await prove(world.deploy().tx)).serialize(), world.time);
    balances.releaseAll();
    expect(holds.size).toBe(0);
    await expect(balances.finish(L, ended.id, mockProver)).rejects.toMatchObject({ code: "InternalError" });
  });
});

describe("the fee priced with the answer of /chain/parameters", () => {
  it("reads the route's answer, and a balance drafted with it pays the fee its prices give; nothing is submitted", async () => {
    // Preprod's answer under ledger 9, as the server gives it, served at the route's path and nowhere else.
    const answer = (vectorJson("parameters/parameters.json") as { answers: { network: string; ledger: string; answer: Record<string, unknown> }[] }).answers.find((a) => a.network === "preprod" && a.ledger === "v9")!.answer;
    const asked: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      asked.push(path);
      return path === "/chain/parameters" ? new Response(JSON.stringify(answer), { status: 200 }) : new Response("{}", { status: 404 });
    }) as typeof fetch;
    const read = await new ModuleClient("http://stand-in", "mod-shielded", fetcher, new Meter()).parameters();
    expect(asked).toEqual(["/chain/parameters"]);
    expect(read).toEqual(answer);
    // As the wallet turns the answer into the draft's parameters (`Wallet.draftBalance`).
    const parameters = L.LedgerParameters.deserialize(fromHex((read.parameters as string).replace(/^0x/, "")));
    expect(parameters.feePrices).toEqual(answer.feePrices);

    const world = LedgerWorld.withDust([NIGHT]);
    const dapp = await prove(world.deploy().tx);
    const draft = draftBalance(L, world.keys, input(world, dapp.serialize(), { parameters, graceSeconds: parameters.dust.dustGracePeriodSeconds }));
    const back = asMidnightJsReads(toHex((await sealBalance(L, draft, mockProver)).serialize()));
    // The fee is the finished transaction's under the answer's prices, with margin; the world's own prices give another.
    const priced = back.feesWithMargin(parameters, FEE_BLOCKS_MARGIN);
    expect(draft.fee).toBeGreaterThanOrEqual(priced);
    expect(draft.fee - priced).toBeLessThan(priced / 1000n);
    expect(back.feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN)).not.toBe(priced);
  });
});
