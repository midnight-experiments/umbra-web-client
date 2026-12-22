/**
 * Night registered for Dust: the transaction that makes the wallet's Night generate Dust for its own Dust address
 * (the ledger's `spec/dust.md`, "Dust registrations"; built as the wallet SDK's `createDustGenerationTransaction`).
 *
 * - **Why**: Night generates Dust only from an output made while its owner's key has a Dust address on record. Night
 *   a new wallet received generates none, so the wallet cannot pay a fee, not even this transaction's with a coin.
 * - **The transaction**: one intent. Its Dust actions hold one registration of the wallet's Night key to its Dust
 *   address. Its guaranteed unshielded offer spends one Night output that generates nothing, the one that has
 *   generated the most, and pays it back to the wallet; its fallible offer does the same with the others, their sum in
 *   one output. One input only is guaranteed, as the wallet SDK builds it: the ledger bounds what the guaranteed part
 *   of a transaction costs to check by the transaction's size, and a second signature there passes that bound. The
 *   registration and every input carry the same signature, of the Night key, over the intent's signature data. There
 *   is no proof.
 * - **The fee**: the ledger counts the Dust the guaranteed input would have generated since its block, up to the
 *   declared time, and takes the fee from it, no more than the registration allows (`allowFeePayment`). What is left
 *   starts the Dust coin of its new output; a fallible output's coin starts at nothing. Night too recent to have
 *   generated the fee cannot register yet (`NightTooYoung`).
 * - **The declared time**: the block time of the wallet's last Dust sync, as a Dust spend's: the chain takes the
 *   transaction while a block's time is within `dustGracePeriodSeconds` of it.
 */

import type { DustParameters, FinalizedTransaction, LedgerParameters, ProvingProvider, UnprovenTransaction, UtxoOutput, UtxoSpend } from "@midnightntwrk/ledger-v9";

import type { WalletKeys } from "../keys.js";
import { toHex } from "../lib/bytes.js";
import type { Ledger } from "../platform/types.js";
import type { DustWallet } from "../sync/dust.js";
import type { UnshieldedOutput, UnshieldedWallet } from "../sync/unshielded.js";
import { FEE_BLOCKS_MARGIN } from "./dust.js";
import { proveAndBind } from "./prove.js";
import { UNSHIELDED_SEGMENT } from "./unshielded.js";

/** Night's token type among the unshielded ones. */
export const NIGHT = "0".repeat(64);

/** The most outputs one registration spends: each is an input and a signature. The largest go first. */
export const REGISTRATION_INPUTS = 16;

/** A Night output's initial nonce: what the Dust coin it backs names as its Night. */
export const nightNonce = (ledger: Ledger, output: { readonly intentHash: string; readonly outputNo: number }): string =>
  ledger.dustInitialNonce(BigInt(output.outputNo), output.intentHash).toLowerCase();

export interface IdleNight {
  /** Night outputs that generate no Dust and can be registered now, the largest first. */
  readonly outputs: UnshieldedOutput[];
  /**
   * Night outputs it cannot be told of yet: made after the Dust sync's height, with no block time held, or while the
   * Dust sync still has first coins to read. A sync settles them.
   */
  readonly later: number;
}

/**
 * The wallet's Night that generates no Dust: unspent outputs, not in a transaction already sent, that none of the
 * wallet's Dust chains names as its Night. Undefined while it cannot be told: before the first Dust sync.
 */
export function idleNight(ledger: Ledger, unshielded: UnshieldedWallet, dust: DustWallet, filesAt: number | null = null): IdleNight | undefined {
  const manifest = dust.state.manifest;
  if (manifest === null || unshielded.state.height === null) return undefined;
  // The height the first coins are known to: the last sync's, or the height the topic's frames brought the map to
  // (`filesAt`) when every entry of it was matched against the wallet's key.
  const known = filesAt !== null && dust.state.scanned === dust.mapHeld ? Math.max(manifest.height, filesAt) : manifest.height;
  const backed = new Set(dust.state.chains.map((chain) => chain.first.backingNight.toLowerCase()));
  // A first coin the sync has matched and not read yet may be the coin of any of them.
  const unread = dust.state.candidates.length > 0;
  const outputs: UnshieldedOutput[] = [];
  let later = 0;
  for (const output of unshielded.spendable(NIGHT)) {
    if (backed.has(nightNonce(ledger, output))) continue;
    // A coin of an output made after the height the first coins are known to is not known yet either way.
    if (unread || output.height > known || output.blockTime === null) later++;
    else outputs.push(output);
  }
  outputs.sort((a, b) => (a.value > b.value ? -1 : a.value < b.value ? 1 : a.height - b.height || a.outputNo - b.outputNo));
  return { outputs, later };
}

/** The Dust, in specks, an output that generates none would have generated from its block to `at`. */
export function generatedBy(ledger: Ledger, owner: bigint, output: UnshieldedOutput, at: Date, parameters: DustParameters): bigint {
  if (output.blockTime === null) return 0n;
  const made = new Date(output.blockTime);
  if (at.getTime() <= made.getTime()) return 0n;
  return ledger.updatedValue(made, 0n, { value: output.value, owner, nonce: nightNonce(ledger, output), dtime: undefined }, at, parameters);
}

/** Thrown when the Night has not generated the registration's fee yet. */
export class NightTooYoung extends Error {
  override readonly name = "NightTooYoung";
  constructor(
    /** Specks. */
    readonly fee: bigint,
    readonly generated: bigint,
    /** Seconds until it has, from the declared time; null when the Night's whole capacity is less than the fee. */
    readonly seconds: number | null,
  ) {
    super(
      seconds === null
        ? `the registration's fee is ${fee} specks, more than this Night can ever generate: more Night is needed`
        : `the registration's fee is ${fee} specks and the Night has generated ${generated} so far: about ${seconds} more seconds are needed`,
    );
  }
}

