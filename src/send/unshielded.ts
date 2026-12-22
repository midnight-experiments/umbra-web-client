/**
 * The unshielded part of a transfer: the outputs to spend, the payment and the change, in an intent's guaranteed
 * unshielded offer, signed with the key of the wallet's unshielded address.
 *
 * - **An input** names the output in full, from the wallet's row of it: its value, its token type, the hash of the
 *   intent that made it and its number among that intent's outputs, and as its owner the wallet's verifying key. There
 *   is no path and no proof: the node checks that the output is in its unspent set.
 * - **The outputs**: the payment to the recipient's address, and the change back to this wallet's.
 * - **The signature**: one for each input, all of the same key, over the intent's signature data for its segment
 *   (`Intent.signatureData`). That data is the intent's own, so the Dust intent merged in for the fee, in a segment of
 *   its own, does not change it.
 */

import type { LedgerParameters, UnprovenIntent, UnprovenTransaction, UtxoOutput, UtxoSpend } from "@midnightntwrk/ledger-v9";
import { bech32m } from "@scure/base";

import { unshieldedAddressPrefix, type WalletKeys } from "../keys.js";
import { toHex } from "../lib/bytes.js";
import type { Ledger } from "../platform/types.js";
import type { UnshieldedOutput } from "../sync/unshielded.js";
import { overTheDismissLimit } from "./dust.js";

/** The segment of the intent that holds the unshielded offer: where `Transaction.fromParts` puts an intent. */
export const UNSHIELDED_SEGMENT = 1;
/** The segment of the Dust intent that pays the fee of an unshielded transfer. */
export const FEE_SEGMENT = 2;

/** The 32 bytes of an unshielded address of `network`, hex; throws on any other text. */
export function decodeUnshieldedAddress(address: string, network: string): string {
  const decoded = bech32m.decode(address.trim() as `${string}1${string}`, false);
  const prefix = unshieldedAddressPrefix(network);
  if (decoded.prefix !== prefix) throw new Error(`the address starts with ${decoded.prefix}, not ${prefix}`);
  const bytes = bech32m.fromWords(decoded.words);
  if (bytes.length !== 32) throw new Error("the address does not hold an unshielded address's 32 bytes");
  return toHex(bytes);
}

/**
 * The outputs that pay `amount`: the smallest one that holds it, or, when none does, the largest first until they do
 * (each input is one entry of the transaction and one signature).
 */
export function chooseOutputs(outputs: readonly UnshieldedOutput[], amount: bigint): UnshieldedOutput[] {
  if (amount <= 0n) throw new Error("the amount must be positive");
  const byValue = [...outputs].sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : a.height - b.height || a.outputNo - b.outputNo));
  const one = byValue.find((o) => o.value >= amount);
  if (one !== undefined) return [one];
  const chosen: UnshieldedOutput[] = [];
  let sum = 0n;
  for (const output of byValue.reverse()) {
    chosen.push(output);
    sum += output.value;
    if (sum >= amount) return chosen;
  }
  throw new Error(`the outputs that can be spent now hold ${sum}, less than ${amount}`);
}

export interface UnshieldedTransfer {
  /** The intent whose guaranteed unshielded offer spends the outputs, pays and returns the change; not signed yet. */
  readonly intent: UnprovenIntent;
  readonly type: string;
  readonly inputs: readonly { readonly intentHash: string; readonly outputNo: number; readonly value: bigint }[];
  /** Base units back to this wallet; null for none. */
  readonly change: bigint | null;
}

/** The intent that spends `outputs` (of one token type), pays `amount` to `recipient` (an address, hex) and returns the rest. */
export function unshieldedTransfer(
  ledger: Ledger,
  keys: WalletKeys,
  args: { readonly outputs: readonly UnshieldedOutput[]; readonly recipient: string; readonly amount: bigint; readonly ttl: Date },
): UnshieldedTransfer {
  const { outputs, recipient, amount } = args;
  if (keys.unshieldedAddress === undefined || keys.unshieldedVerifyingKey === undefined) throw new Error("the wallet has no unshielded key");
  const first = outputs[0];
  if (first === undefined) throw new Error("no output to spend");
  if (outputs.some((o) => o.tokenType !== first.tokenType)) throw new Error("the outputs are of more than one token type");
  if (outputs.some((o) => o.spentHeight !== null)) throw new Error("an output is already spent");
  const total = outputs.reduce((sum, o) => sum + o.value, 0n);
  if (amount <= 0n || amount > total) throw new Error(`the amount ${amount} is not between 1 and the outputs' ${total}`);
  const owner = { tag: "schnorr" as const, value: keys.unshieldedVerifyingKey };
  if (ledger.addressFromKey(owner) !== keys.unshieldedAddress) throw new Error("the wallet's verifying key does not give its unshielded address");
  const spends: UtxoSpend[] = outputs.map((o) => ({ value: o.value, owner, type: o.tokenType, intentHash: o.intentHash, outputNo: o.outputNo }));
  const made: UtxoOutput[] = [{ value: amount, owner: recipient, type: first.tokenType }];
  if (amount < total) made.push({ value: total - amount, owner: keys.unshieldedAddress, type: first.tokenType });
  const intent = ledger.Intent.new(args.ttl);
  intent.guaranteedUnshieldedOffer = ledger.UnshieldedOffer.new(spends, made, []);
  return {
    intent,
    type: first.tokenType,
    inputs: outputs.map((o) => ({ intentHash: o.intentHash, outputNo: o.outputNo, value: o.value })),
    change: amount < total ? total - amount : null,
  };
}

