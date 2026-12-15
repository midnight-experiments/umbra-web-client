/**
 * Balancing a dApp's transaction: a contract deploy or call that the dApp built and proved, unbound, which the wallet
 * pays the fee of, binds and hands back unsubmitted.
 *
 * 1. **Read**: the bytes as a ledger 9 `Transaction<SignatureEnabled, Proof, PreBinding>` of the wallet's network.
 * 2. **What it does**: its deploys and calls, for the approval; a maintenance update is refused.
 * 3. **Tokens**: each segment's imbalances without fees. A token owed or left over, shielded or unshielded, is refused:
 *    only the Dust fee is paid. Adding the wallet's inputs and change for such a token belongs here, before the fee,
 *    whose price depends on them.
 * 4. **Fee**: one Dust spend in an intent of its own at the lowest segment the transaction leaves free (a deploy holds
 *    segment 1, a call a random one from 2 up), its fee raised until it covers the fee with margin of the finished
 *    whole. It is priced before the wallet proves, on the finished whole's size: the dApp's part is proved already and
 *    bound for pricing, the wallet's part mock-proved (proofs of the real size) and bound. A proof-erased or unbound
 *    merge prices it lower. Binding draws randomness, and an intent's binding is sometimes a byte shorter: each part is
 *    priced at the longest of several bindings, which the finished whole's does not exceed.
 * 5. **Seal**: the wallet's part proved with its own circuits, merged with the dApp's, bound.
 */

import type { DustLocalState, FinalizedTransaction, LedgerParameters, PreBinding, Proof, ProvingProvider, SignatureEnabled, Transaction, UnprovenTransaction } from "@midnightntwrk/ledger-v9";

import type { WalletKeys } from "../keys.js";
import { toHex } from "../lib/bytes.js";
import type { Ledger } from "../platform/types.js";
import { DustTooLow, dustFeeIntent, FEE_BLOCKS_MARGIN, type FeeChain } from "./dust.js";
import type { Holds } from "./holds.js";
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
export function usedSegments(tx: ProvenTransaction | UnprovenTransaction): number[] {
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
  /** The segment of the fee's intent. */
  readonly segment: number;
  /** The addresses of the contracts deployed. */
  readonly deploys: readonly string[];
  readonly calls: readonly ContractCallSummary[];
}

/** A transaction ready for the approval: what it does, and its fee's intent, priced and not proved. */
export interface BalanceDraft {
  readonly dapp: ProvenTransaction;
  readonly contents: Contents;
  /** The segment of the fee's intent. */
  readonly segment: number;
  /** Specks. */
  readonly fee: bigint;
  readonly rounds: number;
  readonly from: FeeChain;
  readonly balancing: UnprovenTransaction;
  readonly parameters: LedgerParameters;
  /** Milliseconds since 1970 until which the chain takes the Dust spend: its declared time plus the grace period. */
  readonly goodUntil: number;
}

export interface DraftInput {
  readonly network: string;
  readonly bytes: Uint8Array;
  /** The chains that can pay now, the most valuable first, those held already left out. */
  readonly chains: readonly FeeChain[];
  /** The one-use Dust local state of a chain's last coin, with its paths. */
  readonly localFor: (from: FeeChain) => DustLocalState;
  readonly parameters: LedgerParameters;
  readonly graceSeconds: bigint;
  /** The fee intent's time to live. */
  readonly ttl: Date;
  readonly now: Date;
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
  if (keys.dust === undefined) throw new BalanceRefusal("InternalError", "the wallet was opened from a Zswap seed: it has no Dust key to pay a fee");
  const from = input.chains[0];
  if (from === undefined) {
    throw new BalanceRefusal("InsufficientFunds", "no Dust coin of this wallet can pay a fee now: each is waiting for a sync to read its paths, or pays a transaction already handed out");
  }
  const goodUntil = from.ctime.getTime() + Number(input.graceSeconds) * 1000;
  if (input.now.getTime() > goodUntil - GRACE_IN_HAND_MS) {
    throw new BalanceRefusal("InternalError", `the Dust paths are of ${from.ctime.toISOString()}, too old for the chain to take a spend dated then: sync again`);
  }
  const segment = freeSegment(dapp);
  const bound = longest(() => dapp.bind());
  let paid;
  try {
    paid = dustFeeIntent(ledger, keys, {
      network: input.network,
      local: input.localFor(from),
      from,
      ttl: input.ttl,
      segment,
      price: (balancing) => bound.merge(longest(() => balancing.mockProve())).feesWithMargin(input.parameters, FEE_BLOCKS_MARGIN),
    });
  } catch (error) {
    if (error instanceof DustTooLow) throw new BalanceRefusal("InsufficientFunds", `no Dust coin of this wallet holds the fee: ${error.message}`);
    throw error;
  }
  return { dapp, contents, segment, fee: paid.fee, rounds: paid.rounds, from, balancing: paid.balancing, parameters: input.parameters, goodUntil };
}

