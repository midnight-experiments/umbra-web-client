/**
 * Balancing a dApp's transaction: a contract deploy or call that the dApp built and proved, unbound, which the wallet
 * pays the fee of, binds and hands back unsubmitted.
 *
 * 1. **Read**: the bytes as a ledger 9 `Transaction<SignatureEnabled, Proof, PreBinding>` of the wallet's network.
 * 2. **What it does**: its deploys and calls, for the approval; a maintenance update is refused.
 * 3. **Tokens**: each segment's imbalances without fees. A token owed or left over, shielded or unshielded, is refused:
 *    only the Dust fee is paid. Adding the wallet's inputs and change for such a token belongs here, before the fee,
 *    whose price depends on them.
 * 4. **Fee**: Dust spends in an intent of its own at the lowest segment the transaction leaves free (a deploy holds
 *    segment 1, a call a random one from 2 up), the coins chosen as midnight-wallet chooses them (`./dust.ts`) until
 *    they, with the Dust the dApp's transaction already carries (its Dust spends and registration allowances, read as
 *    midnight-wallet reads them: `carriedDust`), cover the fee with margin of the finished whole. It is priced before
 *    the wallet proves, on the finished whole's size: the dApp's part is proved already and bound for pricing, the
 *    wallet's part mock-proved (proofs of the real size) and bound. A proof-erased or unbound merge prices it lower.
 *    Binding draws randomness, and an intent's binding is sometimes a byte shorter: each part is priced at the longest
 *    of several bindings, which the finished whole's does not exceed. When the carried Dust covers the fee of the
 *    dApp's part alone, no chain is taken and no intent is added, as midnight-wallet adds none.
 * 5. **Seal**: the wallet's part proved with its own circuits, merged with the dApp's, bound; with no part of the
 *    wallet's, the dApp's transaction bound as it is. The seal checks what the node checks: the finished whole's fee
 *    without margin, with every balance (`unpaid`). The margin is priced into the fee and not checked again.
 * 6. **NIGHT a registration lets pay**: a Dust registration in the dApp's transaction that allows a fee payment lets
 *    the Dust its NIGHT inputs would have generated pay part of the fee. The check before the transaction goes back
 *    (`checkHandBack`) is given those inputs' creation times from this wallet's unshielded sync, so the ledger counts
 *    that Dust as the node does; NIGHT of another key cannot be given, and a registration with an allowance that
 *    names another key is refused at the draft.
 */

import type {
  DustLocalState,
  DustParameters,
  FinalizedTransaction,
  LedgerParameters,
  PreBinding,
  Proof,
  ProvingProvider,
  SignatureEnabled,
  SignatureVerifyingKey,
  Transaction,
  UnprovenTransaction,
  UtxoSpend,
} from "@midnightntwrk/ledger-v9";

import type { WalletKeys } from "../keys.js";
import { toHex } from "../lib/bytes.js";
import type { Ledger } from "../platform/types.js";
import { outputKey, type UnshieldedOutput } from "../sync/unshielded.js";
import { chainNullifier, DustTooLow, dustFeeIntent, FEE_BLOCKS_MARGIN, type FeeChain, type FeeShare, overTheDismissLimit } from "./dust.js";
import type { Hold, Holds } from "./holds.js";
import { blankStateHolding, type CreatedOutput, ledgerSeconds } from "./ledger-state.js";
import { checkWellFormed } from "./prove.js";
import { INTENT_TTL_MS } from "./transfer.js";

/** A dApp's transaction as it comes to be balanced: proved, unbound. */
export type ProvenTransaction = Transaction<SignatureEnabled, Proof, PreBinding>;

/** Why a balance cannot be made, with the DApp Connector's error code. */
export class BalanceRefusal extends Error {
  override readonly name = "BalanceRefusal";
  constructor(
    readonly code: "InvalidRequest" | "InsufficientFunds" | "InternalError",
    message: string,
  ) {
    super(message);
  }
}

/**
 * Specks a transaction already carries toward its fee: its Dust spends and its registrations' allowances, read as
 * midnight-wallet `c553042` reads them (`Transacting.ts` `feeImbalance` and `computeBalancingRecipe`): the Dust entry of
 * `imbalances(0, fee)` for the transaction's own `fee`, with that fee added back.
 */
export function carriedDust(tx: ProvenTransaction, fee: bigint): bigint {
  const [, imbalance] = [...tx.imbalances(0, fee).entries()].find(([token]) => token.tag === "dust") ?? [];
  return (imbalance ?? 0n) + fee;
}

