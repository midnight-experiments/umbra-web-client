/**
 * A ledger state with a wallet's Dust in it, built as the ledger's own integration tests build theirs: Night given by
 * the test-only reward, registered for Dust, and time moved on until the Dust is generated. With it, dApp transactions
 * as midnight-js hands them to a wallet: proved, unbound, a deploy at segment 1 and a call at a random segment from 2
 * up. Proofs are the ledger's mock proofs (of the real size, never verified): the checks here leave proof
 * verification out and enforce everything else. A dApp's transaction may carry Dust of its own: a spend of another
 * wallet's Dust (`dappDust`), registered and generated as the wallet's is.
 */

import { readFileSync } from "node:fs";

import * as L from "@midnightntwrk/ledger-v9";

import type { WalletKeys } from "../src/keys.js";
import type { ProvenTransaction } from "../src/send/balance.js";
import type { FeeChain } from "../src/send/dust.js";
import type { DustChain } from "../src/sync/dust.js";
import type { UnshieldedOutput } from "../src/sync/unshielded.js";

export const NETWORK = "preprod";
export const START = new Date("2026-12-15T00:00:00Z");
const HOUR = 3_600_000;

/** A real contract's verifier key: the ledger refuses a deploy whose operation has none. */
export const VERIFIER_KEY = new Uint8Array(readFileSync(new URL("./fixtures/register.verifier", import.meta.url)));

export const operation = (): L.ContractOperation => {
  const op = new L.ContractOperation();
  op.verifierKey = VERIFIER_KEY;
  return op;
};

/** A proof of the size of a Dust spend's, as the ledger's mock prover makes them. */
const MOCK_PROOF: Uint8Array = (() => {
  const sk = L.sampleDustSecretKey();
  const nonce = "11".repeat(32);
  const coin = { initialValue: 10n ** 18n, owner: sk.publicKey, nonce: 5n, seq: 0, ctime: START, backingNight: nonce, mtIndex: 0n };
  let local = new L.DustLocalState(L.LedgerParameters.initialParameters().dust);
  local = local.insertGenerationInfo(0n, { value: 10n ** 9n, owner: sk.publicKey, nonce, dtime: undefined }, nonce);
  local = local.insertCommitment(0n, coin, true).addUtxo(L.dustNullifier(coin, sk), coin);
  const [, spend] = local.spend(sk, coin, 1n, START);
  const intent = L.Intent.new(new Date(START.getTime() + HOUR));
  intent.dustActions = new L.DustActions("signature", "pre-proof", START, [spend], []);
  return L.Transaction.fromParts(NETWORK, undefined, undefined, intent).mockProve().intents!.get(1)!.dustActions!.spends[0]!.proof.serialize();
})();

/** A prover that answers every proof with a mock proof, and every contract key location with `VERIFIER_KEY`. */
export const mockProver: L.ProvingProvider = {
  check: async () => [],
  prove: async () => MOCK_PROOF,
  lookupKey: async () => ({ proverKey: new Uint8Array(), verifierKey: VERIFIER_KEY, ir: new Uint8Array() }),
};

export const prove = (tx: L.UnprovenTransaction): Promise<ProvenTransaction> => tx.prove(mockProver, L.CostModel.initialCostModel());

/** Every check of the ledger but the proofs': balancing and fees, limits, signatures. */
export function strictness(): L.WellFormedStrictness {
  const strict = new L.WellFormedStrictness();
  strict.enforceBalancing = true;
  strict.enforceLimits = true;
  strict.verifySignatures = true;
  strict.verifyNativeProofs = false;
  strict.verifyContractProofs = false;
  return strict;
}

export const noEffects = (change: Partial<L.Effects> = {}): L.Effects => ({
  claimedNullifiers: [],
  claimedShieldedReceives: [],
  claimedShieldedSpends: [],
  claimedContractCalls: [],
  shieldedMints: new Map(),
  unshieldedMints: new Map(),
  unshieldedInputs: new Map(),
  unshieldedOutputs: new Map(),
  claimedUnshieldedSpends: new Map(),
  ...change,
});

export class LedgerWorld {
  time = START;
  state = L.LedgerState.blank(NETWORK).postBlockUpdate(START);
  readonly dustKey = L.sampleDustSecretKey();
  readonly nightKey = L.sampleSigningKey();
  dust = new L.DustLocalState(this.state.parameters.dust);
  /** Another wallet's keys and Dust, which a dApp's transaction may carry toward its fee: never this wallet's to pay. */
  readonly dappDustKey = L.sampleDustSecretKey();
  readonly dappNightKey = L.sampleSigningKey();
  dappDust = new L.DustLocalState(this.state.parameters.dust);
  /** Each Dust chain's generation index, by its Night's initial nonce, in the order the chains were seen. */
  readonly #indexes = new Map<string, number>();