/**
 * Signs the unshielded offer of the transaction's intent at `segment` with the wallet's unshielded key: one signature
 * an input, over the intent's signature data. The signature is checked against the wallet's verifying key before it is
 * put in. Returns the same transaction, its intent replaced by the signed one.
 */
export function signUnshielded(ledger: Ledger, keys: WalletKeys, transaction: UnprovenTransaction, segment = UNSHIELDED_SEGMENT): UnprovenTransaction {
  if (keys.unshieldedSigningKey === undefined || keys.unshieldedVerifyingKey === undefined) throw new Error("the wallet has no unshielded key");
  const intents = transaction.intents;
  const intent = intents?.get(segment);
  const offer = intent?.guaranteedUnshieldedOffer;
  if (intents === undefined || intent === undefined || offer === undefined) throw new Error(`the transaction has no unshielded offer in segment ${segment}`);
  const data = intent.signatureData(segment);
  const signature = ledger.signData({ tag: "schnorr", value: toHex(keys.unshieldedSigningKey) }, data);
  if (!ledger.verifySignature({ tag: "schnorr", value: keys.unshieldedVerifyingKey }, data, signature)) throw new Error("the signature does not verify against the wallet's unshielded key");
  const signed = new ledger.SignatureEnabled(signature);
  intent.guaranteedUnshieldedOffer = offer.addSignatures(offer.inputs.map(() => signed));
  intents.set(segment, intent);
  transaction.intents = intents;
  return transaction;
}

/**
 * The time `whole` (an unproved transfer, with its fee's intent) takes to dismiss and the most its size allows, when it
 * takes longer: the ledger's own check on the proof-erased transaction, priced as the fee is (the proofs counted at
 * their size), as the Rust library's `over_the_dismiss_limit`. Undefined when within the limit.
 */
function overTheLimit(whole: UnprovenTransaction, parameters: LedgerParameters): { readonly took: string; readonly allowed: string } | undefined {
  try {
    return overTheDismissLimit(whole.eraseProofs(), parameters);
  } catch (error) {
    throw new Error(`the transfer's cost cannot be computed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A trial transfer: how many outputs it spends, whether it returns change, and its whole with its fee's intent. */
export interface TrialTransfer {
  readonly spent: number;
  readonly change: boolean;
  readonly whole: UnprovenTransaction;
}

/**
 * The refusal of a transfer whose whole (`whole`, spending `spent` outputs of token `type`) takes longer to dismiss than
 * the ledger allows for its size, which the node refuses (Decision 13 of spec 00105): made at the draft, before the
 * review and the proof, in the Rust library's words (`draft_unshielded_transfer`), with the most one transfer of the
 * token can send from `outputs`, the outputs that can be spent now. `draft` drafts a transfer of `amount` from some of
 * them, as the transfer was drafted. Undefined when the whole is within the limit.
 */
export function overTheDismissLimitRefusal(
  whole: UnprovenTransaction,
  parameters: LedgerParameters,
  spent: number,
  type: string,
  outputs: readonly UnshieldedOutput[],
  draft: (outputs: readonly UnshieldedOutput[], amount: bigint) => TrialTransfer,
): string | undefined {
  const over = overTheLimit(whole, parameters);
  if (over === undefined) return undefined;
  const most = mostOneTransferSends(outputs, spent, parameters, draft);
  const can =
    most === undefined
      ? "under the ledger's parameters in force, one transfer cannot spend even one output of this token and return change"
      : `one transfer can send any amount up to ${amountText(type, most)}`;
  return `spending ${spent === 1 ? "1 output" : `${spent} outputs`}, this transfer would take ${over.took} to dismiss, more than the ${over.allowed} the ledger allows for its size: ${can}`;
}

/**
 * The most one transfer of the token can send from `outputs`, any amount up to it, as the Rust library's
 * `most_one_transfer_sends`: what the `k` largest outputs hold, for the largest `k` below `spent` (the outputs of the
 * transfer refused) whose transfer with change, of all but one base unit of them, is drafted within the limit (a
 * transfer of fewer outputs, or of the same ones with no change, costs less to dismiss). Undefined when no transfer of
 * one output with change is.
 */
function mostOneTransferSends(
  outputs: readonly UnshieldedOutput[],
  spent: number,
  parameters: LedgerParameters,
  draft: (outputs: readonly UnshieldedOutput[], amount: bigint) => TrialTransfer,
): bigint | undefined {
  // Largest first, as `chooseOutputs` takes them.
  const largest = [...outputs].sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : a.height - b.height || a.outputNo - b.outputNo)).reverse();
  for (let k = Math.min(spent, largest.length + 1) - 1; k >= 1; k--) {
    const taken = largest.slice(0, k);
    const held = taken.reduce((sum, o) => sum + o.value, 0n);
    if (held < 2n) continue;
    let trial: TrialTransfer;
    try {
      trial = draft(taken, held - 1n);
    } catch {
      continue;
    }
    if (trial.spent === k && trial.change && overTheLimit(trial.whole, parameters) === undefined) return held;
  }
  return undefined;
}

/**
 * An amount as a refusal names it, as the Rust library's `amount_text`: NIGHT (the token type of 32 zero bytes) in
 * NIGHT, with its 6 decimals; another token in base units.
 */
export function amountText(type: string, value: bigint): string {
  if (!/^0+$/.test(type)) return `${value} base units`;
  const whole = value / 1_000_000n;
  const fraction = (value % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction === "" ? `${whole} NIGHT` : `${whole}.${fraction} NIGHT`;
}
