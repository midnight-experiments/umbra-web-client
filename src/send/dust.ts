/**
 * The fee of a transfer, paid with one of the wallet's Dust coins (`docs/private-sync/dust/commitment-path.md`,
 * "Paying a fee with the path"; the earlier proof of concept's `client/dust-spend.ts`).
 *
 * - **The coin**: a chain's last coin, with its path in the Dust commitment tree and its Night record's path in the
 *   generation tree, both read and checked by the wallet's last sync at one height of `mod-dust`.
 * - **The wallet's local state**: a one-use `DustLocalState` built from the two paths alone (`./updates.ts`), each
 *   tree holding one leaf. Its roots must be that height's, or nothing is built.
 * - **The declared time**: that height's block time. The ledger checks the spend against the roots in force at the
 *   time it declares, and takes it while that time is within `dustGracePeriodSeconds` of the block that holds it.
 * - **The fee** (as the wallet SDK balances Dust): the spend goes in an intent of its own, merged with the transfer;
 *   the fee is the merged transaction's `feesWithMargin` under the ledger parameters in force, and the spend's fee is
 *   raised until it covers it.
 */

import type { DustLocalState, DustParameters, LedgerParameters, UnprovenTransaction } from "@midnightntwrk/ledger-v9";

import type { WalletKeys } from "../keys.js";
import { fromHex, leToBigInt } from "../lib/bytes.js";
import type { Ledger } from "../platform/types.js";
import { type DustChain, dustParameters, type DustWallet, generationInfo } from "../sync/dust.js";
import { serializeCollapsedUpdate, updatesAround } from "./updates.js";

/** Blocks of fee-price rise the fee allows for, as the wallet SDK's default. */
export const FEE_BLOCKS_MARGIN = 5;

/** A chain whose last coin can pay a fee now, with what it is worth at the declared time. */
export interface FeeChain {
  readonly chain: DustChain;
  /** Specks at `ctime`. */
  readonly value: bigint;
  /** The declared time: the block time of the height both paths lead to. */
  readonly ctime: Date;
  readonly height: number;
}

const qualified = (chain: DustChain, owner: bigint) => ({
  initialValue: chain.last.initialValue,
  owner,
  nonce: chain.last.nonce,
  seq: chain.last.seq,
  ctime: new Date(chain.last.ctime),
  backingNight: chain.last.backingNight,
  mtIndex: BigInt(chain.last.mtIndex),
});

/**
 * The chains that can pay a fee, the most valuable first: checked, not paying a transfer already sent, not held by a
 * transaction handed out (`held`, by generation index), both paths read at the height of the wallet's last Dust sync,
 * the coin made before that height's block.
 */
export function feeChains(ledger: Ledger, keys: WalletKeys, wallet: DustWallet, held: ReadonlySet<number> = new Set()): FeeChain[] {
  const m = wallet.state.manifest;
  if (m === null || keys.dustPublicKey === undefined) return [];
  const ctime = new Date(m.blockTime);
  const parameters = dustParameters(ledger, m);
  const out: FeeChain[] = [];
  for (const chain of wallet.state.chains) {
    if (chain.status !== "checked" || chain.sentIn !== undefined || held.has(chain.index)) continue;
    if (chain.commitmentPath === undefined || chain.generationPath === undefined) continue;
    if (chain.commitmentPathHeight !== m.height || chain.generationPathHeight !== m.height) continue;
    if (chain.last.ctime > ctime.getTime()) continue;
    const value = ledger.updatedValue(new Date(chain.last.ctime), chain.last.initialValue, generationInfo(keys.dustPublicKey, chain.record), ctime, parameters);
    out.push({ chain, value, ctime, height: m.height });
  }
  return out.sort((a, b) => (a.value > b.value ? -1 : a.value < b.value ? 1 : 0));
}

