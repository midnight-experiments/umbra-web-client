/**
 * The fee of a transfer, paid with the wallet's Dust coins (`docs/private-sync/dust/commitment-path.md`, "Paying a fee
 * with the path"; the earlier proof of concept's `client/dust-spend.ts`).
 *
 * - **The coins**: each chain's last coin, with its path in the Dust commitment tree and its Night record's path in the
 *   generation tree, both read and checked by the wallet's last sync at one height of `mod-dust`.
 * - **The choice** (`chooseFeeCoins`), as midnight-wallet `c553042` makes it (`packages/dust-wallet/src/v2/`
 *   `Transacting.ts`, `CoinsAndBalances.ts`, and the balancer of `packages/capabilities`): the smallest coin worth more
 *   than 0 first, as many coins as the fee takes, priced again with each pass's coins; one retry largest first when the
 *   pool runs out; the coins taken first pay their whole value and the last one the rest. The Dust the transactions
 *   already carry (`existingDust`: a dApp's Dust spends and registration allowances; 0 for a transfer) counts toward the
 *   fee on every pass, and when it covers the fee no coin is taken and no intent is made.
 * - **The wallet's local states**: a one-use `DustLocalState` a chain taken, built from its two paths alone
 *   (`./updates.ts`), each tree holding one leaf. Its roots must be that height's, or nothing is built.
 * - **The declared time**: that height's block time. The ledger checks each spend against the roots in force at the
 *   time it declares, and takes it while that time is within `dustGracePeriodSeconds` of the block that holds it.
 * - **The fee** (as the wallet SDK balances Dust): the spends go in one set of Dust actions in an intent of its own,
 *   merged with the transfer; each pass is priced with its coins spent at their whole value, as the merged
 *   transaction's `feesWithMargin` under the ledger parameters in force.
 */

import type { DustLocalState, DustParameters, LedgerParameters, UnprovenTransaction } from "@midnightntwrk/ledger-v9";

import type { WalletKeys } from "../keys.js";
import { fromHex, leToBigInt } from "../lib/bytes.js";
import type { Ledger } from "../platform/types.js";
import { type DustChain, dustParameters, type DustWallet, generationInfo } from "../sync/dust.js";
import { serializeCollapsedUpdate, updatesAround } from "./updates.js";

/** Blocks of fee-price rise the fee allows for, as the wallet SDK's default. */
export const FEE_BLOCKS_MARGIN = 5;

/** The ledger's words for a transaction that takes longer to dismiss than its size allows (`OutsideTimeToDismiss`). */
const OUTSIDE_TIME_TO_DISMISS =
  /^exceeded the maximum time to dismiss for transaction size; this transaction would take (\S+) to dismiss, but given its size of \d+ bytes, it may take at most (\S+)$/;

/**
 * The time the ledger takes to dismiss `whole` and the most its size allows, when it takes longer (Decision 13 of spec
 * 00105): the ledger's own check, its fee with the time to dismiss enforced, as the node's well-formedness check prices
 * it. Each time is written as the ledger writes it ("16.690ms"), as the Rust library's refusals give it. Undefined when
 * the whole is within the limit; any other failure of the fee's computation is thrown as it is.
 */
export function overTheDismissLimit(
  whole: { fees(params: LedgerParameters, enforceTimeToDismiss?: boolean): bigint },
  parameters: LedgerParameters,
): { readonly took: string; readonly allowed: string } | undefined {
  try {
    whole.fees(parameters, true);
    return undefined;
  } catch (error) {
    const found = OUTSIDE_TIME_TO_DISMISS.exec(error instanceof Error ? error.message : String(error));
    if (found === null) throw error;
    return { took: found[1]!, allowed: found[2]! };
  }
}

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
 * The chains that can pay a fee, as midnight-wallet's pool holds them: in ascending generation index, those worth 0
 * included. Each is checked, not paying a transfer already sent, not held by a transaction handed out (`held`, by
 * generation index), both its paths read at the height of the wallet's last Dust sync, its coin made before that
 * height's block.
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
  return out.sort((a, b) => a.chain.index - b.chain.index);
}