/** What `allowances` reads of a transaction: each intent's guaranteed unshielded inputs and Dust registrations. */
interface Registering {
  readonly intents:
    | ReadonlyMap<
        number,
        {
          readonly guaranteedUnshieldedOffer: { readonly inputs: readonly UtxoSpend[] } | undefined;
          readonly dustActions:
            | { readonly ctime: Date; readonly registrations: readonly { readonly nightKey: SignatureVerifyingKey; readonly allowFeePayment: bigint }[] }
            | undefined;
        }
      >
    | undefined;
}

/**
 * A Dust registration that allows a fee payment, and the inputs whose Dust the ledger lets pay it
 * (`generationless_fee_availability`): the NIGHT inputs of its intent's guaranteed unshielded offer that its key owns.
 */
interface Allowance {
  readonly segment: number;
  readonly key: SignatureVerifyingKey;
  /** Specks. */
  readonly allowance: bigint;
  readonly inputs: readonly UtxoSpend[];
  /** The time its intent's Dust actions declare: the end of the time the inputs' Dust is counted over. */
  readonly ctime: Date;
}

const sameKey = (a: SignatureVerifyingKey, b: SignatureVerifyingKey): boolean => a.tag === b.tag && a.value.toLowerCase() === b.value.toLowerCase();

/** Whether `key` is this wallet's Night key (`WalletKeys.unshieldedVerifyingKey`, a BIP-340 key in hex). */
const isOwnKey = (key: SignatureVerifyingKey, own: string | undefined): boolean => own !== undefined && sameKey(key, { tag: "schnorr", value: own });

/** The registrations of `tx` that allow a fee payment, in segment order. */
function allowances(ledger: Ledger, tx: Registering): Allowance[] {
  const NIGHT = ledger.nativeToken().raw;
  const out: Allowance[] = [];
  for (const [segment, intent] of [...(tx.intents ?? [])].sort(([a], [b]) => a - b)) {
    const inputs = intent.guaranteedUnshieldedOffer?.inputs ?? [];
    const actions = intent.dustActions;
    for (const registration of actions?.registrations ?? []) {
      if (registration.allowFeePayment <= 0n) continue;
      const key = registration.nightKey;
      out.push({ segment, key, allowance: registration.allowFeePayment, inputs: inputs.filter((i) => i.type === NIGHT && sameKey(i.owner, key)), ctime: actions!.ctime });
    }
  }
  return out;
}

/**
 * The NIGHT inputs of `tx` that a Dust registration of this wallet's key (`nightKey`) lets pay a fee, each with the time
 * of the block that made it, from this wallet's unshielded rows (`outputs`, as its sync keeps them): the rows that hold
 * the input unspent, of NIGHT and of its value, with a block time, and not generating Dust. An input the rows do not
 * hold so counts 0 in the check, as in a blank state; so does one that generates Dust (`registeredForDustGeneration`),
 * as on chain, where the ledger leaves inputs in its generation index out.
 */
export function registeredNight(ledger: Ledger, tx: Registering, nightKey: string | undefined, outputs: readonly UnshieldedOutput[]): CreatedOutput[] {
  const madeAt = madeTimes(ledger, outputs);
  const out: CreatedOutput[] = [];
  for (const { key, inputs } of allowances(ledger, tx)) {
    if (!isOwnKey(key, nightKey)) continue;
    for (const input of inputs) {
      const made = madeAt(input);
      if (made === undefined) continue;
      out.push({
        utxo: { value: input.value, owner: ledger.addressFromKey(input.owner), type: input.type, intentHash: input.intentHash, outputNo: input.outputNo },
        // The block time as the server gives it, to the millisecond; the ledger keeps whole seconds, rounded down
        // (`ledgerSeconds`, Math.floor of the milliseconds over 1000).
        ctime: new Date(made),
      });
    }
  }
  return out;
}

/**
 * The time, in milliseconds, of the block that made a NIGHT input, from the rows (`registeredNight`'s choice); undefined
 * for an input they do not hold unspent, of NIGHT and of its value, with a block time, and not generating Dust.
 */
