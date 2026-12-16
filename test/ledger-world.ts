/**
 * A ledger state with a wallet's Dust in it, built as the ledger's own integration tests build theirs: Night given by
 * the test-only reward, registered for Dust, and time moved on until the Dust is generated. With it, dApp transactions
 * as midnight-js hands them to a wallet: proved, unbound, a deploy at segment 1 and a call at a random segment from 2
 * up. Proofs are the ledger's mock proofs (of the real size, never verified): the checks here leave proof
 * verification out and enforce everything else.
 */

import { readFileSync } from "node:fs";

import * as L from "@midnightntwrk/ledger-v9";

import type { WalletKeys } from "../src/keys.js";
import type { ProvenTransaction } from "../src/send/balance.js";
import type { FeeChain } from "../src/send/dust.js";
import type { DustChain } from "../src/sync/dust.js";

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
  /** Each Dust chain's generation index, by its Night's initial nonce, in the order the chains were seen. */
  readonly #indexes = new Map<string, number>();

  /** The keys the wallet's fee path reads: its Dust secret and public keys. */
  get keys(): WalletKeys {
    return { dust: this.dustKey, dustPublicKey: this.dustKey.publicKey } as unknown as WalletKeys;
  }

  get parameters(): L.LedgerParameters {
    return this.state.parameters;
  }

  /** A world whose wallet holds one Night coin of each amount, registered for Dust, with its Dust generated to the cap. */
  static withDust(nights: readonly bigint[]): LedgerWorld {
    const world = new LedgerWorld();
    const verifying = L.signatureVerifyingKey(world.nightKey);
    const registration = L.Intent.new(new Date(world.time.getTime() + HOUR));
    registration.dustActions = new L.DustActions("signature", "pre-proof", world.time, [], [new L.DustRegistration("signature", verifying, world.dustKey.publicKey, 0n)]);
    const loose = new L.WellFormedStrictness();
    loose.enforceBalancing = false;
    loose.verifySignatures = false;
    world.apply(L.Transaction.fromParts(NETWORK, undefined, undefined, registration), loose);
    for (const amount of nights) {
      world.state = world.state.testingDistributeNight(L.addressFromKey(verifying), amount, world.time);
      const claim = new L.ClaimRewardsTransaction("signature-erased", NETWORK, amount, verifying, L.sampleIntentHash(), new L.SignatureErased());
      world.apply(L.Transaction.fromRewards(claim), new L.WellFormedStrictness());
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
    this.step(10);
    return result;
  }

  step(seconds: number): void {
    this.time = new Date(this.time.getTime() + seconds * 1000);
    this.state = this.state.postBlockUpdate(this.time);
    this.dust = this.dust.processTtls(this.time);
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

  /** The chains that can pay now, the most valuable first, as `feeChains` gives them; `held` left out. */
  feeChains(held: ReadonlySet<number> = new Set()): FeeChain[] {
    return this.chains()
      .filter((chain) => !held.has(chain.index))
      .map((chain) => {
        const coin = this.dust.utxos.find((c) => c.nonce === chain.last.nonce)!;
        const value = L.updatedValue(coin.ctime, coin.initialValue, this.dust.generationInfo(coin)!, this.time, this.parameters.dust);
        return { chain, value, ctime: this.time, height: 0 };
      })
      .sort((a, b) => (a.value > b.value ? -1 : a.value < b.value ? 1 : 0));
  }

  /** A contract deploy as midnight-js builds one: its one intent at segment 1. */
  deploy(): { readonly tx: L.UnprovenTransaction; readonly address: string } {
    const state = new L.ContractState();
    state.setOperation("increment", operation());
    const deploy = new L.ContractDeploy(state);
    return { tx: L.Transaction.fromParts(NETWORK, undefined, undefined, L.Intent.new(this.ttl()).addDeploy(deploy)), address: deploy.address };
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
}