/** The nullifier a spend of the chain's last coin publishes; undefined for a wallet with no Dust key. */
export function chainNullifier(ledger: Ledger, keys: WalletKeys, chain: DustChain): bigint | undefined {
  if (keys.dust === undefined || keys.dustPublicKey === undefined) return undefined;
  return ledger.dustNullifier(qualified(chain, keys.dustPublicKey), keys.dust);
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

/** The order the coins of a fee were taken in: midnight-wallet's own, or its one retry. */
export type FeeOrder = "smallest-first" | "largest-first";

/**
 * Why no set of coins pays a fee: `exhausted`, the pool ran out in both orders; `declined`, only coins worth 0 were
 * left under the smallest first (not retried); `no-progress`, a pass took no coin.
 */
export type FeeShortfall = "exhausted" | "declined" | "no-progress";

/** A coin taken to pay a fee, with what it pays, in specks: its whole value, or for the last one the rest. */
export interface FeeShare<T> {
  readonly coin: T;
  readonly pays: bigint;
}

/** The coins that pay a fee, as midnight-wallet chooses them. */
export interface FeeCoinChoice<T> {
  readonly order: FeeOrder;
  /** Specks: the fee priced with every coin taken spent at its whole value; the base fee when none is taken. */
  readonly fee: bigint;
  /** The selection's passes: the first, then one each time the price grew past the coins taken; 0 when none is taken. */
  readonly passes: number;
  /**
   * In the order taken; what they pay adds up to `fee` less the Dust the transactions carry. Empty when that Dust covers
   * the fee.
   */
  readonly taken: readonly FeeShare<T>[];
}

/** Thrown when the coins that can pay now do not hold the fee, in either order. */
export class DustTooLow extends Error {
  override readonly name = "DustTooLow";
  constructor(
    readonly reason: FeeShortfall,
    message: string,
  ) {
    super(message);
  }
}

type Valued = { readonly value: bigint };
type Choose = <T extends Valued>(coins: readonly T[]) => T | undefined;
const byValue = (a: Valued, b: Valued): number => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0);

/** midnight-wallet's `chooseCoin`: the smallest coin worth more than 0; equal values keep the pool's order. */
const smallestFirst: Choose = (coins) => coins.filter((c) => c.value > 0n).toSorted(byValue).at(0);
/** Its retry's `largestFirst`: the largest coin worth more than 0. */
const largestFirst: Choose = (coins) => coins.filter((c) => c.value > 0n).toSorted((a, b) => byValue(b, a)).at(0);

/**
 * A selection that stopped short: the fee it was covering, and that fee with what the coins of the failed pass add to
 * it (`overhead` each), which is more than every coin worth more than 0 holds.
 */
class Shortfall {
  constructor(
    readonly reason: FeeShortfall,
    readonly fee: bigint,
    readonly needed: bigint,
  ) {}
}

/**
 * One pass (`selectForDeficit`): the balancer's `getBalanceRecipe` for the fee token alone, no output overhead. Coins
 * in the order's turn until they cover `deficit` and `overhead` for each coin taken; a surplus would be an output.
 */
function selectForDeficit<T extends Valued>(remaining: readonly T[], deficit: bigint, overhead: bigint, choose: Choose, fee: bigint): T[] {
  let imbalance = -deficit;
  let coins = remaining;
  const added: T[] = [];
  while (imbalance !== 0n) {
    if (imbalance >= 0n) break;
    const coin = choose(coins);
    // midnight-wallet's `surfacingRefusal`: no coin from a pool that is not empty is a decline, not an exhausted pool.
    if (coin === undefined) throw new Shortfall(coins.length > 0 ? "declined" : "exhausted", fee, fee + BigInt(added.length) * overhead);
    added.push(coin);
    imbalance += coin.value - overhead;
    coins = coins.filter((c) => c !== coin);
  }
  if (added.length === 0) throw new Shortfall("no-progress", fee, fee);
  return added;
}

/** What an input adds to the fee, measured on the passes so far, rounded up: 0 before the first is priced. */
const marginalFeePerInput = (feeIncrease: bigint, inputs: number): bigint =>
  inputs === 0 || feeIncrease <= 0n ? 0n : (feeIncrease + BigInt(inputs) - 1n) / BigInt(inputs);

/**
 * `selectDustInputs`: passes until the coins taken, with the Dust the transactions already carry (`existingDust`),
 * cover the fee priced with them. When that Dust covers the base fee, no pass runs and no coin is taken.
 */