  /** The keys the wallet's fee path reads: its Dust secret and public keys. */
  get keys(): WalletKeys {
    return { dust: this.dustKey, dustPublicKey: this.dustKey.publicKey } as unknown as WalletKeys;
  }

  get parameters(): L.LedgerParameters {
    return this.state.parameters;
  }

  /**
   * A world whose wallet holds one Night coin of each amount, registered for Dust, with its Dust generated to the cap;
   * another wallet's, a coin of each of `dappNights`, the same way (`dappDust`).
   */
  static withDust(nights: readonly bigint[], dappNights: readonly bigint[] = []): LedgerWorld {
    const world = new LedgerWorld();
    const owners = [
      { night: world.nightKey, dust: world.dustKey, amounts: nights },
      { night: world.dappNightKey, dust: world.dappDustKey, amounts: dappNights },
    ].filter((o) => o.amounts.length > 0 || o.night === world.nightKey);
    const loose = new L.WellFormedStrictness();
    loose.enforceBalancing = false;
    loose.verifySignatures = false;
    for (const owner of owners) {
      const verifying = L.signatureVerifyingKey(owner.night);
      const registration = L.Intent.new(new Date(world.time.getTime() + HOUR));
      registration.dustActions = new L.DustActions("signature", "pre-proof", world.time, [], [new L.DustRegistration("signature", verifying, owner.dust.publicKey, 0n)]);
      world.apply(L.Transaction.fromParts(NETWORK, undefined, undefined, registration), loose);
      for (const amount of owner.amounts) {
        world.state = world.state.testingDistributeNight(L.addressFromKey(verifying), amount, world.time);
        const claim = new L.ClaimRewardsTransaction("signature-erased", NETWORK, amount, verifying, L.sampleIntentHash(), new L.SignatureErased());
        world.apply(L.Transaction.fromRewards(claim), new L.WellFormedStrictness());
      }
    }
    world.step(Number(world.parameters.dust.timeToCapSeconds));
    return world;
  }

  /** Checks `tx` against the state with `strict` (all but proofs by default), applies it, and moves 10 s on. */
  apply(tx: L.Transaction<L.Signaturish, L.Proofish, L.Bindingish>, strict: L.WellFormedStrictness = strictness()): L.TransactionResult {
    const seconds = BigInt(Math.floor(this.time.getTime() / 1000));
    const context = new L.TransactionContext(this.state, { secondsSinceEpoch: seconds, secondsSinceEpochErr: 0, parentBlockHash: "00".repeat(32), lastBlockTime: seconds - 6n });
    const [state, result] = this.state.apply(tx.wellFormed(this.state, strict, this.time), context);
    if (result.type !== "success") throw new Error(`the ledger did not apply the transaction: ${result.type} ${result.error ?? ""}`);
    this.state = state;
    this.dust = this.dust.replayEvents(this.dustKey, result.events);
    this.dappDust = this.dappDust.replayEvents(this.dappDustKey, result.events);
    this.step(10);
    return result;
  }

  /**
   * Spends the wallet's Night coin of `value` to an address of no one, its fee left out: from then on the Dust chain it
   * backs decays (its generation's `dtime` is the spend's block time).
   */
  spendNight(value: bigint): void {
    const verifying = L.signatureVerifyingKey(this.nightKey);
    const utxo = [...this.state.utxo.filter(L.addressFromKey(verifying))].find((u) => u.value === value);
    if (utxo === undefined) throw new Error(`the wallet holds no Night coin of ${value}`);
    const intent = L.Intent.new(this.ttl());
    const away = L.addressFromKey(L.signatureVerifyingKey(L.sampleSigningKey()));
    const offer = L.UnshieldedOffer.new([{ ...utxo, owner: verifying }], [{ value, owner: away, type: utxo.type }], []);
    intent.guaranteedUnshieldedOffer = offer;
    intent.guaranteedUnshieldedOffer = offer.addSignatures([new L.SignatureEnabled(L.signData(this.nightKey, intent.signatureData(1)))]);
    const loose = new L.WellFormedStrictness();
    loose.enforceBalancing = false;
    this.apply(L.Transaction.fromParts(NETWORK, undefined, undefined, intent), loose);
  }