function madeTimes(ledger: Ledger, outputs: readonly UnshieldedOutput[]): (input: UtxoSpend) => number | undefined {
  const NIGHT = ledger.nativeToken().raw;
  const keyOf = (o: { readonly intentHash: string; readonly outputNo: number }) => outputKey({ intentHash: o.intentHash.toLowerCase(), outputNo: o.outputNo });
  const rows = new Map(outputs.map((o) => [keyOf(o), o]));
  return (input) => {
    const row = rows.get(keyOf(input));
    const made = row?.blockTime === null || row?.blockTime === undefined ? Number.NaN : Date.parse(row.blockTime);
    if (row === undefined || row.tokenType.toLowerCase() !== NIGHT || row.value !== input.value || row.spentHeight !== null || row.registeredForDustGeneration === true || !Number.isFinite(made)) return undefined;
    return made;
  };
}

/** The ledger's `u128`: its arithmetic saturates at this. */
const U128_MAX = (1n << 128n) - 1n;
const saturated = (value: bigint): bigint => (value > U128_MAX ? U128_MAX : value);

/**
 * The first Dust registration of this wallet's key (`nightKey`) whose fee allowance is more than its NIGHT has generated,
 * with that figure, as the ledger counts it (`generationless_fee_availability`, `midnight-ledger-v9` 1.0.2
 * `dust.rs:1308-1347`) on the state the check before the hand-back builds from the rows (`registeredNight`): for each
 * NIGHT input of its intent's guaranteed offer that its key owns, `value × night_dust_ratio` at most, and
 * `(tend − tstart) × value × generation_decay_rate`, the times in whole seconds (`tend` its Dust actions', `tstart` the
 * input's block, rounded down), `tend − tstart` 0 when negative; 0 for an input the rows do not give; summed, every
 * product and sum saturating as the ledger's `u128`. Undefined when every such registration's NIGHT covers it. Its
 * Dust actions' time must be a valid Date (`draftBalance` refuses a later one first).
 */
export function allowanceShortfall(
  ledger: Ledger,
  tx: Registering,
  nightKey: string | undefined,
  outputs: readonly UnshieldedOutput[],
  parameters: Pick<DustParameters, "nightDustRatio" | "generationDecayRate">,
): { readonly segment: number; readonly allowance: bigint; readonly generated: bigint } | undefined {
  const madeAt = madeTimes(ledger, outputs);
  for (const { segment, key, allowance, inputs, ctime } of allowances(ledger, tx)) {
    if (!isOwnKey(key, nightKey)) continue;
    const tend = ledgerSeconds(ctime);
    let generated = 0n;
    for (const input of inputs) {
      const made = madeAt(input);
      if (made === undefined) continue;
      const full = saturated(input.value * parameters.nightDustRatio);
      const rate = saturated(input.value * parameters.generationDecayRate);
      const dt = tend - ledgerSeconds(new Date(made));
      const unchecked = saturated((dt < 0n ? 0n : dt) * rate);
      generated = saturated(generated + (unchecked < full ? unchecked : full));
    }
    if (generated < allowance) return { segment, allowance, generated };
  }
  return undefined;
}

/**
 * The NIGHT inputs of a dApp's transaction, given as its bytes, that a Dust registration of this wallet's key
 * (`nightKey`) lets pay a fee; none when the bytes are not a proven, unbound transaction, or when a registration with an
 * allowance names another key (the draft refuses both).
 */
export function ownRegisteredInputs(ledger: Ledger, bytes: Uint8Array, nightKey: string | undefined): UtxoSpend[] {
  let tx: ProvenTransaction;
  try {
    tx = ledger.Transaction.deserialize("signature", "proof", "pre-binding", bytes);
  } catch {
    return [];
  }
  const all = allowances(ledger, tx);
  return all.some((a) => !isOwnKey(a.key, nightKey)) ? [] : all.flatMap((a) => a.inputs);
}

/**
 * Where a finished transaction does not pay what the node checks (`Transaction::well_formed` with the default
 * strictness): its fee without margin (`fees(parameters, true)`) and, with it, every token's balance in every segment
 * not below 0 (`balancing_check`). Undefined when it pays. The verifier keys a call reads are priced at the default size,
 * as the contracts' states are not held.
 */
export function unpaid(tx: FinalizedTransaction, parameters: LedgerParameters): string | undefined {
  const fee = tx.fees(parameters, true);
  for (const segment of [0, ...usedSegments(tx)]) {
    for (const [token, amount] of tx.imbalances(segment, fee)) {
      if (amount >= 0n) continue;
      if (token.tag === "dust" && segment === 0) return `the Dust the finished transaction pays, ${fee + amount} specks, is below its fee without margin, ${fee}`;
      return `the finished transaction overspends the ${token.tag} token${token.tag === "dust" ? "" : ` ${token.raw}`} by ${-amount} in segment ${segment}`;
    }
  }
  return undefined;
}