/**
 * The wallet's part proved with `provider`, merged with the dApp's, bound: a binding whose whole the fee covers with
 * margin, drawn again when one is not.
 */
export async function sealBalance(ledger: Ledger, draft: BalanceDraft, provider: ProvingProvider): Promise<FinalizedTransaction> {
  const proved = await draft.balancing.prove(provider, ledger.CostModel.initialCostModel());
  const merged = draft.dapp.merge(proved);
  let needed = 0n;
  for (let draw = 0; draw < BINDING_DRAWS; draw++) {
    const sealed = merged.bind();
    needed = sealed.feesWithMargin(draft.parameters, FEE_BLOCKS_MARGIN);
    if (draft.fee >= needed) return sealed;
  }
  throw new BalanceRefusal("InternalError", `the fee paid, ${draft.fee} specks, is below the finished transaction's ${needed}`);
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
  /** The chains that can pay now, the most valuable first, those in `held` left out. */
  chains(held: ReadonlySet<number>): FeeChain[];
  localFor(from: FeeChain): DustLocalState;
  readonly parameters: LedgerParameters;
  readonly graceSeconds: bigint;
}

/**
 * The balances a wallet drafted and the transactions it returned: a draft holds its Dust chain from the moment it is
 * priced, so a second balance drafted before the first is approved pays with another chain, or finds none.
 */
export class Balances {
  readonly #drafts = new Map<string, BalanceDraft>();
  #count = 0;

  constructor(readonly holds: Holds) {}

  /** Drafts a balance (`draftBalance`) with a chain no other transaction holds, and holds that chain. */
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
    });
    const id = `balance ${++this.#count}`;
    this.#drafts.set(id, draft);
    this.holds.add(id, { chain: { index: draft.from.chain.index, nonce: draft.from.chain.last.nonce }, positions: [], until: draft.goodUntil });
    return { id, fee: draft.fee.toString(), segment: draft.segment, deploys: draft.contents.deploys.map((d) => d.address), calls: draft.contents.calls.map((c) => ({ ...c })) };
  }

  /**
   * Seals a drafted balance (`sealBalance`) and runs `check` on it with the ledger parameters it was priced under. The returned transaction holds its Dust chain until
   * it is seen on chain or can no longer be taken; a failure lets the chain go.
   */
  async finish(ledger: Ledger, id: string, provider: ProvingProvider, check: (sealed: FinalizedTransaction, parameters: LedgerParameters) => void = () => undefined): Promise<FinalizedTransaction> {
    const draft = this.#drafts.get(id);
    if (draft === undefined || !this.holds.has(id)) {
      this.#drafts.delete(id);
      throw new BalanceRefusal("InternalError", "the balance is no longer held: the wallet let its Dust go (its time passed, or the connection ended); ask again");
    }
    this.#drafts.delete(id);
    try {
      const sealed = await sealBalance(ledger, draft, provider);
      check(sealed, draft.parameters);
      this.holds.add(id, { chain: { index: draft.from.chain.index, nonce: draft.from.chain.last.nonce }, positions: [], until: Math.min(draft.goodUntil, earliestTtl(sealed)) });
      return sealed;
    } catch (error) {
      this.holds.release(id);
      throw error;
    }
  }

  /** Drops a drafted balance: its Dust chain is free again. */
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
