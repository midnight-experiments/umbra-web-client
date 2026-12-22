import * as L from "@midnightntwrk/ledger-v9";
import { describe, expect, it } from "vitest";

import { keysFromSecret, type WalletKeys } from "../src/keys.js";
import { nodePlatform } from "../src/platform/node.js";
import { finishRegistration, generatedBy, idleNight, NIGHT, nightNonce, NightTooYoung, registration } from "../src/send/register.js";
import type { DustWallet } from "../src/sync/dust.js";
import type { UnshieldedOutput, UnshieldedWallet } from "../src/sync/unshielded.js";
import { LedgerWorld, NETWORK } from "./ledger-world.js";

/** BIP-39's own test phrase: public, and of no wallet with funds. */
const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const platformOf = (() => {
  let made: ReturnType<typeof nodePlatform> | undefined;
  return () => (made ??= nodePlatform());
})();

const keysOf = async (): Promise<WalletKeys> => {
  const { ledger, kernel } = await platformOf();
  return keysFromSecret(ledger, kernel, MNEMONIC);
};

/** Gives the wallet Night the ledger's test way, as an unspent output of its address made at the world's time. */
function giveNight(world: LedgerWorld, keys: WalletKeys, amount: bigint): UnshieldedOutput {
  const owner = { tag: "schnorr" as const, value: keys.unshieldedVerifyingKey! };
  const before = new Set([...world.state.utxo.filter(keys.unshieldedAddress!)].map((u) => `${u.intentHash}/${u.outputNo}`));
  const made = world.time;
  world.state = world.state.testingDistributeNight(keys.unshieldedAddress!, amount, world.time);
  world.apply(L.Transaction.fromRewards(new L.ClaimRewardsTransaction("signature-erased", NETWORK, amount, owner, L.sampleIntentHash(), new L.SignatureErased())), new L.WellFormedStrictness());
  const utxo = [...world.state.utxo.filter(keys.unshieldedAddress!)].find((u) => !before.has(`${u.intentHash}/${u.outputNo}`))!;
  return { intentHash: utxo.intentHash, outputNo: utxo.outputNo, tokenType: utxo.type, value: utxo.value, height: 1, txIndex: 0, blockTime: made.toISOString(), spentHeight: null, spentTxIndex: null };
}

/** The wallet's Dust coins the events of `result` hold, by the wallet's own Dust key. */
const dustOf = (world: LedgerWorld, keys: WalletKeys, result: L.TransactionResult) => new L.DustLocalState(world.parameters.dust).replayEvents(keys.dust!, result.events).utxos;

const NIGHT_1000 = 1_000n * 10n ** 6n;