/** The intents' segments run from 1 to 65535; 0 is the guaranteed section's. */
const LAST_SEGMENT = 65_535;

/** Bindings drawn of each part when pricing, and of the whole when sealing. */
const BINDING_DRAWS = 8;

/** The longest of `BINDING_DRAWS` draws. */
function longest<T extends { serialize(): Uint8Array }>(draw: () => T): T {
  let best = draw();
  let size = best.serialize().length;
  for (let i = 1; i < BINDING_DRAWS; i++) {
    const next = draw();
    const length = next.serialize().length;
    if (length > size) [best, size] = [next, length];
  }
  return best;
}

/** One dust is 10^15 specks. */
const SPECKS_PER_DUST = 10n ** 15n;

/** Specks as DUST, every digit kept: "0.606991240276776". */
export function dustText(specks: bigint): string {
  const whole = specks / SPECKS_PER_DUST;
  const fraction = (specks % SPECKS_PER_DUST).toString().padStart(15, "0").replace(/0+$/, "");
  return fraction === "" ? whole.toString() : `${whole}.${fraction}`;
}

/** The bytes as a proved, unbound ledger 9 transaction of `network`; `InvalidRequest` for anything else. */
export function readProven(ledger: Ledger, network: string, bytes: Uint8Array): ProvenTransaction {
  let tx: ProvenTransaction;
  try {
    tx = ledger.Transaction.deserialize("signature", "proof", "pre-binding", bytes);
  } catch (error) {
    throw new BalanceRefusal("InvalidRequest", `the transaction is not a proven, unbound ledger 9 transaction: ${(error as Error).message}`);
  }
  if (tx.intents === undefined) throw new BalanceRefusal("InvalidRequest", "the transaction is not a standard transaction: there is nothing to balance");
  try {
    // A merge refuses two networks, naming both.
    ledger.Transaction.fromParts(network).eraseProofs().merge(tx.eraseProofs());
  } catch (error) {
    const found = /found '([^']*)'/.exec((error as Error).message)?.[1];
    if (found !== undefined) throw new BalanceRefusal("InvalidRequest", `the transaction is for the network ${found}, and the wallet is set to ${network}`);
    throw new BalanceRefusal("InvalidRequest", `the transaction cannot be balanced: ${(error as Error).message}`);
  }
  return tx;
}

export interface ContractCallSummary {
  readonly address: string;
  /** The entry point's name, or its bytes as hex when it is not text. */
  readonly entryPoint: string;
}

/** What a transaction does to contracts, in segment order. */
export interface Contents {
  readonly deploys: readonly { readonly address: string }[];
  readonly calls: readonly ContractCallSummary[];
  readonly maintenanceUpdates: number;
}

export function contentsOf(ledger: Ledger, tx: ProvenTransaction): Contents {
  const deploys: { address: string }[] = [];
  const calls: ContractCallSummary[] = [];
  let maintenanceUpdates = 0;
  for (const segment of usedSegments(tx)) {
    for (const action of tx.intents?.get(segment)?.actions ?? []) {
      if (action instanceof ledger.ContractDeploy) deploys.push({ address: action.address });
      else if (action instanceof ledger.MaintenanceUpdate) maintenanceUpdates++;
      else calls.push({ address: action.address, entryPoint: typeof action.entryPoint === "string" ? action.entryPoint : toHex(action.entryPoint) });
    }
  }
  return { deploys, calls, maintenanceUpdates };
}

/** The segments a transaction uses: its intents' and its fallible Zswap offers', ascending. */
export function usedSegments(tx: { readonly intents: ReadonlyMap<number, unknown> | undefined; readonly fallibleOffer: ReadonlyMap<number, unknown> | undefined }): number[] {
  return [...new Set([...(tx.intents?.keys() ?? []), ...(tx.fallibleOffer?.keys() ?? [])])].sort((a, b) => a - b);
}

/** The lowest segment from 1 up that the transaction does not use. */
export function freeSegment(tx: ProvenTransaction | UnprovenTransaction): number {
  const used = new Set(usedSegments(tx));
  for (let segment = 1; segment <= LAST_SEGMENT; segment++) if (!used.has(segment)) return segment;
  throw new BalanceRefusal("InvalidRequest", "the transaction uses every segment: no intent can be added to pay its fee");
}

