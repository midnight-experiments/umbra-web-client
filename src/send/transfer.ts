/**
 * A transfer from what the wallet's last sync holds, shielded or unshielded, in three steps. A page shows the first
 * one's figures while the second runs, and puts a confirmation before the third:
 *
 * 1. **Draft** (`draftTransfer`): for a shielded transfer the coins and their paths, the payment and the change
 *    (`./shielded.ts`); for an unshielded one the outputs spent, the payment and the change in an intent's unshielded
 *    offer, signed with the wallet's unshielded key (`./unshielded.ts`). Then the fee from a Dust coin (`./dust.ts`).
 *    Local work of a fraction of a second, after which what the transfer spends and costs is known.
 * 2. **Checks** (the draft's `finish`): for a shielded transfer the root compared with the node's own, when a node is
 *    given (an unshielded one states no root); the proofs (an unshielded transfer has one, its Dust spend's), made
 *    by the prover in the page (`../prove/`) or, when one is set, at a proof server, and the binding; then the wallet
 *    SDK's check (`./prove.ts`); the node's verdict on the finished transaction. Nothing is sent to the chain, and
 *    the private-sync server receives no request.
 * 3. **Submit** (`submitPrepared`): the finished transaction goes to the node, which is followed to finality
 *    (`./node.ts`). This spends the coins and cannot be undone.
 *
 * Each step has a state (`TransferStep`), and a draft can be cancelled: it stops before its next step. A proof under
 * way in the page is ended with its prover; one at a proof server ends on its own, and its result is dropped. A node
 * that does not answer a step within 20 seconds fails it (`withNode`).
 *
 * What each party sees: with the prover in the page, nobody sees the coins' secrets; a proof server is given them (it
 *   must be the user's own); the node, the finished transaction, as every node will; the private-sync server, nothing
 *   at the time of the transfer.
 */

import type { FinalizedTransaction } from "@midnightntwrk/ledger-v9";

import type { WalletKeys } from "../keys.js";
import { equalBytes, fromHex } from "../lib/bytes.js";

/** A height as the page writes one: "3,678,310". */
const height = (n: number): string => n.toLocaleString("en-US");
import type { Platform } from "../platform/types.js";
import type { DustWallet } from "../sync/dust.js";
import type { ShieldedWallet } from "../sync/shielded.js";
import { dustLocalState, feeChains } from "./dust.js";
import { payFeeWithDust } from "./dust.js";
import { genesisHash, nodeVerdict, type Submission, submitTransaction, withNode, WouldRefuse, zswapRootAt } from "./node.js";
import { checkWellFormed, type ProofCall, proofServer, proveAndBind } from "./prove.js";
import { chooseCoins, decodeShieldedAddress, shieldedTransfer, spendable } from "./shielded.js";
import { outputKey, type UnshieldedWallet } from "../sync/unshielded.js";
import { chooseOutputs, decodeUnshieldedAddress, FEE_SEGMENT, signUnshielded, unshieldedTransfer } from "./unshielded.js";

/** How long the transfer's intent stays valid. */
export const INTENT_TTL_MS = 30 * 60 * 1000;

export interface TransferRequest {
  /** What is sent: shielded coins (the default) or unshielded outputs. */
  readonly kind?: "shielded" | "unshielded";
  /** The token type, 64 hex digits. */
  readonly type: string;
  /** Base units. */
  readonly amount: bigint;
  /** The recipient's address: a shielded one for a shielded transfer, an unshielded one for an unshielded transfer. */
  readonly to: string;
}

export interface TransferSettings {
  readonly network: string;
  /** The proof server's base URL; without one the transfer is proved by the prover in the page (`Platform.prover`). */
  readonly prover?: string;
  /** The node's WebSocket URL; without one the transfer can be prepared and checked, not submitted. */
  readonly node?: string;
  /** Coins (by position) and Dust chains (by generation index) that transactions handed out hold: left out. */
  readonly held?: { readonly positions: ReadonlySet<number>; readonly chains: ReadonlySet<number> };
}

/**
 * A step of a transfer, for the page: `waiting` (named, not started), `running`, `done`, `failed`, or `cancelled` (the
 * transfer was cancelled before it started). `ms` is its time once it ended.
 */