  /** The Night value behind a chain's last coin. */
  nightOf(chain: DustChain): bigint {
    const coin = this.dust.utxos.find((c) => c.nonce === chain.last.nonce)!;
    return this.dust.generationInfo(coin)!.value;
  }

  step(seconds: number): void {
    this.time = new Date(this.time.getTime() + seconds * 1000);
    this.state = this.state.postBlockUpdate(this.time);
    this.dust = this.dust.processTtls(this.time);
    this.dappDust = this.dappDust.processTtls(this.time);
  }

  /** The wallet's Dust chains as its sync would give them: each one's last coin, with its paths read now. */
  chains(): DustChain[] {
    return this.dust.utxos.map((coin) => {
      const index = this.#indexes.get(coin.backingNight) ?? this.#indexes.size;
      this.#indexes.set(coin.backingNight, index);
      const last = { initialValue: coin.initialValue, nonce: coin.nonce, seq: coin.seq, ctime: coin.ctime.getTime(), backingNight: coin.backingNight, mtIndex: Number(coin.mtIndex) };
      return { index, record: new Uint8Array(64), first: last, last, steps: coin.seq, status: "checked" } satisfies DustChain;
    });
  }

  /** The chains that can pay now, in ascending generation index, as `feeChains` gives them; `held` left out. */
  feeChains(held: ReadonlySet<number> = new Set()): FeeChain[] {
    return this.chains()
      .filter((chain) => !held.has(chain.index))
      .map((chain) => {
        const coin = this.dust.utxos.find((c) => c.nonce === chain.last.nonce)!;
        const value = L.updatedValue(coin.ctime, coin.initialValue, this.dust.generationInfo(coin)!, this.time, this.parameters.dust);
        return { chain, value, ctime: this.time, height: 0 };
      })
      .sort((a, b) => a.chain.index - b.chain.index);
  }

  /**
   * A contract deploy as midnight-js builds one: its one intent at segment 1. With `carries`, that intent also spends
   * that many specks of the other wallet's Dust (`dappDust`'s first coin) toward the fee, dated now: Dust the dApp's
   * transaction carries. With `own`, it spends that coin of this wallet's Dust in its place.
   */
  deploy(carries?: bigint, own?: L.QualifiedDustOutput): { readonly tx: L.UnprovenTransaction; readonly address: string } {
    const state = new L.ContractState();
    state.setOperation("increment", operation());
    const deploy = new L.ContractDeploy(state);
    const intent = L.Intent.new(this.ttl()).addDeploy(deploy);
    if (carries !== undefined && own !== undefined) {
      const [, spend] = this.dust.spend(this.dustKey, own, carries, this.time);
      intent.dustActions = new L.DustActions("signature", "pre-proof", this.time, [spend], []);
    } else if (carries !== undefined) {
      const coin = this.dappDust.utxos[0];
      if (coin === undefined) throw new Error("the other wallet holds no Dust: give the world dappNights");
      const [, spend] = this.dappDust.spend(this.dappDustKey, coin, carries, this.time);
      intent.dustActions = new L.DustActions("signature", "pre-proof", this.time, [spend], []);
    }
    return { tx: L.Transaction.fromParts(NETWORK, undefined, undefined, intent), address: deploy.address };
  }

  /**
   * A call of `increment` as midnight-js builds one: at a random segment from 2 up, with one guaranteed transcript of
   * no step whose gas is what running it against the contract's state costs, and which declares `effects`.
   */
  call(address: string, effects: L.Effects = noEffects()): L.UnprovenTransaction {
    const contract = this.state.index(address);
    const gas = contract === undefined ? { readTime: 0n, computeTime: 0n, bytesWritten: 0n, bytesDeleted: 0n } : new L.QueryContext(contract.data, address).query([], L.CostModel.initialCostModel()).gasCost;
    const transcript: L.Transcript<L.AlignedValue> = { gas, effects, program: [] };
    const empty: L.AlignedValue = { value: [], alignment: [] };
    const call = new L.ContractCallPrototype(address, "increment", operation(), transcript, undefined, [], empty, empty, L.communicationCommitmentRandomness(), "increment");
    return L.Transaction.fromPartsRandomized(NETWORK, undefined, undefined, L.Intent.new(this.ttl()).addCall(call));
  }