/** The one-use local state that holds the chain's last coin and its Night record, each with its path. */
export function dustLocalState(ledger: Ledger, keys: WalletKeys, wallet: DustWallet, chain: DustChain): DustLocalState {
  const m = wallet.state.manifest;
  if (m === null || keys.dust === undefined || keys.dustPublicKey === undefined) throw new Error("the wallet holds no Dust key or no Dust sync");
  if (chain.commitmentPath === undefined || chain.generationPath === undefined) throw new Error("the chain's paths were not read: sync again");
  const owner = keys.dustPublicKey;
  const coin = qualified(chain, owner);
  const update = (u: Parameters<typeof serializeCollapsedUpdate>[0]) => ledger.DustStateMerkleTreeCollapsedUpdate.deserialize(serializeCollapsedUpdate(u));
  let local: DustLocalState = new ledger.DustLocalState(dustParameters(ledger, m) as DustParameters);

  // The generation tree: the Night record at its index, between the updates its path gives.
  const generation = updatesAround(chain.index, chain.generationPath);
  if (generation.left !== null) local = local.applyGenerationCollapsedUpdate(update(generation.left));
  if (local.generatingTreeFirstFree !== BigInt(chain.index)) throw new Error(`the local generation tree's next index is ${local.generatingTreeFirstFree}, not ${chain.index}`);
  local = local.insertGenerationInfo(BigInt(chain.index), generationInfo(owner, chain.record), chain.last.backingNight);
  for (const u of generation.right) local = local.applyGenerationCollapsedUpdate(update(u));
  const generationRoot = leToBigInt(fromHex(m.names["generation-paths"]!.root!, 32));
  if (local.generatingTreeRoot() !== generationRoot) throw new Error("the local generation tree does not give the root of the wallet's last Dust sync");
  if (local.generationInfo(coin) === undefined) throw new Error("the local state does not tie the coin to its Night record");

  // The commitment tree: the coin at its position, between the updates its path gives.
  const commitment = updatesAround(chain.last.mtIndex, chain.commitmentPath);
  if (commitment.left !== null) local = local.applyCommitmentCollapsedUpdate(update(commitment.left));
  if (local.commitmentTreeFirstFree !== coin.mtIndex) throw new Error(`the local commitment tree's next position is ${local.commitmentTreeFirstFree}, not ${coin.mtIndex}`);
  local = local.insertCommitment(coin.mtIndex, coin, true);
  for (const u of commitment.right) local = local.applyCommitmentCollapsedUpdate(update(u));
  const commitmentRoot = leToBigInt(fromHex(m.names.paths!.root!, 32));
  if (local.commitmentTreeRoot() !== commitmentRoot) throw new Error("the local commitment tree does not give the root of the wallet's last Dust sync");
  return local.addUtxo(ledger.dustNullifier(coin, keys.dust), coin);
}

export interface PaidTransaction {
  readonly transaction: UnprovenTransaction;
  /** Specks. */
  readonly fee: bigint;
  readonly rounds: number;
}

/** Thrown when the chain's coin holds less than the fee: no Dust coin of the wallet can pay it. */
export class DustTooLow extends Error {
  override readonly name = "DustTooLow";
}

export interface FeeIntent {
  /** The transaction of the one intent that pays: unproven, unbound. */
  readonly balancing: UnprovenTransaction;
  /** Specks. */
  readonly fee: bigint;
  readonly rounds: number;
}

/**
 * The intent that pays a fee with the chain's last coin, at `segment`: its Dust actions, dated `ctime`, spend the coin
 * with a fee raised until it covers what `price` asks for the whole the intent joins. The fee's own size changes the
 * price, so it is priced again until it settles.
 */
export function dustFeeIntent(
  ledger: Ledger,
  keys: WalletKeys,
  args: {
    readonly network: string;
    readonly local: DustLocalState;
    readonly from: FeeChain;
    readonly ttl: Date;
    readonly segment: number;
    /** The fee, in specks, of the whole the intent joins, priced with the intent in it. */
    readonly price: (balancing: UnprovenTransaction) => bigint;
  },
): FeeIntent {
  if (keys.dust === undefined || keys.dustPublicKey === undefined) throw new Error("the wallet holds no Dust key");
  const coin = qualified(args.from.chain, keys.dustPublicKey);
  let vFee = 0n;
  for (let round = 1; round <= 6; round++) {
    if (vFee > args.from.value) throw new DustTooLow(`the fee, ${vFee} specks, is more than the Dust coin holds at the declared time (${args.from.value})`);
    const [, spend] = args.local.spend(keys.dust, coin, vFee, args.from.ctime);
    const intent = ledger.Intent.new(args.ttl);
    intent.dustActions = new ledger.DustActions("signature", "pre-proof", args.from.ctime, [spend], []);
    const balancing = ledger.Transaction.fromParts(args.network).addIntent({ tag: "specific", value: args.segment }, intent);
    const fee = args.price(balancing);
    if (vFee >= fee) return { balancing, fee: vFee, rounds: round };
    vFee = fee;
  }
  throw new Error("the Dust fee did not settle in six rounds");
}

/**
 * `base` with its fee paid by the chain's last coin: an intent of its own, at `segment` (1 unless given), whose Dust
 * actions, dated `ctime`, spend it. Priced on the proof-erased merge, as the wallet SDK prices an unproven transaction.
 */
export function payFeeWithDust(
  ledger: Ledger,
  keys: WalletKeys,
  args: {
    readonly network: string;
    readonly base: UnprovenTransaction;
    readonly local: DustLocalState;
    readonly from: FeeChain;
    readonly ttl: Date;
    readonly parameters: LedgerParameters;
    /** The segment of the Dust intent: 1 by default; another one when `base` holds an intent of its own there. */
    readonly segment?: number;
  },
): PaidTransaction {
  const erasedBase = args.base.eraseProofs();
  const paid = dustFeeIntent(ledger, keys, {
    ...args,
    segment: args.segment ?? 1,
    price: (balancing) => erasedBase.merge(balancing.eraseProofs()).feesWithMargin(args.parameters, FEE_BLOCKS_MARGIN),
  });
  return { transaction: args.base.merge(paid.balancing), fee: paid.fee, rounds: paid.rounds };
}