describe("Night registered for Dust", () => {
  it("is taken by the ledger: the Night re-made in one output, the fee paid from what it would have generated, the rest in the new Dust coin", async () => {
    const { ledger } = await platformOf();
    const keys = await keysOf();
    const world = new LedgerWorld();
    const first = giveNight(world, keys, NIGHT_1000);
    const second = giveNight(world, keys, 3n * NIGHT_1000);
    world.step(3600);

    const made = registration(ledger, keys, { network: NETWORK, outputs: [second, first], ttl: world.ttl(), ctime: world.time, parameters: world.parameters });
    expect(made.total).toBe(4n * NIGHT_1000);
    expect(made.fee).toBeGreaterThan(0n);
    // The fee is taken from the Dust of the one guaranteed input: the output that generated the most.
    expect(made.generated).toBe(generatedBy(ledger, keys.dustPublicKey!, second, world.time, world.parameters.dust));
    expect(made.generated).toBeGreaterThan(made.fee);

    const intent = made.transaction.intents!.get(1)!;
    expect(intent.guaranteedUnshieldedOffer!.inputs.map((i) => i.value)).toEqual([3n * NIGHT_1000]);
    expect(intent.guaranteedUnshieldedOffer!.outputs).toEqual([{ value: 3n * NIGHT_1000, owner: keys.unshieldedAddress, type: NIGHT }]);
    expect(intent.guaranteedUnshieldedOffer!.signatures).toHaveLength(1);
    expect(intent.fallibleUnshieldedOffer!.inputs.map((i) => i.value)).toEqual([NIGHT_1000]);
    expect(intent.fallibleUnshieldedOffer!.outputs).toEqual([{ value: NIGHT_1000, owner: keys.unshieldedAddress, type: NIGHT }]);
    expect(intent.fallibleUnshieldedOffer!.signatures).toHaveLength(1);
    const [registered] = intent.dustActions!.registrations;
    expect(registered!.dustAddress).toBe(keys.dustPublicKey);
    expect(registered!.allowFeePayment).toBe(made.fee);
    expect(intent.dustActions!.spends).toHaveLength(0);

    // Nothing is proved: the provider is never asked.
    const finished = await finishRegistration(ledger, made.transaction);
    // Every check of the ledger: balancing and the fee, limits, signatures, proofs (there is none).
    const strict = new L.WellFormedStrictness();
    strict.enforceBalancing = true;
    strict.enforceLimits = true;
    strict.verifySignatures = true;
    const result = world.apply(finished, strict);

    const mine = [...world.state.utxo.filter(keys.unshieldedAddress!)];
    expect(mine.map((u) => u.value).sort()).toEqual([NIGHT_1000, 3n * NIGHT_1000]);
    // Each new output has a Dust coin that names it as its Night. The guaranteed one's starts with what the fee left.
    const coins = dustOf(world, keys, result);
    expect(coins.map((c) => c.backingNight.toLowerCase()).sort()).toEqual(mine.map((u) => nightNonce(ledger, u)).sort());
    const leadCoin = coins.find((c) => c.backingNight.toLowerCase() === nightNonce(ledger, mine.find((u) => u.value === 3n * NIGHT_1000)!))!;
    expect(leadCoin.initialValue).toBeGreaterThanOrEqual(made.generated - made.fee);
    expect(leadCoin.initialValue).toBeLessThanOrEqual(made.generated);
    expect(coins.find((c) => c !== leadCoin)!.initialValue).toBe(0n);
  });

  it("with one output has no fallible part", async () => {
    const { ledger } = await platformOf();
    const keys = await keysOf();
    const world = new LedgerWorld();
    const night = giveNight(world, keys, NIGHT_1000);
    world.step(3600);
    const made = registration(ledger, keys, { network: NETWORK, outputs: [night], ttl: world.ttl(), ctime: world.time, parameters: world.parameters });
    expect(made.transaction.intents!.get(1)!.fallibleUnshieldedOffer).toBeUndefined();
    const strict = new L.WellFormedStrictness();
    strict.enforceBalancing = true;
    strict.enforceLimits = true;
    strict.verifySignatures = true;
    const result = world.apply(await finishRegistration(ledger, made.transaction), strict);
    expect(dustOf(world, keys, result)).toHaveLength(1);
  });

  it("is refused before it is built when the Night has not generated its fee yet, with the time still needed", async () => {
    const { ledger } = await platformOf();
    const keys = await keysOf();
    const world = new LedgerWorld();
    const night = giveNight(world, keys, NIGHT_1000);
    const build = () => registration(ledger, keys, { network: NETWORK, outputs: [night], ttl: world.ttl(), ctime: world.time, parameters: world.parameters });
    let thrown: unknown;
    try {
      build();
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(NightTooYoung);
    const young = thrown as NightTooYoung;
    expect(young.generated).toBeLessThan(young.fee);
    expect(young.seconds).toBeGreaterThan(0);
    // After that time it builds, and the ledger takes it.
    world.step(young.seconds! + 1);
    const made = build();
    world.apply(await finishRegistration(ledger, made.transaction));

    // A speck of Night can never generate the fee.
    const speck: UnshieldedOutput = { ...night, intentHash: "5e".repeat(32), value: 1n };
    expect(() => registration(ledger, keys, { network: NETWORK, outputs: [speck], ttl: world.ttl(), ctime: new Date(world.time.getTime() + 86_400_000 * 365), parameters: world.parameters })).toThrow("more than this Night can ever generate");
  });

  it("refuses what it cannot build", async () => {
    const { ledger, kernel } = await platformOf();
    const keys = await keysOf();
    const world = new LedgerWorld();
    const night = giveNight(world, keys, NIGHT_1000);
    world.step(3600);
    const args = { network: NETWORK, ttl: world.ttl(), ctime: world.time, parameters: world.parameters };
    expect(() => registration(ledger, keys, { ...args, outputs: [] })).toThrow("no Night to register");
    expect(() => registration(ledger, keys, { ...args, outputs: [{ ...night, tokenType: "7c".repeat(32) }] })).toThrow("not Night");
    expect(() => registration(ledger, keys, { ...args, outputs: [{ ...night, spentHeight: 5 }] })).toThrow("already spent");
    // A wallet opened from a Zswap seed has no unshielded key.
    const seeded = await keysFromSecret(ledger, kernel, "11".repeat(32));
    expect(() => registration(ledger, seeded, { ...args, outputs: [night] })).toThrow("no unshielded key");
  });
});

describe("the Night that generates no Dust", () => {
  const output = (n: number, value: bigint, extra: Partial<UnshieldedOutput> = {}): UnshieldedOutput => ({ intentHash: n.toString(16).padStart(64, "0"), outputNo: 0, tokenType: NIGHT, value, height: 10 * n, txIndex: 0, blockTime: "2026-12-15T00:00:00Z", spentHeight: null, spentTxIndex: null, ...extra });
  const halves = (outputs: UnshieldedOutput[], backed: string[], dustHeight: number | null, synced: number | null = 100) => ({
    unshielded: { state: { height: synced, outputs }, spendable: (type: string) => outputs.filter((o) => o.tokenType === type && o.spentHeight === null && o.sentIn === undefined) } as unknown as UnshieldedWallet,
    dust: { mapHeld: 40, state: { scanned: 40, manifest: dustHeight === null ? null : { height: dustHeight }, candidates: [] as unknown[], chains: backed.map((backingNight) => ({ first: { backingNight } })) } } as unknown as DustWallet,
  });

  it("is every unspent Night output no Dust chain names, the largest first; outputs past the Dust sync wait for one", async () => {
    const { ledger } = await platformOf();
    const outputs = [
      output(1, 5n),
      output(2, 50n),
      output(3, 20n), // generates: a chain names it
      output(4, 7n, { spentHeight: 90 }),
      output(5, 9n, { sentIn: "aa" }),
      output(6, 11n, { tokenType: "7c".repeat(32) }),
      output(7, 13n), // made after the Dust sync's height
      output(8, 17n, { blockTime: null }), // a topic's frame brought it
    ];
    const { unshielded, dust } = halves(outputs, [nightNonce(ledger, outputs[2]!).toUpperCase()], 60);
    const idle = idleNight(ledger, unshielded, dust)!;
    expect(idle.outputs.map((o) => o.value)).toEqual([50n, 5n]);
    expect(idle.later).toBe(2);
    // The topic's frames brought the first coins to a later height, every entry matched against the wallet's key:
    // an output up to that height with no coin among them generates none. Not while entries are still unmatched.
    expect(idleNight(ledger, unshielded, dust, 75)!.outputs.map((o) => o.value)).toEqual([50n, 13n, 5n]);
    expect(idleNight(ledger, unshielded, dust, 69)!.outputs.map((o) => o.value)).toEqual([50n, 5n]);
    (dust.state as { scanned: number }).scanned = 39;
    expect(idleNight(ledger, unshielded, dust, 75)!.outputs.map((o) => o.value)).toEqual([50n, 5n]);
    (dust.state as { scanned: number }).scanned = 40;
    // While the Dust sync still has first coins to read, none can be told to generate nothing.
    (dust.state.candidates as unknown[]).push({ index: 9, tries: 0 });
    expect(idleNight(ledger, unshielded, dust)).toEqual({ outputs: [], later: 4 });
  });

  it("cannot be told before the first Dust sync or the first read of the outputs", async () => {
    const { ledger } = await platformOf();
    expect(idleNight(ledger, ...(Object.values(halves([output(1, 5n)], [], null)) as [UnshieldedWallet, DustWallet]))).toBeUndefined();
    expect(idleNight(ledger, ...(Object.values(halves([output(1, 5n)], [], 60, null)) as [UnshieldedWallet, DustWallet]))).toBeUndefined();
  });
});
