import * as L from "@midnightntwrk/ledger-v9";
import { describe, expect, it } from "vitest";

import { fromHex, toHex } from "../src/lib/bytes.js";
import { ModuleClient } from "../src/net/http.js";
import { Meter } from "../src/net/meter.js";
import {
  BalanceRefusal,
  Balances,
  type BalanceSource,
  carriedDust,
  checkHandBack,
  draftBalance,
  type DraftInput,
  dustText,
  earliestTtl,
  registeredNight,
  sealBalance,
} from "../src/send/balance.js";
import { dustFeeIntent, FEE_BLOCKS_MARGIN } from "../src/send/dust.js";
import { Holds } from "../src/send/holds.js";
import { blankStateHolding, ledgerSeconds } from "../src/send/ledger-state.js";
import { checkWellFormed } from "../src/send/prove.js";
import type { ShieldedCoin } from "../src/sync/shielded.js";
import type { UnshieldedOutput } from "../src/sync/unshielded.js";
import { vectorJson } from "./helpers.js";
import { LedgerWorld, mockProver, NETWORK, noEffects, prove } from "./ledger-world.js";

const NIGHT = 5_000_000_000n;
const HALF_HOUR = 30 * 60 * 1000;
const abs = (v: bigint): bigint => (v < 0n ? -v : v);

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
  outputs: [],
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
  outputs: [],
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
    // The fee covers the finished transaction's fee without margin, which the node checks, and is its fee with margin
    // as priced, within a byte's price either way (the final intent is not priced again, Decision 7).
    const finished = back.feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN);
    expect(draft.fee).toBeGreaterThanOrEqual(back.fees(world.parameters, true));
    expect(abs(draft.fee - finished)).toBeLessThan(finished / 1000n);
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
    const provedFee = await draft.balancing!.prove(mockProver, L.CostModel.initialCostModel());
    const merged = dapp.merge(provedFee);
    // Each binding draws its own randomness: the finished size varies by a byte, and the fee with it.
    const finished = Array.from({ length: 40 }, () => merged.bind().feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN));
    const most = finished.reduce((a, b) => (a > b ? a : b));
    expect(draft.fee).toBeGreaterThanOrEqual(most);
    expect(draft.fee - most).toBeLessThan(most / 1000n);
    const erased = dapp.eraseProofs().merge(draft.balancing!.eraseProofs()).feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN);
    const unbound = merged.feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN);
    for (const fee of [erased, unbound]) expect(fee).toBeLessThan(finished.reduce((a, b) => (a < b ? a : b)));
    // Twenty balances in a row, each sealed, its fee covering the finished transaction's fee without margin.
    for (let i = 0; i < 20; i++) {
      const next = draftBalance(L, world.keys, input(world, (await prove(world.deploy().tx)).serialize()));
      const sealed = await sealBalance(L, next, mockProver);
      expect(next.fee).toBeGreaterThanOrEqual(sealed.fees(world.parameters, true));
    }
  });

  it("seals a draft whose fee is a byte's price short of the finished transaction's fee with margin, and above its fee without margin, which the node checks; the ledger takes it (Decision 9)", async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const dapp = await prove(world.deploy().tx);
    const draft = draftBalance(L, world.keys, input(world, dapp.serialize()));
    // The finished transaction's fee with margin over 400 bindings: a binding is a byte or two shorter now and then.
    const merged = dapp.merge(await draft.balancing!.prove(mockProver, L.CostModel.initialCostModel()));
    const margins = [...new Set(Array.from({ length: 400 }, () => merged.bind().feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN)))].sort((a, b) => (a < b ? -1 : 1));
    const byte = margins[1]! - margins[0]!;
    // A fee intent built as the draft builds it, paying a byte's price less than the shortest binding's fee with margin;
    // its share and the whole value encode at the draft's lengths, so the finished sizes are the draft's.
    const fee = margins[0]! - byte;
    const paid = dustFeeIntent(L, world.keys, { network: NETWORK, chains: world.feeChains(), localFor: () => world.dust, ttl: world.ttl(), segment: draft.segment!, price: () => fee });
    const seal = () => sealBalance(L, { ...draft, fee: paid.fee, shares: paid.shares, balancing: paid.balancing, passes: paid.passes }, mockProver);
    // What the seal checked before refuses every sampled binding: the fee is a byte's price below the shortest one's fee
    // with margin, and more below the longer ones'. A sealed binding shorter than every sampled one (rare) could meet
    // that check: it is drawn again then.
    let sealed = await seal();
    for (let again = 0; again < 3 && sealed.feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN) <= fee; again++) sealed = await seal();

    expect(sealed.intents!.get(2)!.dustActions!.spends.map((s) => s.vFee)).toEqual([fee]);
    // The old check refuses the sealed binding; the node's (the fee without margin, with balancing) takes it, and so does
    // the ledger.
    expect(margins.every((m) => m - fee >= byte)).toBe(true);
    expect(sealed.feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN)).toBeGreaterThan(fee);
    expect(sealed.fees(world.parameters, true)).toBeLessThanOrEqual(fee);
    expect(world.apply(asMidnightJsReads(toHex(sealed.serialize()))).type).toBe("success");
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
    expect(draft.fee).toBeGreaterThanOrEqual(back.fees(world.parameters, true));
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
    expect(poor.message).toMatch(/^the Dust coins of this wallet do not hold the fee: the fee, \d+ specks, is more than the Dust coins that can pay now hold at the declared time \(1000 in 1 Dust coin\)$/);
  });

  it("pays a fee the smaller Dust chain does not hold with two, its whole value first, each spent from its own local state: two spends whose fees together cover the finished transaction's, held until the chain walks past them", async () => {
    const world = LedgerWorld.withDust([60_000n, NIGHT]);
    const [small, big] = world.feeChains().toSorted((a, b) => (a.value < b.value ? -1 : 1));
    const holds = new Holds();
    const balances = new Balances(holds);
    // The chains whose local state the draft asked for.
    const asked: number[] = [];
    const review = balances.draft({ ...source(world), localFor: (from) => (asked.push(from.chain.index), world.dust) }, (await prove(world.deploy().tx)).serialize(), world.time);
    expect(small!.value).toBeLessThan(BigInt(review.fee));
    expect(asked).toEqual([small!.chain.index, big!.chain.index]);
    expect([...holds.chains()]).toEqual([small!.chain.index, big!.chain.index]);

    const back = asMidnightJsReads(toHex((await balances.finish(L, review.id, mockProver)).serialize()));
    const spends = back.intents!.get(2)!.dustActions!.spends;
    expect(spends.map((s) => s.vFee)).toEqual([small!.value, BigInt(review.fee) - small!.value]);
    expect(spends[0]!.vFee + spends[1]!.vFee).toBeGreaterThanOrEqual(back.fees(world.parameters, true));
    expect(world.apply(back).type).toBe("success");
    // Seen on chain: the sync walks both chains past the coins the fee spent.
    expect(holds.settle([], world.chains(), world.time.getTime())).toEqual([review.id]);
  });

  it("the use case: the chain whose Night was spent three days ago pays while it is the smaller, and the ledger takes its spend", async () => {
    const STAR = 1_000_000n;
    const world = LedgerWorld.withDust([5_001n * STAR, 4_999n * STAR]);
    // The chain of the higher generation index has its Night moved: the pool's first chain is the other one.
    const [kept, moved] = world.feeChains();
    world.spendNight(world.nightOf(moved!.chain));
    world.step(3 * 86_400);
    const now = world.feeChains();
    const value = (chain: typeof kept) => now.find((c) => c.chain.index === chain!.chain.index)!.value;
    // Three days of decay: about 3,571 DUST a day for 5,000 Night.
    expect(value(moved)).toBeLessThan(15_000n * 10n ** 15n);
    expect(value(kept)).toBeGreaterThan(24_000n * 10n ** 15n);

    const draft = draftBalance(L, world.keys, input(world, (await prove(world.deploy().tx)).serialize()));
    const last = () => new Map(world.chains().map((c) => [c.index, c.last.nonce]));
    const before = last();
    expect(world.apply(await sealBalance(L, draft, mockProver)).type).toBe("success");
    // On chain, the moved chain walked past the coin its fee spent; the kept one did not move.
    const after = last();
    expect([moved!.chain.index, kept!.chain.index].map((index) => after.get(index) !== before.get(index))).toEqual([true, false]);
    expect(draft.shares.map((s) => [s.coin.chain.index, s.pays])).toEqual([[moved!.chain.index, draft.fee]]);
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

describe("Dust the dApp's transaction carries, netted against the fee on every pass as midnight-wallet nets it", () => {
  const DUST = 10n ** 15n;

  it("the use case: the Dust a deploy carries pays part of its fee and the chains the rest, their shares adding up to the fee less what it carries; the ledger takes it with balancing and fees enforced", async () => {
    // This wallet: chains of 0.3 DUST and 25,000 DUST. Another wallet's Dust, which the dApp's deploy spends 0.2 DUST of.
    const world = LedgerWorld.withDust([60_000n, NIGHT], [NIGHT]);
    const [small, big] = world.feeChains().toSorted((a, b) => (a.value < b.value ? -1 : 1));
    const carries = DUST / 5n;
    const holds = new Holds();
    const balances = new Balances(holds);
    const review = balances.draft(source(world), (await prove(world.deploy(carries).tx)).serialize(), world.time);
    const fee = BigInt(review.fee);
    expect(review.carried).toBe(carries.toString());
    expect([...holds.chains()]).toEqual([small!.chain.index, big!.chain.index]);

    const back = asMidnightJsReads(toHex((await balances.finish(L, review.id, mockProver)).serialize()));
    const spends = (segment: number) => back.intents!.get(segment)!.dustActions!.spends.map((s) => s.vFee);
    // The deploy's own spend at segment 1; this wallet's at segment 2, the smaller chain's whole value and the rest of
    // the fee less the carried Dust.
    expect({ dapp: spends(1), wallet: spends(2) }).toEqual({ dapp: [carries], wallet: [small!.value, fee - carries - small!.value] });
    expect(fee).toBeGreaterThanOrEqual(back.fees(world.parameters, true));
    expect(world.apply(back).type).toBe("success");
    // On chain: both chains walked past the coins the fee spent.
    expect(holds.settle([], world.chains(), world.time.getTime())).toEqual([review.id]);
  });

  it("a deploy that carries this wallet's own Dust: the chain whose coin it spends is not taken again, the other pays the rest, and the ledger takes it (Decision 6)", async () => {
    // This wallet: chains of 0.3 DUST and 25,000 DUST; the dApp's deploy spends 0.2 DUST of the smaller chain's coin.
    const world = LedgerWorld.withDust([60_000n, NIGHT]);
    const [small, big] = world.feeChains().toSorted((a, b) => (a.value < b.value ? -1 : 1));
    const carries = DUST / 5n;
    const coin = world.dust.utxos.find((c) => c.nonce === small!.chain.last.nonce)!;
    const holds = new Holds();
    const balances = new Balances(holds);
    const review = balances.draft(source(world), (await prove(world.deploy(carries, coin).tx)).serialize(), world.time);
    const fee = BigInt(review.fee);
    expect(review.carried).toBe(carries.toString());
    // Smallest first would take the smaller chain, whose coin the deploy spends: it is left out, the larger pays.
    expect([...holds.chains()]).toEqual([big!.chain.index]);

    const back = asMidnightJsReads(toHex((await balances.finish(L, review.id, mockProver)).serialize()));
    const spends = (segment: number) => back.intents!.get(segment)!.dustActions!.spends.map((s) => s.vFee);
    expect({ dapp: spends(1), wallet: spends(2) }).toEqual({ dapp: [carries], wallet: [fee - carries] });
    expect(world.apply(back).type).toBe("success");
  });

  it("the Dust a deploy carries covers its whole fee: no chain is taken or held, with no chain free no refusal, and the deploy is bound alone, under the same fee check, and taken by the ledger", async () => {
    const world = LedgerWorld.withDust([NIGHT], [NIGHT]);
    const carries = 3n * DUST;
    const dapp = await prove(world.deploy(carries).tx);
    // With a chain free: none is asked for, none held.
    const asked: number[] = [];
    const holds = new Holds();
    const balances = new Balances(holds);
    const review = balances.draft({ ...source(world), localFor: (from) => (asked.push(from.chain.index), world.dust) }, dapp.serialize(), world.time);
    expect({ asked, held: holds.size, carried: review.carried, segment: review.segment }).toEqual({ asked: [], held: 0, carried: review.fee, segment: undefined });
    expect(BigInt(review.fee)).toBeLessThan(carries);

    // With no chain free: no refusal.
    const draft = draftBalance(L, world.keys, input(world, dapp.serialize(), { chains: [] }));
    expect({ shares: draft.shares, passes: draft.passes, balancing: draft.balancing, carried: draft.carried, goodUntil: draft.goodUntil }).toEqual({
      shares: [],
      passes: 0,
      balancing: undefined,
      carried: draft.fee,
      goodUntil: undefined,
    });
    // The seal checks what the node checks, as it does with an intent of the wallet's: a deploy whose own Dust does not
    // pay its fee without margin is refused.
    const poor = await prove(world.deploy(1n).tx);
    await expect(sealBalance(L, { ...draft, dapp: poor }, mockProver)).rejects.toMatchObject({
      code: "InternalError",
      message: expect.stringMatching(/^the Dust the finished transaction pays, 1 specks, is below its fee without margin, \d+$/),
    });

    // Bound as it is: its one intent and its own spend, its identifiers kept.
    const back = asMidnightJsReads(toHex((await sealBalance(L, draft, mockProver)).serialize()));
    expect([...back.intents!.keys()]).toEqual([1]);
    expect(back.intents!.get(1)!.dustActions!.spends.map((s) => s.vFee)).toEqual([carries]);
    expect(back.identifiers()).toEqual(dapp.identifiers());
    expect(draft.fee).toBeGreaterThanOrEqual(back.fees(world.parameters, true));
    // Finished through the drafts, it holds nothing either.
    await balances.finish(L, review.id, mockProver);
    expect(holds.size).toBe(0);
    expect(world.apply(back).type).toBe("success");
  });

  it("reads the Dust a transaction carries as midnight-wallet does: its Dust spends and its registrations' allowances, whatever the fee", async () => {
    const world = LedgerWorld.withDust([NIGHT], [NIGHT]);
    const spends = await prove(world.deploy(5n).tx);
    const intent = world.deploy().tx.intents!.get(1)!;
    intent.dustActions = new L.DustActions("signature", "pre-proof", world.time, [], [new L.DustRegistration("signature", L.signatureVerifyingKey(L.sampleSigningKey()), world.dappDustKey.publicKey, 7n)]);
    const registers = await prove(L.Transaction.fromParts(NETWORK, undefined, undefined, intent));
    const none = await prove(world.deploy().tx);
    for (const fee of [1_000n, DUST]) expect([spends, registers, none].map((tx) => carriedDust(tx, fee))).toEqual([5n, 7n, 0n]);
  });
});

describe("a Dust registration of NIGHT with a fee allowance, checked with the NIGHT's creation times (Decision 10)", () => {
  /**
   * The use case of Decision 6 with this wallet's NIGHT: a world whose wallet pays fees from its Dust chains and whose Night
   * key (`own`, its key in this test, not registered) received NIGHT in a block 0.7 s past a whole second, the row its
   * sync keeps of it; 10 s on, a dApp's deploy moves that NIGHT back to the key and registers the key for the wallet's
   * Dust with an allowance of all the Dust that NIGHT would have generated by then (whole seconds, rounded down).
   */
  const registering = async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const own = L.sampleSigningKey();
    const verifying = L.signatureVerifyingKey(own);
    world.time = new Date(world.time.getTime() + 700);
    const received = world.receiveNight(verifying, NIGHT);
    expect(received.row.blockTime).toMatch(/:\d\d\.700Z$/);
    const allowance = world.generated([{ value: NIGHT, ctime: new Date(received.row.blockTime!) }], world.time);
    const dapp = await prove(world.registeringDeploy(own, [received.spend], allowance).tx);
    const keys = { ...world.keys, unshieldedVerifyingKey: verifying.value };
    /** The ledger's refusal of the allowance when it counts `available` specks of Dust for it. */
    const refused = (available: bigint) => `insufficient dust to cover registration fee allowance: ${available} available, ${allowance} requested`;
    return { world, own, verifying, received, allowance, dapp, keys, refused };
  };

  it("the use case: the allowance pays part of the fee and the chains the rest; checked with the NIGHT's creation time from the wallet's rows, the transaction goes back, where a blank state refuses it, and the ledger takes it", async () => {
    const { world, received, allowance, dapp, keys, refused } = await registering();
    const draft = draftBalance(L, keys, input(world, dapp.serialize(), { outputs: [received.row] }));
    expect(allowance).toBeGreaterThan(0n);
    expect(allowance).toBeLessThan(draft.fee);
    expect(draft.carried).toBe(allowance);
    expect(draft.shares.reduce((sum, s) => sum + s.pays, 0n)).toBe(draft.fee - allowance);
    const sealed = await sealBalance(L, draft, mockProver);

    // The check a blank state gives counts no Dust for the NIGHT and refuses the allowance (the ledger's
    // `InsufficientDustForRegistrationFee`).
    expect(() => checkWellFormed(L, sealed, NETWORK, world.parameters, world.time, { contractProofs: false })).toThrow(refused(0n));
    // Given the NIGHT at its creation time from the row, it counts what the node counts, and the transaction goes back.
    const check = { network: NETWORK, parameters: world.parameters, now: world.time, nightKey: keys.unshieldedVerifyingKey, outputs: [received.row] };
    await expect(checkHandBack(L, sealed, check)).resolves.toBeUndefined();
    expect(registeredNight(L, sealed, keys.unshieldedVerifyingKey, [received.row]).map((o) => [o.utxo.intentHash, o.utxo.outputNo, o.ctime.toISOString()])).toEqual([
      [received.spend.intentHash, received.spend.outputNo, received.row.blockTime],
    ]);
    // The allowance is all the NIGHT generated with its time rounded down, as the ledger keeps it: rounded to the
    // nearest second (.7 s up) the check would count a second's Dust less and refuse it.
    const rounded = new Date(Math.round(Date.parse(received.row.blockTime!) / 1000) * 1000);
    const utxo = registeredNight(L, sealed, keys.unshieldedVerifyingKey, [received.row])[0]!.utxo;
    const roundedState = await blankStateHolding(L, NETWORK, world.parameters, [{ utxo, ctime: rounded }]);
    const second = world.generated([{ value: NIGHT, ctime: rounded }], world.time);
    expect(allowance - second).toBe(world.generated([{ value: NIGHT, ctime: new Date(0) }], new Date(1000)));
    expect(() => checkWellFormed(L, sealed, NETWORK, world.parameters, world.time, { contractProofs: false, state: roundedState })).toThrow(refused(second));
    // Rows that do not hold the NIGHT unspent give it no time: spent, or not this wallet's key.
    await expect(checkHandBack(L, sealed, { ...check, outputs: [{ ...received.row, spentHeight: 2, spentTxIndex: 0 }] })).rejects.toThrow(refused(0n));
    await expect(checkHandBack(L, sealed, { ...check, nightKey: L.signatureVerifyingKey(L.sampleSigningKey()).value })).rejects.toThrow(refused(0n));

    expect(world.apply(asMidnightJsReads(toHex(sealed.serialize()))).type).toBe("success");
  });

  it("refuses at the draft, InvalidRequest, a registration with a fee allowance of NIGHT another key owns, before anything is held or proved; with no allowance the transaction is balanced", async () => {
    const { world, own, received, allowance, dapp } = await registering();
    // The NIGHT and the registration are of `own`; this wallet's Night key is another.
    const keys = { ...world.keys, unshieldedVerifyingKey: L.signatureVerifyingKey(world.nightKey).value };
    expect(refusal(() => draftBalance(L, keys, input(world, dapp.serialize())))).toEqual({
      code: "InvalidRequest",
      message: `this transaction registers NIGHT this wallet does not hold for a fee allowance: its Dust registration in segment 1 lets ${allowance} specks of the fee be paid from the NIGHT of the key ${L.signatureVerifyingKey(own).value}, which is not this wallet's`,
    });
    // A wallet with no Night key holds no NIGHT either.
    expect(refusal(() => draftBalance(L, world.keys, input(world, dapp.serialize()))).code).toBe("InvalidRequest");
    // Refused before a chain is held: the balance refuses it and holds nothing.
    const holds = new Holds();
    const asked: number[] = [];
    expect(refusal(() => new Balances(holds).draft({ ...source(world), keys, localFor: (from) => (asked.push(from.chain.index), world.dust) }, dapp.serialize(), world.time)).code).toBe("InvalidRequest");
    expect({ asked, held: holds.size }).toEqual({ asked: [], held: 0 });

    const unallowed = await prove(world.registeringDeploy(own, [received.spend], 0n).tx);
    const sealed = await sealBalance(L, draftBalance(L, keys, input(world, unallowed.serialize())), mockProver);
    expect(world.apply(asMidnightJsReads(toHex(sealed.serialize()))).type).toBe("success");
  });

  it("refuses at the draft, InvalidRequest, a registration with a fee allowance that names another key and has no NIGHT input of it: the ledger counts 0 Dust for it", async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const other = L.sampleSigningKey();
    const allowance = 1_000n;
    const dapp = await prove(world.registeringDeploy(other, [], allowance).tx);
    const keys = { ...world.keys, unshieldedVerifyingKey: L.signatureVerifyingKey(world.nightKey).value };
    const holds = new Holds();
    expect(refusal(() => new Balances(holds).draft({ ...source(world), keys }, dapp.serialize(), world.time))).toEqual({
      code: "InvalidRequest",
      message: `this transaction registers NIGHT this wallet does not hold for a fee allowance: its Dust registration in segment 1 lets ${allowance} specks of the fee be paid from the NIGHT of the key ${L.signatureVerifyingKey(other).value}, which is not this wallet's`,
    });
    expect(holds.size).toBe(0);
  });

  it("counts 0 for NIGHT that already generates Dust, as the ledger does: such NIGHT the server marks registered is not given its time, and the check refuses what the node refuses", async () => {
    // The wallet's Night key is registered, so the NIGHT it receives generates Dust from the start.
    const world = LedgerWorld.withDust([NIGHT]);
    const verifying = L.signatureVerifyingKey(world.nightKey);
    const received = world.receiveNight(verifying, NIGHT);
    world.step(3600);
    // What it would count if it did not generate: more than the fee, so the deploy is bound alone.
    const allowance = world.generated([{ value: NIGHT, ctime: new Date(received.row.blockTime!) }], world.time);
    const keys = { ...world.keys, unshieldedVerifyingKey: verifying.value };
    const bytes = (await prove(world.registeringDeploy(world.nightKey, [received.spend], allowance).tx)).serialize();
    // The draft counts it 0 too: refused before anything is held.
    expect(refusal(() => draftBalance(L, keys, input(world, bytes, { outputs: [{ ...received.row, registeredForDustGeneration: true }] })))).toEqual({
      code: "InvalidRequest",
      message: `this transaction's fee allowance is more than its NIGHT has generated: its Dust registration in segment 1 lets ${allowance} specks of the fee be paid, and the NIGHT of this wallet it counts has generated 0`,
    });
    // Drafted from a row that does not say (the wallet refuses such a row before its draft, Decision 11), the check
    // given the flag refuses what the node refuses.
    const draft = draftBalance(L, keys, input(world, bytes, { outputs: [received.row] }));
    expect(draft.balancing).toBeUndefined();
    const sealed = await sealBalance(L, draft, mockProver);
    const refused = `insufficient dust to cover registration fee allowance: 0 available, ${allowance} requested`;

    const check = { network: NETWORK, parameters: world.parameters, now: world.time, nightKey: verifying.value };
    await expect(checkHandBack(L, sealed, { ...check, outputs: [{ ...received.row, registeredForDustGeneration: true }] })).rejects.toThrow(refused);
    expect(() => world.apply(sealed)).toThrow(refused);
    // A row that does not say (a server without `core-dust-generations`) is given its time: the check counts the Dust.
    await expect(checkHandBack(L, sealed, { ...check, outputs: [received.row] })).resolves.toBeUndefined();
  });

  it("refuses at the draft, InvalidRequest, an allowance above what this wallet's NIGHT generated, on every case where the check before the hand-back refuses it, and on no other", async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const own = L.sampleSigningKey();
    const verifying = L.signatureVerifyingKey(own);
    const keys = { ...world.keys, unshieldedVerifyingKey: verifying.value };
    const HOUR = 3_600_000;
    const capped = Number(world.parameters.dust.timeToCapSeconds) * 1000 + 24 * HOUR;
    // NIGHT of `own` whose block was `ago` ms before the registration's time (negative: after it), the world's time once
    // every case's NIGHT is received (each receipt moves it on); `generates` as the server's flag says.
    const night = (value: bigint, ago: number, generates = false) => {
      const received = world.receiveNight(verifying, value);
      return { spend: received.spend, get row() { return { ...received.row, blockTime: new Date(world.time.getTime() - ago).toISOString(), registeredForDustGeneration: generates }; } };
    };
    // The draft's and the check's parameters: the ledger's own, with its least time to dismiss (`min_time_to_dismiss`,
    // 15 ms) at 60 ms. Mock proofs make a transaction a fraction of a real one's size, and one with two NIGHT inputs and a
    // registration then takes longer to dismiss than its size allows: refused for that (at the draft too, Decision 13)
    // before its allowance is counted. Nothing else in the parameters differs.
    const relaxed = (() => {
      const hex = toHex(world.parameters.serialize());
      const at = hex.indexOf("00d6117e03");
      expect({ even: at % 2, once: hex.indexOf("00d6117e03", at + 1) }).toEqual({ even: 0, once: -1 });
      const changed = L.LedgerParameters.deserialize(fromHex(hex.slice(0, at) + "005847f80d" + hex.slice(at + 10)));
      const [was, now] = [world.parameters, changed].map((p) => p.toString().split("\n"));
      expect(was!.flatMap((line, i) => (line === now![i] ? [] : [line.trim(), now![i]!.trim()]))).toEqual(["min_time_to_dismiss: 15.000ms,", "min_time_to_dismiss: 60.000ms,"]);
      return changed;
    })();
    // One input: the allowance pays the whole fee, the transaction goes back bound alone. Two inputs: what they generated
    // is below the fee, and the chains pay the rest.
    const cases: [string, ReturnType<typeof night>[]][] = [
      ["one input, an hour", [night(NIGHT, HOUR)]],
      ["two inputs, one 0.7 s past a second", [night(NIGHT, 5_700), night(NIGHT / 5n, 8_000)]],
      ["an input made after the registration's time (dt 0) and one 5 s before", [night(NIGHT, -10 * 60_000), night(NIGHT, 5_000)]],
      ["only an input made after the registration's time", [night(NIGHT, -10 * 60_000)]],
      ["an input past its cap", [night(NIGHT, capped)]],
      ["an input past its cap and one 5 s before", [night(20_000n, capped), night(NIGHT, 5_000)]],
      ["no NIGHT input", []],
      ["an input that generates Dust already", [night(NIGHT, HOUR, true)]],
    ];
    const outcome = async (work: () => unknown) => {
      try {
        await work();
        return "passes";
      } catch (error) {
        const message = (error as Error).message;
        return /has generated (\d+)$/.exec(message)?.[1] ?? /^insufficient dust to cover registration fee allowance: (\d+) available/.exec(message)?.[1] ?? message;
      }
    };
    const found: string[] = [];
    const wanted: string[] = [];
    for (const [name, inputs] of cases) {
      // What the NIGHT generated, by the world's own count (the ledger's formula).
      const counted = inputs.filter((i) => !i.row.registeredForDustGeneration);
      const generated = world.generated(counted.map((i) => ({ value: i.spend.value, ctime: new Date(i.row.blockTime) })), world.time);
      if (name.includes("cap")) expect(generated).toBeGreaterThanOrEqual(world.parameters.dust.nightDustRatio * 20_000n);
      // Just under, equal to and just over it; 10 DUST (over the deploy's fee) where it is 0.
      const allowances = generated === 0n ? [10n ** 16n] : [generated - 1n, generated, generated + 1n];
      const rows = inputs.map((i) => i.row);
      // Rows that make every input full, so a draft passes the rule and gives the transaction as it would go back.
      const full = rows.map((r) => ({ ...r, blockTime: new Date(world.time.getTime() - capped).toISOString(), registeredForDustGeneration: false }));
      for (const allowance of allowances) {
        const proven = await prove(world.registeringDeploy(own, inputs.map((i) => i.spend), allowance).tx);
        const bytes = proven.serialize();
        const atDraft = await outcome(() => draftBalance(L, keys, input(world, bytes, { outputs: rows, parameters: relaxed })));
        // The transaction as it would go back: drafted from rows that make every input full, which passes the rule unless
        // the allowance is above even that (then, as with no input, the dApp's transaction bound alone pays its fee).
        let back: L.FinalizedTransaction = proven.bind();
        if (allowance <= world.generated(counted.map((i) => ({ value: i.spend.value, ctime: new Date(0) })), world.time)) {
          back = await sealBalance(L, draftBalance(L, keys, input(world, bytes, { outputs: full, parameters: relaxed })), mockProver);
        }
        const atCheck = await outcome(() => checkHandBack(L, back, { network: NETWORK, parameters: relaxed, now: world.time, nightKey: verifying.value, outputs: rows }));
        found.push(`${name}, allowance ${allowance}: draft ${atDraft}, check ${atCheck}`);
        const expected = allowance <= generated ? "passes" : String(generated);
        wanted.push(`${name}, allowance ${allowance}: draft ${expected}, check ${expected}`);
      }
    }
    expect(found).toEqual(wanted);
  });

  it("refuses at the draft, InvalidRequest, an allowance whose Dust actions give a time after what a Date holds: after every block, refused by the chain", async () => {
    const world = LedgerWorld.withDust([NIGHT]);
    const own = L.sampleSigningKey();
    const keys = { ...world.keys, unshieldedVerifyingKey: L.signatureVerifyingKey(own).value };
    const hex = toHex((await prove(world.registeringDeploy(own, [], 1_000n).tx)).serialize());
    // The Dust actions' time, whole seconds as a length and a SCALE compact integer, set to 2^60 s.
    const le = (v: bigint, n: number) => Array.from({ length: n }, (_, i) => ((v >> BigInt(8 * i)) & 0xffn).toString(16).padStart(2, "0")).join("");
    const time = `1403${le(BigInt(Math.floor(world.time.getTime() / 1000)), 4)}`;
    const at = hex.indexOf(time);
    expect({ even: at % 2, once: hex.indexOf(time, at + 1) }).toEqual({ even: 0, once: -1 });
    const late = fromHex(hex.slice(0, at) + `2413${le(1n << 60n, 8)}` + hex.slice(at + time.length));
    expect(L.Transaction.deserialize("signature", "proof", "pre-binding", late).intents!.get(1)!.dustActions!.ctime.getTime()).toBeNaN();
    expect(refusal(() => draftBalance(L, keys, input(world, late)))).toEqual({
      code: "InvalidRequest",
      message: "this transaction's Dust actions in segment 1 give a time after every block: the chain refuses them",
    });
  });

  it("writes outputs into a blank state as the ledger holds them: the same outputs at the same times, whole seconds rounded down from a block time of .5 s and more", async () => {
    const world = new LedgerWorld();
    const rows: UnshieldedOutput[] = [];
    // Values of each length a compact integer takes (from the reward's least, 14,077 STARs), at times of each kind.
    for (const [ms, amount] of [
      [0, NIGHT],
      [500, 14_077n],
      [999, 1n << 40n],
      [700, 20_000_000n],
      [1, 3n * NIGHT],
    ] as const) {
      world.time = new Date(Math.floor(world.time.getTime() / 1000) * 1000 + ms);
      rows.push(world.receiveNight(L.signatureVerifyingKey(L.sampleSigningKey()), amount).row);
    }
    // A blank state's own bytes when it holds nothing.
    const blank = L.LedgerState.blank(NETWORK);
    blank.parameters = world.parameters;
    expect(toHex((await blankStateHolding(L, NETWORK, world.parameters, [])).serialize())).toBe(toHex(blank.serialize()));

    const held = [...world.state.utxo.utxos];
    expect(held.length).toBe(rows.length);
    const ctimeOf = (u: L.Utxo) => new Date(Date.parse(rows.find((r) => r.intentHash === u.intentHash && r.outputNo === u.outputNo)!.blockTime!));
    const written = await blankStateHolding(L, NETWORK, world.parameters, [...held, held[0]!].map((utxo) => ({ utxo, ctime: ctimeOf(utxo) })));
    expect(written.utxo.utxos.size).toBe(held.length);
    for (const utxo of held) {
      const ms = ctimeOf(utxo).getTime();
      expect(written.utxo.lookupMeta(utxo)!.ctime.getTime()).toBe(Math.floor(ms / 1000) * 1000);
      expect(written.utxo.lookupMeta(utxo)!.ctime.getTime()).toBe(world.state.utxo.lookupMeta(utxo)!.ctime.getTime());
    }
    expect(rows.map((r) => r.blockTime!.slice(-5))).toEqual([".000Z", ".500Z", ".999Z", ".700Z", ".001Z"]);
    expect(ledgerSeconds(new Date("2026-12-15T00:00:00.999Z"))).toBe(BigInt(Date.parse("2026-12-15T00:00:00Z") / 1000));
  });
});