function selectDustInputs<T extends Valued>(
  pool: readonly T[],
  baseFee: bigint,
  existingDust: bigint,
  feeWith: (inputs: readonly T[]) => bigint,
  choose: Choose,
): Omit<FeeCoinChoice<T>, "order"> {
  let remaining = pool;
  let inputs: readonly T[] = [];
  let fee = baseFee;
  let passes = 0;
  for (;;) {
    const covered = inputs.reduce((sum, input) => sum + input.value, 0n);
    const deficit = fee - existingDust - covered;
    if (deficit <= 0n) {
      // `distributeFeeAcrossInputs`, of the fee less the Dust carried: the coins taken first pay their whole value, the
      // last one the rest.
      let rest = fee - existingDust;
      const taken = inputs.map((coin) => {
        const pays = rest >= coin.value ? coin.value : rest;
        rest -= pays;
        return { coin, pays };
      });
      return { fee, passes, taken };
    }
    const added = selectForDeficit(remaining, deficit, marginalFeePerInput(fee - baseFee, inputs.length), choose, fee);
    passes += 1;
    inputs = [...inputs, ...added];
    fee = feeWith(inputs);
    remaining = remaining.filter((coin) => !added.includes(coin));
  }
}

const dustCoins = (n: number): string => `${n} Dust coin${n === 1 ? "" : "s"}`;

/**
 * The coins that pay a fee, as midnight-wallet chooses them (`computeBalancingRecipe`), from `pool` in its order
 * (`feeChains`: ascending generation index). `baseFee` is the fee without the Dust intent; `feeWith(inputs)` the fee
 * with an intent spending each of `inputs` at its whole value; `existingDust` the Dust the transactions already carry
 * toward their fee (a dApp's Dust spends and registration allowances), netted on every pass: 0 for a transfer. The
 * smallest first, and once more the largest first only when that runs out of coins. When `existingDust` covers
 * `baseFee`, no coin is taken and `feeWith` is not called. Throws `DustTooLow`; what `feeWith` throws goes through.
 */
export function chooseFeeCoins<T extends Valued>(pool: readonly T[], baseFee: bigint, feeWith: (inputs: readonly T[]) => bigint, existingDust = 0n): FeeCoinChoice<T> {
  const tooLow = (short: Shortfall): DustTooLow => {
    const worth = pool.filter((c) => c.value > 0n);
    const held = worth.reduce((sum, c) => sum + c.value, 0n);
    const zero = pool.length - worth.length;
    if (short.reason === "no-progress") return new DustTooLow(short.reason, "a pass of the Dust coin choice took no coin");
    const declined = short.reason === "declined" ? `, and ${dustCoins(zero)} worth 0` : "";
    // The pass ran out of coins worth more than 0 with all of them taken: the fee, with what each coin of that pass
    // adds to it as a spend (measured on the passes before), less the Dust the transactions carry, is more than they
    // hold.
    const less = existingDust > 0n ? ` less the ${existingDust} specks the transaction carries` : "";
    const fee =
      short.needed === short.fee ? `the fee${less}, ${short.fee - existingDust} specks,` : `the fee with every coin spent${less}, about ${short.needed - existingDust} specks,`;
    return new DustTooLow(short.reason, `${fee} is more than the Dust coins that can pay now hold at the declared time (${held} in ${dustCoins(worth.length)}${declined})`);
  };
  try {
    return { order: "smallest-first", ...selectDustInputs(pool, baseFee, existingDust, feeWith, smallestFirst) };
  } catch (error) {
    if (!(error instanceof Shortfall)) throw error;
    if (error.reason !== "exhausted") throw tooLow(error);
  }
  try {
    return { order: "largest-first", ...selectDustInputs(pool, baseFee, existingDust, feeWith, largestFirst) };
  } catch (error) {
    if (!(error instanceof Shortfall)) throw error;
    throw tooLow(error);
  }
}

export interface FeeIntent {
  /**
   * The transaction of the one intent that pays: unproven, unbound. None when the Dust the whole carries covers its
   * fee: no chain is taken, and an intent of no Dust spend is not well-formed.
   */
  readonly balancing: UnprovenTransaction | undefined;
  /** Specks. */
  readonly fee: bigint;
  readonly passes: number;
  readonly order: FeeOrder;
  /** The chains whose last coins pay, in the order taken, each with what its spend pays. */
  readonly shares: readonly FeeShare<FeeChain>[];
}

/**
 * The intent that pays a fee with chains' last coins, at `segment`: the coins chosen from `chains` as midnight-wallet
 * chooses them (`chooseFeeCoins`), each spent from its own one-use local state (`localFor`), the spends in one set of
 * Dust actions dated at the chains' declared time. Each pass is priced (`price`) with its coins spent at their whole
 * value; the spends returned pay the shares, which add up to the fee less `existingDust`. No intent when
 * `existingDust` covers the fee without one.
 */