export interface TransferStep {
  readonly step: string;
  readonly state: "waiting" | "running" | "done" | "failed" | "cancelled";
  readonly ms: number;
  readonly note: string;
}

/** Thrown by a transfer's next step once it was cancelled: nothing was submitted. */
export class TransferCancelled extends Error {
  override readonly name = "TransferCancelled";
  constructor() {
    super("the transfer was cancelled");
  }
}

/** A failure whose message is already the whole text for the user. */
export class TransferFailure extends Error {
  override readonly name = "TransferFailure";
}

/**
 * What to say of a transfer that ended before its submission, from the step that failed: a whole sentence, with what
 * was and was not done.
 */
export function failureText(steps: readonly TransferStep[], error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  if (error instanceof TransferFailure) return reason;
  if (error instanceof TransferCancelled) return "Cancelled: nothing was submitted, and no coin is marked spent.";
  if (error instanceof WouldRefuse) return `The node would refuse the transaction (${error.verdict}). Nothing was submitted, and no coin is marked spent.`;
  switch (steps.findLast((s) => s.state === "failed")?.step) {
    case "Sync":
      return `The sync before the transfer failed: ${reason}. Nothing was submitted.`;
    case "Root against the node":
      return `The root could not be checked against the node: ${reason}. Nothing was proved or submitted.`;
    case "Proofs":
    case "Check":
      return `The proof failed: ${reason}. Nothing was submitted, and no coin is marked spent.`;
    case "Node's verdict":
      return `The node's verdict could not be read: ${reason}. Nothing was submitted.`;
    default:
      return `The transfer could not be built: ${reason}. Nothing was submitted.`;
  }
}

/** What a transfer is, in public values only: its figures from the draft, the rest once the checks have run. */
export interface TransferReview {
  /** The checks after the draft: running, passed (the transfer can be submitted) or failed (`problem` says why). */
  readonly checks: "running" | "passed" | "failed";
  readonly problem: string | null;
  /** The finished transaction's hash; null until it is proven. */
  readonly hash: string | null;
  readonly kind: "shielded" | "unshielded";
  readonly type: string;
  readonly amount: string;
  readonly to: string;
  /** The coins a shielded transfer spends; none for an unshielded one. */
  readonly inputs: readonly { readonly position: number; readonly value: string }[];
  /** The outputs an unshielded transfer spends; none for a shielded one. */
  readonly outputs: readonly { readonly intentHash: string; readonly outputNo: number; readonly value: string }[];
  readonly change: string | null;
  /** The height whose Zswap root the inputs state; for an unshielded transfer, the height its outputs are synced to. */
  readonly rootHeight: number;
  /** Specks. */
  readonly fee: string;
  /** The Dust chain that pays, by its generation index, and the height and time its spend is dated at. */
  readonly feeChain: number;
  readonly dustHeight: number;
  readonly dustTime: string;
  /**
   * Until when the chain takes the transfer: the Dust spend's declared time plus the grace period, and for an
   * unshielded transfer no later than its intent's own expiry.
   */
  readonly goodUntil: string;
  /** The finished transaction's size; null until it is proven. */
  readonly bytes: number | null;
  readonly proofs: readonly ProofCall[];
  readonly steps: readonly TransferStep[];
  /** Whether the root was compared with the node's own. */
  readonly rootChecked: boolean;
  /** Whether the node, asked without submitting, would take the transaction. */
  readonly nodeAccepts: boolean;
}

export interface PreparedTransfer {
  readonly review: TransferReview;
  readonly hash: string;
  /** The finished transaction, serialized: what submission sends. */
  readonly bytes: Uint8Array;
  /** The coins, the unshielded outputs (by `outputKey`) and the chain it spends, to mark once it is sent. */
  readonly positions: readonly number[];
  readonly outputs: readonly string[];
  readonly chainIndex: number;
}

/** Told at every change of a step: the steps so far, in order. */
type OnStep = (steps: readonly TransferStep[]) => void;

/** A transfer whose figures are known and whose checks have not run. */
export interface TransferDraft {
  /** The figures, with `checks: "running"`. */
  readonly review: TransferReview;
  /**
   * Runs the checks and gives the transfer ready to submit; throws the first check's refusal (`WouldRefuse` for the
   * node's verdict), or `TransferCancelled`. Called once.
   */
  readonly finish: (onStep?: OnStep) => Promise<PreparedTransfer>;
  /** Stops the checks before their next step; the one under way ends on its own. */
  readonly cancel: () => void;
}