describe("two balances at once, and what a returned transaction holds", () => {
  it("pays a second balance with another Dust chain while the first holds its own, and fails a third InsufficientFunds", async () => {
    const world = LedgerWorld.withDust([NIGHT, 3_000_000_000n]);
    // The smaller pays first.
    const [poor, rich] = world.feeChains().toSorted((a, b) => (a.value < b.value ? -1 : 1));
    const balances = new Balances(new Holds());
    const bytes = async () => (await prove(world.deploy().tx)).serialize();

    const first = balances.draft(source(world), await bytes(), world.time);
    const second = balances.draft(source(world), await bytes(), world.time);
    expect([...balances.holds.chains()]).toEqual([poor!.chain.index, rich!.chain.index]);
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
    // The fee is the finished transaction's under the answer's prices, with margin, within a byte's price, and covers its
    // fee without margin; the world's own prices give another.
    const priced = back.feesWithMargin(parameters, FEE_BLOCKS_MARGIN);
    expect(draft.fee).toBeGreaterThanOrEqual(back.fees(parameters, true));
    expect(abs(draft.fee - priced)).toBeLessThan(priced / 1000n);
    expect(back.feesWithMargin(world.parameters, FEE_BLOCKS_MARGIN)).not.toBe(priced);
  });
});

describe("the time to dismiss, checked at the draft (Decision 13)", () => {
  const DAY = 86_400_000;
  /** The ledger's words for a whole the node refuses for its time to dismiss, and the draft's. */
  const LEDGER = /would take (\d+\.\d{3}ms) to dismiss, but given its size of \d+ bytes, it may take at most (\d+\.\d{3}ms)$/;
  const DRAFT = /^this transaction would take (\d+\.\d{3}ms) to dismiss, more than the (\d+\.\d{3}ms) the ledger allows for its size$/;

  /**
   * `parameters` with the least time to dismiss (`min_time_to_dismiss`, 15 ms: picoseconds, little-endian) at 60 ms,
   * which mock proofs' small transactions stay within; nothing else differs.
   */
  const relaxed = (parameters: L.LedgerParameters): L.LedgerParameters => {
    const hex = toHex(parameters.serialize());
    const at = hex.indexOf("00d6117e03");
    expect({ even: at % 2, once: hex.indexOf("00d6117e03", at + 1) }).toEqual({ even: 0, once: -1 });
    const changed = L.LedgerParameters.deserialize(fromHex(hex.slice(0, at) + "005847f80d" + hex.slice(at + 10)));
    const [was, now] = [parameters, changed].map((p) => p.toString().split("\n"));
    expect(was!.flatMap((line, i) => (line === now![i] ? [] : [line.trim(), now![i]!.trim()]))).toEqual(["min_time_to_dismiss: 15.000ms,", "min_time_to_dismiss: 60.000ms,"]);
    return changed;
  };

  /** A deploy registering `count` NIGHT inputs of this wallet's key with `allowance`, each made a day before. */
  const registering = async (count: number, allowance: bigint) => {
    const world = LedgerWorld.withDust([NIGHT]);
    const own = L.sampleSigningKey();
    const verifying = L.signatureVerifyingKey(own);
    const received = Array.from({ length: count }, () => world.receiveNight(verifying, NIGHT));
    const rows = received.map((r) => ({ ...r.row, blockTime: new Date(world.time.getTime() - DAY).toISOString(), registeredForDustGeneration: false }));
    const bytes = (await prove(world.registeringDeploy(own, received.map((r) => r.spend), allowance).tx)).serialize();
    return { world, keys: { ...world.keys, unshieldedVerifyingKey: verifying.value }, rows, bytes };
  };

  it("refuses at the draft, InvalidRequest, with both times, a dApp's fee whose whole takes longer to dismiss than its size allows, before a chain is held; with one NIGHT input fewer it is drafted", async () => {
    const { world, keys, rows, bytes } = await registering(2, 0n);
    const refused = refusal(() => draftBalance(L, keys, input(world, bytes, { outputs: rows })));
    expect({ code: refused.code, words: DRAFT.test(refused.message) }).toEqual({ code: "InvalidRequest", words: true });
    const [, took, allowed] = DRAFT.exec(refused.message)!;
    // The node's own check refuses the whole the seal makes of the same draft for the same times (drafted where the
    // limit lets it through, the same prices).
    const sealed = await sealBalance(L, draftBalance(L, keys, input(world, bytes, { outputs: rows, parameters: relaxed(world.parameters) })), mockProver);
    let words = "";
    try {
      sealed.fees(world.parameters, true);
    } catch (error) {
      words = (error as Error).message;
    }
    expect(LEDGER.exec(words)?.slice(1)).toEqual([took, allowed]);
    // Refused before a chain is held.
    const holds = new Holds();
    expect(refusal(() => new Balances(holds).draft({ ...source(world), keys, outputs: rows }, bytes, world.time)).code).toBe("InvalidRequest");
    expect(holds.size).toBe(0);

    const one = await registering(1, 0n);
    const draft = draftBalance(L, one.keys, input(one.world, one.bytes, { outputs: one.rows }));
    expect(draft.shares.length).toBeGreaterThan(0);
  });

  it("checks the dApp's part alone when the Dust it carries pays the whole fee: two NIGHT inputs whose allowance covers it are refused with both times; within the limit the draft takes no chain", async () => {
    const { world, keys, rows, bytes } = await registering(2, 10n ** 16n);
    const refused = refusal(() => draftBalance(L, keys, input(world, bytes, { outputs: rows })));
    expect({ code: refused.code, words: DRAFT.test(refused.message) }).toEqual({ code: "InvalidRequest", words: true });
    const draft = draftBalance(L, keys, input(world, bytes, { outputs: rows, parameters: relaxed(world.parameters) }));
    expect({ shares: draft.shares.length, balancing: draft.balancing, carried: draft.carried === draft.fee }).toEqual({ shares: 0, balancing: undefined, carried: true });
  });
});