/** A token a segment of the transaction owes (`amount` below zero) or leaves over (above zero). */
export interface TokenImbalance {
  readonly segment: number;
  readonly kind: "shielded" | "unshielded";
  /** 64 hex digits. */
  readonly type: string;
  readonly amount: bigint;
}

/** Every token imbalance but Dust's, which the fee settles, for segment 0 and each segment the transaction uses. */
export function tokenImbalances(tx: ProvenTransaction): TokenImbalance[] {
  const out: TokenImbalance[] = [];
  for (const segment of [0, ...usedSegments(tx)]) {
    for (const [token, amount] of tx.imbalances(segment)) {
      if (token.tag === "dust" || amount === 0n) continue;
      out.push({ segment, kind: token.tag, type: token.raw, amount });
    }
  }
  return out;
}

const imbalanceText = (i: TokenImbalance): string =>
  `${i.amount < 0n ? `owes ${-i.amount}` : `leaves over ${i.amount}`} of the ${i.kind} token ${i.type} in segment ${i.segment}`;

/** A drafted balance as the approval shows it: public values only, under the id that finishes or drops it. */
export interface BalanceReview {
  readonly id: string;
  /** Specks. */
  readonly fee: string;
  /** Specks of the fee the Dust the transaction carries pays; this wallet pays the rest. */
  readonly carried: string;
  /** The segment of the fee's intent; none when the Dust the transaction carries pays the whole fee. */
  readonly segment: number | undefined;
  /** The addresses of the contracts deployed. */
  readonly deploys: readonly string[];
  readonly calls: readonly ContractCallSummary[];
}

/**
 * A transaction ready for the approval: what it does, and its fee's intent, priced and not proved; no intent when the
 * Dust the transaction carries pays the whole fee.
 */
export interface BalanceDraft {
  readonly dapp: ProvenTransaction;
  readonly contents: Contents;
  /** The segment of the fee's intent; none without one. */
  readonly segment: number | undefined;
  /** Specks: the fee of the finished whole, with margin. */
  readonly fee: bigint;
  /**
   * Specks of `fee` the Dust the dApp's transaction carries pays: all it carries, or `fee` when it carries more. The
   * chains' shares pay the rest.
   */
  readonly carried: bigint;
  readonly passes: number;
  /** The chains whose last coins pay, in the order taken, each with what its spend pays; none without an intent. */
  readonly shares: readonly FeeShare<FeeChain>[];
  readonly balancing: UnprovenTransaction | undefined;
  readonly parameters: LedgerParameters;
  /**
   * Milliseconds since 1970 until which the chain takes the Dust spends: their declared time plus the grace period.
   * None without an intent.
   */
  readonly goodUntil: number | undefined;
}

export interface DraftInput {
  readonly network: string;
  readonly bytes: Uint8Array;
  /** The chains that can pay now, in ascending generation index (`feeChains`), those held already left out. */
  readonly chains: readonly FeeChain[];
  /** The one-use Dust local state of a chain's last coin, with its paths. */
  readonly localFor: (from: FeeChain) => DustLocalState;
  readonly parameters: LedgerParameters;
  readonly graceSeconds: bigint;
  /** The fee intent's time to live. */
  readonly ttl: Date;
  readonly now: Date;
  /**
   * Why this wallet's Dust cannot pay a fee now (no Dust key, no Dust sync): raised only when the fee takes a chain, so
   * a transaction whose own Dust pays its fee needs none of it.
   */
  readonly unavailable?: BalanceRefusal;
  /** This wallet's unshielded rows, as the check before the hand-back takes them: what its registered NIGHT generated. */
  readonly outputs: readonly UnshieldedOutput[];
}

/** Time kept in hand between the draft and the block that takes it: the approval, the proof and the submission. */
const GRACE_IN_HAND_MS = 60_000;