export interface Registration {
  /** Signed, unproven (there is nothing to prove), unbound. */
  readonly transaction: UnprovenTransaction;
  /** Specks: what the registration allows the ledger to take for the fee. */
  readonly fee: bigint;
  /** Specks the guaranteed input would have generated at the declared time: what the fee is taken from. */
  readonly generated: bigint;
  /** Night re-made, in base units: the guaranteed input's in one output, the others' in a second one. */
  readonly total: bigint;
  readonly rounds: number;
}

/**
 * The registration of `outputs` (Night, unspent, generating nothing): signed, with the fee it allows raised until it
 * covers the transaction's own price. Throws `NightTooYoung` when the output that generated the most has not
 * generated that much.
 */
export function registration(
  ledger: Ledger,
  keys: WalletKeys,
  args: { readonly network: string; readonly outputs: readonly UnshieldedOutput[]; readonly ttl: Date; readonly ctime: Date; readonly parameters: LedgerParameters },
): Registration {
  const { outputs, ctime } = args;
  if (keys.unshieldedAddress === undefined || keys.unshieldedVerifyingKey === undefined || keys.unshieldedSigningKey === undefined) throw new Error("the wallet has no unshielded key");
  if (keys.dustPublicKey === undefined) throw new Error("the wallet has no Dust key");
  if (outputs.length === 0) throw new Error("no Night to register");
  if (outputs.some((o) => o.tokenType !== NIGHT)) throw new Error("an output is not Night");
  if (outputs.some((o) => o.spentHeight !== null)) throw new Error("an output is already spent");
  const owner = { tag: "schnorr" as const, value: keys.unshieldedVerifyingKey };
  if (ledger.addressFromKey(owner) !== keys.unshieldedAddress) throw new Error("the wallet's verifying key does not give its unshielded address");
  const dustAddress = keys.dustPublicKey;
  const total = outputs.reduce((sum, o) => sum + o.value, 0n);
  const dust = args.parameters.dust;
  // The guaranteed input: the output that has generated the most, since the fee is taken from its Dust alone.
  const valued = outputs.map((output) => ({ output, generated: generatedBy(ledger, dustAddress, output, ctime, dust) }));
  const lead = valued.reduce((best, next) => (next.generated > best.generated ? next : best));
  const rest = valued.filter((v) => v !== lead).map((v) => v.output);
  const spend = (o: UnshieldedOutput): UtxoSpend => ({ value: o.value, owner, type: NIGHT, intentHash: o.intentHash, outputNo: o.outputNo });
  const back = (value: bigint): UtxoOutput[] => [{ value, owner: keys.unshieldedAddress!, type: NIGHT }];
  const signingKey = { tag: "schnorr" as const, value: toHex(keys.unshieldedSigningKey) };

  const build = (allow: bigint): UnprovenTransaction => {
    const intent = ledger.Intent.new(args.ttl);
    const guaranteed = ledger.UnshieldedOffer.new([spend(lead.output)], back(lead.output.value), []);
    const fallible = rest.length === 0 ? undefined : ledger.UnshieldedOffer.new(rest.map(spend), back(total - lead.output.value), []);
    intent.guaranteedUnshieldedOffer = guaranteed;
    if (fallible !== undefined) intent.fallibleUnshieldedOffer = fallible;
    intent.dustActions = new ledger.DustActions("signature", "pre-proof", ctime, [], [new ledger.DustRegistration("signature", owner, dustAddress, allow)]);
    // One signature, of the Night key, for the registration and for each input: the data is the intent's own.
    const data = intent.signatureData(UNSHIELDED_SEGMENT);
    const signature = ledger.signData(signingKey, data);
    if (!ledger.verifySignature(owner, data, signature)) throw new Error("the signature does not verify against the wallet's unshielded key");
    const signed = new ledger.SignatureEnabled(signature);
    intent.dustActions = new ledger.DustActions("signature", "pre-proof", ctime, [], [new ledger.DustRegistration("signature", owner, dustAddress, allow, signed)]);
    intent.guaranteedUnshieldedOffer = guaranteed.addSignatures([signed]);
    if (fallible !== undefined) intent.fallibleUnshieldedOffer = fallible.addSignatures(rest.map(() => signed));
    return ledger.Transaction.fromParts(args.network, undefined, undefined, intent);
  };

  let allow = 0n;
  for (let round = 1; round <= 6; round++) {
    const transaction = build(allow);
    const fee = transaction.eraseProofs().feesWithMargin(args.parameters, FEE_BLOCKS_MARGIN);
    if (allow >= fee) {
      if (lead.generated < allow) {
        const capacity = lead.output.value * dust.nightDustRatio;
        const rate = lead.output.value * dust.generationDecayRate;
        throw new NightTooYoung(allow, lead.generated, capacity < allow || rate === 0n ? null : Number((allow - lead.generated + rate - 1n) / rate));
      }
      return { transaction, fee: allow, generated: lead.generated, total, rounds: round };
    }
    allow = fee;
  }
  throw new Error("the registration's fee did not settle in six rounds");
}

/** A provider for a transaction with no proof: asked for one, it refuses. */
const noProofs: ProvingProvider = {
  check: () => Promise.reject(new Error("a registration has no proof to check")),
  prove: () => Promise.reject(new Error("a registration has no proof to make")),
  lookupKey: () => Promise.resolve(undefined),
};

/** The registration finished: its markers turned and the intent bound. Nothing is proved. */
export function finishRegistration(ledger: Ledger, transaction: UnprovenTransaction): Promise<FinalizedTransaction> {
  return proveAndBind(ledger, noProofs, transaction);
}