export function dustFeeIntent(
  ledger: Ledger,
  keys: WalletKeys,
  args: {
    readonly network: string;
    /** The pool, as `feeChains` gives it; every chain valued at one declared time. */
    readonly chains: readonly FeeChain[];
    readonly localFor: (from: FeeChain) => DustLocalState;
    readonly ttl: Date;
    readonly segment: number;
    /** The fee, in specks, of the whole the intent joins: without the intent (undefined), or with it. */
    readonly price: (balancing: UnprovenTransaction | undefined) => bigint;
    /** Specks the whole already carries toward its fee (a dApp's Dust spends and registration allowances): 0 by default. */
    readonly existingDust?: bigint;
  },
): FeeIntent {
  const ctime = args.chains[0]?.ctime;
  if (args.chains.some((c) => c.ctime.getTime() !== ctime!.getTime())) throw new Error("the Dust chains are not valued at one declared time");
  const locals = new Map<FeeChain, DustLocalState>();
  const localOf = (from: FeeChain): DustLocalState => {
    let local = locals.get(from);
    if (local === undefined) locals.set(from, (local = args.localFor(from)));
    return local;
  };
  const intentOf = (spending: readonly FeeShare<FeeChain>[]): UnprovenTransaction => {
    // Asked only when a chain is taken: Dust the whole carries that covers its fee needs no key of this wallet's.
    const sk = keys.dust;
    const owner = keys.dustPublicKey;
    if (sk === undefined || owner === undefined) throw new Error("the wallet holds no Dust key");
    const spends = spending.map(({ coin, pays }) => localOf(coin).spend(sk, qualified(coin.chain, owner), pays, ctime!)[1]);
    const intent = ledger.Intent.new(args.ttl);
    intent.dustActions = new ledger.DustActions("signature", "pre-proof", ctime!, spends, []);
    return ledger.Transaction.fromParts(args.network).addIntent({ tag: "specific", value: args.segment }, intent);
  };
  const choice = chooseFeeCoins(args.chains, args.price(undefined), (inputs) => args.price(intentOf(inputs.map((coin) => ({ coin, pays: coin.value })))), args.existingDust ?? 0n);
  // midnight-wallet's `balanceTransactions`: an empty recipe adds no intent.
  const balancing = choice.taken.length === 0 ? undefined : intentOf(choice.taken);
  return { balancing, fee: choice.fee, passes: choice.passes, order: choice.order, shares: choice.taken };
}

export interface PaidTransaction {
  readonly transaction: UnprovenTransaction;
  /** Specks. */
  readonly fee: bigint;
  readonly passes: number;
  readonly order: FeeOrder;
  /** The chains whose last coins pay, in the order taken, each with what its spend pays. */
  readonly shares: readonly FeeShare<FeeChain>[];
}

/**
 * `base` with its fee paid by chains' last coins (`dustFeeIntent`): an intent of its own, at `segment` (1 unless
 * given), whose Dust actions, dated at the declared time, spend them. Priced on the proof-erased merge, as the wallet
 * SDK's `dryRunFee` prices an unproven transaction.
 */
export function payFeeWithDust(
  ledger: Ledger,
  keys: WalletKeys,
  args: {
    readonly network: string;
    readonly base: UnprovenTransaction;
    /** The pool, as `feeChains` gives it. */
    readonly chains: readonly FeeChain[];
    /** The one-use local state of a chain's last coin (`dustLocalState`). */
    readonly localFor: (from: FeeChain) => DustLocalState;
    readonly ttl: Date;
    readonly parameters: LedgerParameters;
    /** The segment of the Dust intent: 1 by default; another one when `base` holds an intent of its own there. */
    readonly segment?: number;
  },
): PaidTransaction {
  const erasedBase = args.base.eraseProofs();
  const paid = dustFeeIntent(ledger, keys, {
    network: args.network,
    chains: args.chains,
    localFor: args.localFor,
    ttl: args.ttl,
    segment: args.segment ?? 1,
    price: (balancing) => (balancing === undefined ? erasedBase : erasedBase.merge(balancing.eraseProofs())).feesWithMargin(args.parameters, FEE_BLOCKS_MARGIN),
  });
  return { transaction: paid.balancing === undefined ? args.base : args.base.merge(paid.balancing), fee: paid.fee, passes: paid.passes, order: paid.order, shares: paid.shares };
}