  /** An hour from the world's time, as midnight-js's default time to live. */
  ttl(): Date {
    return new Date(this.time.getTime() + HOUR);
  }

  /**
   * Gives `owner` a Night output of `amount` (the test-only reward, claimed) in a block at the world's time. Returns it
   * as an input spends it, and the row the wallet's unshielded sync keeps of it: the block's time as the server gives
   * it, to the millisecond (the ledger keeps whole seconds).
   */
  receiveNight(owner: L.SignatureVerifyingKey, amount: bigint, height = 1): { readonly spend: L.UtxoSpend; readonly row: UnshieldedOutput } {
    const address = L.addressFromKey(owner);
    const before = new Set([...this.state.utxo.filter(address)].map((u) => `${u.intentHash}/${u.outputNo}`));
    const blockTime = this.time.toISOString();
    this.state = this.state.testingDistributeNight(address, amount, this.time);
    this.apply(L.Transaction.fromRewards(new L.ClaimRewardsTransaction("signature-erased", NETWORK, amount, owner, L.sampleIntentHash(), new L.SignatureErased())), new L.WellFormedStrictness());
    const made = [...this.state.utxo.filter(address)].find((u) => !before.has(`${u.intentHash}/${u.outputNo}`))!;
    return {
      spend: { value: made.value, owner, type: made.type, intentHash: made.intentHash, outputNo: made.outputNo },
      row: { intentHash: made.intentHash, outputNo: made.outputNo, tokenType: made.type, value: made.value, height, txIndex: 0, blockTime, spentHeight: null, spentTxIndex: null },
    };
  }

  /**
   * A deploy as `deploy()` makes it whose intent also moves `night` back to its owner and registers the owner's key for
   * this wallet's Dust, letting `allowance` specks of the fee be paid from the Dust that Night would have generated
   * since it was made (`allowFeePayment`). Signed with `key`, the owner's, as a dApp hands it to a wallet. `others` adds
   * more owners the same way, each signing its own inputs and registration.
   */
  registeringDeploy(
    key: L.SigningKey,
    night: readonly L.UtxoSpend[],
    allowance: bigint,
    others: readonly { readonly key: L.SigningKey; readonly night: readonly L.UtxoSpend[]; readonly allowance: bigint }[] = [],
  ): { readonly tx: L.UnprovenTransaction; readonly address: string } {
    const owners = [{ key, night, allowance }, ...others];
    const state = new L.ContractState();
    state.setOperation("increment", operation());
    const deploy = new L.ContractDeploy(state);
    const intent = L.Intent.new(this.ttl()).addDeploy(deploy);
    const inputs = owners.flatMap((o) => o.night);
    intent.guaranteedUnshieldedOffer = L.UnshieldedOffer.new([...inputs], inputs.map((n) => ({ value: n.value, owner: L.addressFromKey(n.owner), type: n.type })), []);
    const registrations = (signatures?: readonly L.SignatureEnabled[]) =>
      owners.map((o, i) => new L.DustRegistration("signature", L.signatureVerifyingKey(o.key), this.dustKey.publicKey, o.allowance, signatures?.[i]));
    intent.dustActions = new L.DustActions("signature", "pre-proof", this.time, [], registrations());
    const signatures = owners.map((o) => new L.SignatureEnabled(L.signData(o.key, intent.signatureData(1))));
    intent.guaranteedUnshieldedOffer = intent.guaranteedUnshieldedOffer.addSignatures(owners.flatMap((o, i) => o.night.map(() => signatures[i]!)));
    intent.dustActions = new L.DustActions("signature", "pre-proof", this.time, [], registrations(signatures));
    return { tx: L.Transaction.fromParts(NETWORK, undefined, undefined, intent), address: deploy.address };
  }

  /**
   * The Dust `night` would have generated from its creation to `at` (the registration's declared time), as the ledger
   * counts it toward a fee allowance: whole seconds, capped at the Night's share of Dust.
   */
  generated(night: readonly { readonly value: bigint; readonly ctime: Date }[], at: Date): bigint {
    const { nightDustRatio, generationDecayRate } = this.parameters.dust;
    const seconds = (d: Date) => BigInt(Math.floor(d.getTime() / 1000));
    return night.reduce((sum, n) => {
      const dt = seconds(at) - seconds(n.ctime);
      const value = (dt < 0n ? 0n : dt) * n.value * generationDecayRate;
      const cap = n.value * nightDustRatio;
      return sum + (value < cap ? value : cap);
    }, 0n);
  }
}