/** Reads, checks and prices a dApp's transaction; throws a `BalanceRefusal` for every reason it cannot be balanced. */
export function draftBalance(ledger: Ledger, keys: WalletKeys, input: DraftInput): BalanceDraft {
  const dapp = readProven(ledger, input.network, input.bytes);
  const contents = contentsOf(ledger, dapp);
  if (contents.maintenanceUpdates > 0) throw new BalanceRefusal("InvalidRequest", "maintenance updates are not implemented by the Umbra web client yet");
  const tokens = tokenImbalances(dapp);
  if (tokens.length > 0) {
    throw new BalanceRefusal("InvalidRequest", `balancing token inputs and outputs is not implemented by the Umbra web client yet: the transaction ${tokens.map(imbalanceText).join("; ")}`);
  }
  // The check before the hand-back counts the Dust a registration's NIGHT would have generated only at the creation
  // times this wallet's unshielded sync gives: NIGHT of another key has none, and a registration with an allowance that
  // names another key is refused before anything is held, with NIGHT inputs of that key or none (the ledger then counts
  // 0 Dust for it, so it never passes).
  const foreign = allowances(ledger, dapp).find((a) => !isOwnKey(a.key, keys.unshieldedVerifyingKey));
  if (foreign !== undefined) {
    throw new BalanceRefusal(
      "InvalidRequest",
      `this transaction registers NIGHT this wallet does not hold for a fee allowance: its Dust registration in segment ${foreign.segment} lets ${foreign.allowance} specks of the fee be paid from the NIGHT of the key ${foreign.key.value}, which is not this wallet's`,
    );
  }
  // A registration of this wallet's key whose allowance is more than its NIGHT generated is refused as the check before
  // the hand-back refuses it (Decision 10), counted as the ledger counts it, before anything is held, proved or approved.
  // Its Dust actions' time must be one a Date holds: a later one is after every block, and the chain refuses it.
  const late = allowances(ledger, dapp).find((a) => !Number.isFinite(a.ctime.getTime()));
  if (late !== undefined) throw new BalanceRefusal("InvalidRequest", `this transaction's Dust actions in segment ${late.segment} give a time after every block: the chain refuses them`);
  const short = allowanceShortfall(ledger, dapp, keys.unshieldedVerifyingKey, input.outputs, input.parameters.dust);
  if (short !== undefined) {
    throw new BalanceRefusal(
      "InvalidRequest",
      `this transaction's fee allowance is more than its NIGHT has generated: its Dust registration in segment ${short.segment} lets ${short.allowance} specks of the fee be paid, and the NIGHT of this wallet it counts has generated ${short.generated}`,
    );
  }
  // The chains whose coin the dApp's transaction already spends (it may spend this wallet's Dust) are not taken again:
  // a second spend of the coin would publish its nullifier twice (Decision 6).
  const spent = new Set([...(dapp.intents?.values() ?? [])].flatMap((intent) => (intent.dustActions?.spends ?? []).map((spend) => spend.oldNullifier)));
  const chains = spent.size === 0 ? input.chains : input.chains.filter((c) => !spent.has(chainNullifier(ledger, keys, c.chain) ?? -1n));
  const bound = longest(() => dapp.bind());
  const price = (balancing: UnprovenTransaction | undefined): bigint =>
    (balancing === undefined ? bound : bound.merge(longest(() => balancing.mockProve()))).feesWithMargin(input.parameters, FEE_BLOCKS_MARGIN);
  const baseFee = price(undefined);
  // The Dust the dApp's transaction carries counts toward the fee on every pass. The choice takes a chain exactly when
  // it does not cover the fee of the dApp's part alone (`selectDustInputs`' first deficit is above 0).
  const existing = carriedDust(dapp, baseFee);
  const takesChains = existing < baseFee;
  let goodUntil: number | undefined;
  let segment: number | undefined;
  if (takesChains) {
    if (input.unavailable !== undefined) throw input.unavailable;
    if (keys.dust === undefined) throw new BalanceRefusal("InternalError", "the wallet was opened from a Zswap seed: it has no Dust key to pay a fee");
    const first = chains[0];
    if (first === undefined) {
      throw new BalanceRefusal("InsufficientFunds", "no Dust coin of this wallet can pay a fee now: it holds none, or each pays a transaction already handed out");
    }
    // Every chain's paths are of one height: its block time is the spends' declared time.
    goodUntil = first.ctime.getTime() + Number(input.graceSeconds) * 1000;
    if (input.now.getTime() > goodUntil - GRACE_IN_HAND_MS) {
      throw new BalanceRefusal("InternalError", `the Dust paths are of ${first.ctime.toISOString()}, too old for the chain to take a spend dated then: sync again`);
    }
    segment = freeSegment(dapp);
  }
  let paid;
  try {
    paid = dustFeeIntent(ledger, keys, {
      network: input.network,
      chains,
      localFor: input.localFor,
      ttl: input.ttl,
      // With the fee covered no intent is made, and no segment is taken.
      segment: segment ?? 1,
      price,
      existingDust: existing,
    });
  } catch (error) {
    if (error instanceof DustTooLow) throw new BalanceRefusal("InsufficientFunds", `the Dust coins of this wallet do not hold the fee: ${error.message}`);
    throw error;
  }
  // The node refuses a whole that takes longer to dismiss than its size allows (Decision 13): checked on the whole the
  // fee was priced on, the dApp's part at its longest binding merged with the chosen intent mock-proved (proofs of the
  // real size), or alone with none, before anything is held, approved or proved. Its time to dismiss is the same for
  // every binding and the longest is allowed the most, so a whole refused here is refused for any the seal could draw.
  const balancing = paid.balancing;
  let over: ReturnType<typeof overTheDismissLimit>;
  try {
    over = overTheDismissLimit(balancing === undefined ? bound : bound.merge(longest(() => balancing.mockProve())), input.parameters);
  } catch (error) {
    throw new BalanceRefusal("InternalError", `the fee cannot be computed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (over !== undefined) {
    throw new BalanceRefusal("InvalidRequest", `this transaction would take ${over.took} to dismiss, more than the ${over.allowed} the ledger allows for its size`);
  }
  // With the fee covered: no intent, no share, no segment, no time limit of this wallet's Dust.
  const carried = existing < paid.fee ? existing : paid.fee;
  return { dapp, contents, segment, fee: paid.fee, carried, passes: paid.passes, shares: paid.shares, balancing: paid.balancing, parameters: input.parameters, goodUntil };
}

/**
 * The wallet's part proved with `provider`, merged with the dApp's, bound: a binding whose whole pays what the node
 * checks (`unpaid`: its fee without margin, with every balance), drawn again when one does not. The fee was priced with
 * margin (`draftBalance`); the margin is not checked here, as the node does not check it. With no part of the wallet's
 * (the Dust the dApp's transaction carries pays the whole fee), the dApp's transaction bound as it is, under the same
 * check, and no prover is needed.
 */
export async function sealBalance(ledger: Ledger, draft: BalanceDraft, provider: ProvingProvider | undefined): Promise<FinalizedTransaction> {
  let merged = draft.dapp;
  if (draft.balancing !== undefined) {
    if (provider === undefined) throw new BalanceRefusal("InternalError", "the fee's intent has no prover to prove it");
    merged = draft.dapp.merge(await draft.balancing.prove(provider, ledger.CostModel.initialCostModel()));
  }
  let short: string | undefined;
  for (let draw = 0; draw < BINDING_DRAWS; draw++) {
    const sealed = merged.bind();
    short = unpaid(sealed, draft.parameters);
    if (short === undefined) return sealed;
  }
  throw new BalanceRefusal("InternalError", short!);
}

/**
 * The check before a balanced transaction goes back to the dApp: the wallet SDK's (`checkWellFormed`), contract proofs
 * left to the chain, against a blank state that holds the NIGHT this wallet's Dust registrations in it let pay a fee,
 * each at the creation time this wallet's unshielded sync gives (`registeredNight`, from `outputs`). The ledger then
 * counts the Dust that NIGHT would have generated toward each allowance, as the node does against its UTXO set, and
 * refuses `InsufficientDustForRegistrationFee` when it falls short. An allowance naming another key was refused at the draft.
 */
export async function checkHandBack(
  ledger: Ledger,
  tx: FinalizedTransaction,
  args: { readonly network: string; readonly parameters: LedgerParameters; readonly now: Date; readonly nightKey: string | undefined; readonly outputs: readonly UnshieldedOutput[] },
): Promise<void> {
  const held = registeredNight(ledger, tx, args.nightKey, args.outputs);
  const state = held.length === 0 ? undefined : await blankStateHolding(ledger, args.network, args.parameters, held);
  checkWellFormed(ledger, tx, args.network, args.parameters, args.now, { contractProofs: false, ...(state === undefined ? {} : { state }) });
}

/** Milliseconds since 1970 when the transaction's first intent expires: after it the chain cannot take it. */
export function earliestTtl(tx: { readonly intents: ReadonlyMap<number, { readonly ttl: Date }> | undefined }): number {
  return Math.min(...[...(tx.intents?.values() ?? [])].map((intent) => intent.ttl.getTime()));
}

/** What a wallet balances from: its keys, network and Dust as of its last sync. */
export interface BalanceSource {
  readonly ledger: Ledger;
  readonly keys: WalletKeys;
  readonly network: string;
  /** The chains that can pay now, in ascending generation index (`feeChains`), those in `held` left out. */
  chains(held: ReadonlySet<number>): FeeChain[];
  localFor(from: FeeChain): DustLocalState;
  readonly parameters: LedgerParameters;
  readonly graceSeconds: bigint;
  /** Why this wallet's Dust cannot pay a fee now, raised only when the fee takes a chain (`DraftInput.unavailable`). */
  readonly unavailable?: BalanceRefusal;
  /** This wallet's unshielded rows, as the check before the hand-back takes them (`DraftInput.outputs`). */
  readonly outputs: readonly UnshieldedOutput[];
}

/** What a balance holds: each Dust chain whose last coin pays its fee, with that coin's nonce. */
const heldChains = (draft: BalanceDraft): Hold["chains"] => draft.shares.map((s) => ({ index: s.coin.chain.index, nonce: s.coin.chain.last.nonce }));

/** A balance whose fee the chains pay part of holds them; one the Dust its transaction carries pays holds nothing. */
const holdsChains = (draft: BalanceDraft): draft is BalanceDraft & { readonly goodUntil: number } => draft.shares.length > 0 && draft.goodUntil !== undefined;

/**
 * The balances a wallet drafted and the transactions it returned: a draft holds its Dust chains from the moment it is
 * priced, so a second balance drafted before the first is approved pays with other chains, or finds none. A draft whose
 * fee the Dust its transaction carries pays holds no chain.
 */
export class Balances {
  readonly #drafts = new Map<string, BalanceDraft>();
  #count = 0;

  constructor(readonly holds: Holds) {}

  /** Drafts a balance (`draftBalance`) with chains no other transaction holds, and holds those it takes. */
  draft(source: BalanceSource, bytes: Uint8Array, now: Date): BalanceReview {
    const draft = draftBalance(source.ledger, source.keys, {
      network: source.network,
      bytes,
      chains: source.chains(this.holds.chains()),
      localFor: (from) => source.localFor(from),
      parameters: source.parameters,
      graceSeconds: source.graceSeconds,
      ttl: new Date(now.getTime() + INTENT_TTL_MS),
      now,
      ...(source.unavailable === undefined ? {} : { unavailable: source.unavailable }),
      outputs: source.outputs,
    });
    const id = `balance ${++this.#count}`;
    this.#drafts.set(id, draft);
    if (holdsChains(draft)) this.holds.add(id, { chains: heldChains(draft), positions: [], until: draft.goodUntil });
    return {
      id,
      fee: draft.fee.toString(),
      carried: draft.carried.toString(),
      segment: draft.segment,
      deploys: draft.contents.deploys.map((d) => d.address),
      calls: draft.contents.calls.map((c) => ({ ...c })),
    };
  }

  /** Whether a drafted balance has a part of the wallet's to prove: not when the Dust its transaction carries pays the whole fee. */
  proves(id: string): boolean {
    return this.#drafts.get(id)?.balancing !== undefined;
  }

  /**
   * Seals a drafted balance (`sealBalance`) and runs `check` on it with the ledger parameters it was priced under. The returned transaction holds its Dust chains until
   * it is seen on chain or can no longer be taken; a failure lets them go. `provider` may be left out when nothing is proved (`proves`).
   */
  async finish(
    ledger: Ledger,
    id: string,
    provider: ProvingProvider | undefined,
    check: (sealed: FinalizedTransaction, parameters: LedgerParameters) => void | Promise<void> = () => undefined,
  ): Promise<FinalizedTransaction> {
    const draft = this.#drafts.get(id);
    if (draft === undefined || (holdsChains(draft) && !this.holds.has(id))) {
      this.#drafts.delete(id);
      throw new BalanceRefusal("InternalError", "the balance is no longer held: the wallet let its Dust go (its time passed, or the connection ended); ask again");
    }
    this.#drafts.delete(id);
    try {
      const sealed = await sealBalance(ledger, draft, provider);
      await check(sealed, draft.parameters);
      if (holdsChains(draft)) this.holds.add(id, { chains: heldChains(draft), positions: [], until: Math.min(draft.goodUntil, earliestTtl(sealed)) });
      return sealed;
    } catch (error) {
      this.holds.release(id);
      throw error;
    }
  }

  /** Drops a drafted balance: its Dust chains are free again. */
  drop(id: string): void {
    this.#drafts.delete(id);
    this.holds.release(id);
  }

  /** Drops every draft and lets go of everything held. */
  releaseAll(): void {
    this.#drafts.clear();
    this.holds.releaseAll();
  }
}