export async function draftTransfer(
  platform: Platform,
  keys: WalletKeys,
  shielded: ShieldedWallet,
  dust: DustWallet | undefined,
  settings: TransferSettings,
  request: TransferRequest,
  /** The ledger parameters in force, serialized, hex: the core's parameters route, as the last sync read it. */
  ledgerParameters: string,
  onStep?: OnStep,
  /** The wallet's unshielded half: what an unshielded transfer spends from. */
  unshielded?: UnshieldedWallet,
): Promise<TransferDraft> {
  const { ledger, kernel } = platform;
  const steps: TransferStep[] = [];
  let report = onStep;
  let cancelled = false;
  /** Writes a step's new state over its waiting or running entry, or after the last one, and tells of it. */
  const put = (entry: TransferStep): void => {
    const at = steps.findIndex((s) => s.step === entry.step && (s.state === "waiting" || s.state === "running"));
    if (at < 0) steps.push(entry);
    else steps[at] = entry;
    report?.(steps);
  };
  /** The steps named and not started are not listed once the transfer ended before them. */
  const dropWaiting = (): void => {
    for (let i = steps.length - 1; i >= 0; i--) if (steps[i]!.state === "waiting") steps.splice(i, 1);
  };
  const step = async <T>(name: string, body: () => T | Promise<T>, note: (value: T) => string): Promise<T> => {
    if (cancelled) {
      put({ step: name, state: "cancelled", ms: 0, note: "" });
      dropWaiting();
      report?.(steps);
      throw new TransferCancelled();
    }
    put({ step: name, state: "running", ms: 0, note: "" });
    const started = platform.now();
    try {
      const value = await body();
      put({ step: name, state: "done", ms: platform.now() - started, note: note(value) });
      return value;
    } catch (error) {
      dropWaiting();
      // A step that ended because the transfer was cancelled under it (a proof stopped with its prover) is cancelled.
      put({ step: name, state: cancelled ? "cancelled" : "failed", ms: platform.now() - started, note: "" });
      throw cancelled ? new TransferCancelled() : error;
    }
  };
  if (dust === undefined) throw new Error("the wallet has no Dust key: it cannot pay a fee");
  const manifest = shielded.state.manifest;
  const dustManifest = dust.state.manifest;
  if (manifest === null || dustManifest === null) throw new Error("the wallet has not synced yet");

  const kind = request.kind ?? "shielded";
  const ttl = new Date(Date.now() + INTENT_TTL_MS);

  // A shielded transfer: the coins, their paths, the payment and the change.
  const transfer =
    kind !== "shielded"
      ? undefined
      : await step(
          "Coins and paths",
          () => {
            const recipient = decodeShieldedAddress(request.to, settings.network);
            const coins = chooseCoins(spendable(shielded, request.type, settings.held?.positions), request.amount);
            return shieldedTransfer(ledger, kernel, keys, shielded, { coins, recipient, amount: request.amount });
          },
          (t) => `${t.inputs.length} coin${t.inputs.length === 1 ? "" : "s"} spent against the root of height ${height(t.rootHeight)}; ${t.change === null ? "no change" : "change back to this wallet"}`,
        );

  // An unshielded transfer: the outputs spent, the payment and the change in one intent, signed before the fee is
  // priced (the signatures are part of what the fee pays for).
  const plain =
    kind !== "unshielded"
      ? undefined
      : await step(
          "Outputs and signature",
          () => {
            if (unshielded === undefined) throw new Error("the wallet has no unshielded key: it was opened from a Zswap seed");
            if (unshielded.state.height === null) throw new Error(unshielded.served === false ? "the server does not serve unshielded tokens (mod-unshielded)" : "the wallet's unshielded outputs are not synced yet");
            const recipient = decodeUnshieldedAddress(request.to, settings.network);
            const outputs = chooseOutputs(unshielded.spendable(request.type), request.amount);
            const built = unshieldedTransfer(ledger, keys, { outputs, recipient, amount: request.amount, ttl });
            const signed = signUnshielded(ledger, keys, ledger.Transaction.fromParts(settings.network, undefined, undefined, built.intent));
            return { ...built, signed, syncedHeight: unshielded.state.height };
          },
          (t) => `${t.inputs.length} output${t.inputs.length === 1 ? "" : "s"} spent, each signed with the unshielded key; ${t.change === null ? "no change" : "change back to this wallet"}`,
        );
  const base = plain?.signed ?? ledger.Transaction.fromParts(settings.network, transfer!.offer);

  // The fee, from the most valuable Dust coin that can pay now.
  const paid = await step(
    "Fee in Dust",
    () => {
      const from = feeChains(ledger, keys, dust, settings.held?.chains)[0];
      if (from === undefined) throw new Error("no Dust coin of this wallet can pay a fee now: each is waiting for a sync to read its paths, or pays a transfer already sent");
      const grace = Number(dustManifest.parameters!.dustGracePeriodSeconds) * 1000;
      const goodUntil = from.ctime.getTime() + grace;
      // A minute in hand for the proofs and the block.
      if (Date.now() > goodUntil - 60_000) throw new Error(`the Dust paths are of ${from.ctime.toISOString()}, too old for the chain to take a spend dated then: sync again`);
      const local = dustLocalState(ledger, keys, dust, from.chain);
      const parameters = ledger.LedgerParameters.deserialize(fromHex(ledgerParameters.replace(/^0x/, "")));
      // The unshielded offer's intent holds segment 1: the Dust intent of its fee goes in a segment of its own.
      return { from, goodUntil, parameters, ...payFeeWithDust(ledger, keys, { network: settings.network, base, local, from, ttl, parameters, ...(plain === undefined ? {} : { segment: FEE_SEGMENT }) }) };
    },
    (p) => `${(Number(p.fee / 10n ** 9n) / 1e6).toFixed(6)} DUST from chain ${p.from.chain.index}, dated ${p.from.ctime.toISOString().slice(11, 19)} UTC (height ${height(p.from.height)})`,
  );

  const change = plain !== undefined ? plain.change : (transfer!.change?.value ?? null);
  const figures = {
    kind,
    type: plain?.type ?? transfer!.type,
    amount: request.amount.toString(),
    to: request.to.trim(),
    inputs: (transfer?.inputs ?? []).map((i) => ({ position: i.position, value: i.value.toString() })),
    outputs: (plain?.inputs ?? []).map((i) => ({ intentHash: i.intentHash, outputNo: i.outputNo, value: i.value.toString() })),
    change: change === null ? null : change.toString(),
    rootHeight: plain?.syncedHeight ?? transfer!.rootHeight,
    fee: paid.fee.toString(),
    feeChain: paid.from.chain.index,
    dustHeight: paid.from.height,
    dustTime: paid.from.ctime.toISOString(),
    // An unshielded transfer's intent expires on its own: the chain takes it until the earlier of the two.
    goodUntil: new Date(plain === undefined ? paid.goodUntil : Math.min(paid.goodUntil, ttl.getTime())).toISOString(),
  };

  const finish = async (onCheck?: OnStep): Promise<PreparedTransfer> => {
    report = onCheck;
    // Every check is named before the first runs.
    const checks = settings.node === undefined ? ["Proofs", "Check"] : [...(transfer === undefined ? [] : ["Root against the node"]), "Proofs", "Check", "Node's verdict"];
    for (const name of checks) steps.push({ step: name, state: "waiting", ms: 0, note: "" });
    report?.(steps);
    // The node's own root after the block the paths lead to: a second view of the chain. An unshielded transfer states
    // no root: the node's verdict below says whether its outputs are in the node's unspent set.
    let rootChecked = false;
    if (settings.node !== undefined && transfer !== undefined) {
      const nodeUrl = settings.node;
      rootChecked = await step(
        "Root against the node",
        () =>
          withNode(platform.openSocket, nodeUrl, async (node) => {
            const genesis = await genesisHash(node);
            if (genesis !== manifest.genesis) throw new Error(`the node's chain (genesis ${genesis.slice(0, 16)}…) is not the wallet's (${manifest.genesis.slice(0, 16)}…)`);
            const root = await zswapRootAt(node, manifest.height);
            if (root === null) throw new Error(`the node has no block at height ${manifest.height} yet`);
            if (!equalBytes(root, fromHex(transfer.root, 32))) throw new Error(`the node's Zswap root after height ${manifest.height} is not the one the wallet's paths lead to`);
            return true;
          }),
        () => `the node's Zswap root after height ${height(manifest.height)} is the wallet's`,
      );
    }

    // The proofs, the binding and the check.
    const proofs: ProofCall[] = [];
    const inPage = settings.prover === undefined ? platform.prover : undefined;
    const finished: FinalizedTransaction = await step(
      "Proofs",
      () => {
        if (settings.prover !== undefined) return proveAndBind(ledger, proofServer(ledger, platform.fetch, settings.prover, platform.now, proofs), paid.transaction);
        if (inPage === undefined) throw new Error("no prover: this platform has none of its own, and no proof server is set");
        // The step's note counts the proofs as they are made: one takes from 5 to 25 seconds.
        return proveAndBind(
          ledger,
          inPage.provider(proofs, (made, asked) => {
            if (!cancelled) put({ step: "Proofs", state: "running", ms: 0, note: `${made} of ${asked} proofs made` });
          }),
          paid.transaction,
        );
      },
      () =>
        `${proofs.length} proof${proofs.length === 1 ? "" : "s"} (${proofs.map((p) => p.circuit.replace(/^midnight\//, "")).join(", ")}), ${
          inPage === undefined ? "at the proof server" : `in this page with ${inPage.threads} thread${inPage.threads === 1 ? "" : "s"}`
        }, then bound`,
    );
    await step(
      "Check",
      () => checkWellFormed(ledger, finished, settings.network, paid.parameters, new Date()),
      () => `well-formed: balanced, within limits, proofs${plain === undefined ? "" : " and signatures"} verified`,
    );
    const bytes = finished.serialize();

    // The node's verdict on the finished transaction, against the chain's newest state; nothing is submitted.
    let nodeAccepts = false;
    if (settings.node !== undefined) {
      const nodeUrl = settings.node;
      nodeAccepts = await step(
        "Node's verdict",
        () =>
          withNode(platform.openSocket, nodeUrl, async (node) => {
            const refusal = await nodeVerdict(node, bytes);
            if (refusal !== undefined) throw new WouldRefuse(refusal);
            return true;
          }),
        () => "the node would take it now (asked without submitting)",
      );
    }
    // Cancelled during the last check: its result is dropped like any other's.
    if (cancelled) throw new TransferCancelled();
    const hash = finished.transactionHash();
    return {
      review: { ...figures, checks: "passed", problem: null, hash, bytes: bytes.length, proofs, steps, rootChecked, nodeAccepts },
      hash,
      bytes,
      positions: (transfer?.inputs ?? []).map((i) => i.position),
      outputs: (plain?.inputs ?? []).map(outputKey),
      chainIndex: paid.from.chain.index,
    };
  };
  const cancel = (): void => {
    cancelled = true;
    // A proof under way in the page ends now, with its prover.
    if (settings.prover === undefined) platform.prover?.stop("the transfer was cancelled");
  };
  return { review: { ...figures, checks: "running", problem: null, hash: null, bytes: null, proofs: [], steps, rootChecked: false, nodeAccepts: false }, finish, cancel };
}

/** Whether the chain still takes a transfer's Dust spend at `now`: its declared time plus the grace period has not passed. */
export function stillGood(goodUntil: string, now: number): boolean {
  return now <= Date.parse(goodUntil);
}

/**
 * Submits a prepared transfer to the node and follows it to finality. The node has 20 seconds for its first status
 * (`withNode`); after that it takes as long as it takes.
 */
export async function submitPrepared(platform: Platform, settings: TransferSettings, prepared: PreparedTransfer, onStatus?: (status: string) => void): Promise<Submission> {
  if (settings.node === undefined) throw new Error("no node is set to submit to");
  if (!stillGood(prepared.review.goodUntil, Date.now())) throw new Error("the transfer's Dust spend is too old for the chain to take: prepare it again");
  return withNode(platform.openSocket, settings.node, (node, answered) =>
    submitTransaction(node, prepared.bytes, {
      now: platform.now,
      onStatus: (status) => {
        answered();
        onStatus?.(status);
      },
    }),
  );
}
