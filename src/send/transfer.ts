/**
 * A shielded transfer from what the wallet's last sync holds, in two steps a page puts a confirmation between:
 *
 * 1. **Prepare** (`prepareTransfer`): the coins and their paths, the payment and the change (`./shielded.ts`); the fee
 *    from a Dust coin (`./dust.ts`); the root compared with the node's own, when a node is given; the proofs and the
 *    binding at the proof server, then the wallet SDK's check (`./prove.ts`). Nothing is sent to the chain, and the
 *    private-sync server receives no request.
 * 2. **Submit** (`submitPrepared`): the finished transaction goes to the node, which is followed to finality
 *    (`./node.ts`). This spends the coins and cannot be undone.
 *
 * What each party sees: the proof server, the coins' secrets (it must be the user's own); the node, the finished
 *   transaction, as every node will; the private-sync server, nothing at the time of the transfer.
 */

import type { FinalizedTransaction } from "@midnightntwrk/ledger-v9";

import type { WalletKeys } from "../keys.js";
import { equalBytes, fromHex } from "../lib/bytes.js";
import type { Platform } from "../platform/types.js";
import type { DustWallet } from "../sync/dust.js";
import type { ShieldedWallet } from "../sync/shielded.js";
import { dustLocalState, feeChains } from "./dust.js";
import { payFeeWithDust } from "./dust.js";
import { genesisHash, NodeConnection, nodeVerdict, type Submission, submitTransaction, zswapRootAt } from "./node.js";
import { checkWellFormed, type ProofCall, proofServer, proveAndBind } from "./prove.js";
import { chooseCoins, decodeShieldedAddress, shieldedTransfer, spendable } from "./shielded.js";

/** How long the transfer's intent stays valid. */
const INTENT_TTL_MS = 30 * 60 * 1000;

export interface TransferRequest {
  /** The token type, 64 hex digits. */
  readonly type: string;
  /** Base units. */
  readonly amount: bigint;
  /** The recipient's shielded address. */
  readonly to: string;
}

export interface TransferSettings {
  readonly network: string;
  /** The proof server's base URL. */
  readonly prover: string;
  /** The node's WebSocket URL; without one the transfer can be prepared and checked, not submitted. */
  readonly node?: string;
}

/** A step of a transfer, for the page. */
export interface TransferStep {
  readonly step: string;
  readonly ms: number;
  readonly note: string;
}

/** What a prepared transfer is, in public values only. */
export interface TransferReview {
  readonly hash: string;
  readonly type: string;
  readonly amount: string;
  readonly to: string;
  readonly inputs: readonly { readonly position: number; readonly value: string }[];
  readonly change: string | null;
  /** The height whose Zswap root the inputs state. */
  readonly rootHeight: number;
  /** Specks. */
  readonly fee: string;
  /** The Dust chain that pays, by its generation index, and the height and time its spend is dated at. */
  readonly feeChain: number;
  readonly dustHeight: number;
  readonly dustTime: string;
  /** Until when the chain takes the Dust spend: its declared time plus the grace period. */
  readonly goodUntil: string;
  readonly bytes: number;
  readonly proofs: readonly ProofCall[];
  readonly steps: readonly TransferStep[];
  /** Whether the root was compared with the node's own. */
  readonly rootChecked: boolean;
  /** Whether the node, asked without submitting, would take the transaction. */
  readonly nodeAccepts: boolean;
}

export interface PreparedTransfer {
  readonly review: TransferReview;
  /** The finished transaction, serialized: what submission sends. */
  readonly bytes: Uint8Array;
  /** The coins and the chain it spends, to mark once it is sent. */
  readonly positions: readonly number[];
  readonly chainIndex: number;
}

export async function prepareTransfer(
  platform: Platform,
  keys: WalletKeys,
  shielded: ShieldedWallet,
  dust: DustWallet | undefined,
  settings: TransferSettings,
  request: TransferRequest,
  /** The ledger parameters in force, serialized, hex: the core's parameters route, as the last sync read it. */
  ledgerParameters: string,
  onStep?: (steps: readonly TransferStep[], current: string) => void,
): Promise<PreparedTransfer> {
  const { ledger, kernel } = platform;
  const steps: TransferStep[] = [];
  const step = async <T>(name: string, body: () => T | Promise<T>, note: (value: T) => string): Promise<T> => {
    onStep?.(steps, name);
    const started = platform.now();
    const value = await body();
    steps.push({ step: name, ms: platform.now() - started, note: note(value) });
    onStep?.(steps, "");
    return value;
  };
  if (dust === undefined) throw new Error("the wallet has no Dust key: it cannot pay a fee");
  const manifest = shielded.state.manifest;
  const dustManifest = dust.state.manifest;
  if (manifest === null || dustManifest === null) throw new Error("the wallet has not synced yet");

  // The coins, their paths, the payment and the change.
  const transfer = await step(
    "Coins and paths",
    () => {
      const recipient = decodeShieldedAddress(request.to, settings.network);
      const coins = chooseCoins(spendable(shielded, request.type), request.amount);
      return shieldedTransfer(ledger, kernel, keys, shielded, { coins, recipient, amount: request.amount });
    },
    (t) => `${t.inputs.length} coin${t.inputs.length === 1 ? "" : "s"} spent against the root of height ${t.rootHeight}; ${t.change === null ? "no change" : "change back to this wallet"}`,
  );
  const base = ledger.Transaction.fromParts(settings.network, transfer.offer);

  // The fee, from the most valuable Dust coin that can pay now.
  const paid = await step(
    "Fee in Dust",
    () => {
      const from = feeChains(ledger, keys, dust)[0];
      if (from === undefined) throw new Error("no Dust coin of this wallet can pay a fee now: each is waiting for a sync to read its paths, or pays a transfer already sent");
      const grace = Number(dustManifest.parameters!.dustGracePeriodSeconds) * 1000;
      const goodUntil = from.ctime.getTime() + grace;
      // A minute in hand for the proofs and the block.
      if (Date.now() > goodUntil - 60_000) throw new Error(`the Dust paths are of ${from.ctime.toISOString()}, too old for the chain to take a spend dated then: sync again`);
      const local = dustLocalState(ledger, keys, dust, from.chain);
      const parameters = ledger.LedgerParameters.deserialize(fromHex(ledgerParameters.replace(/^0x/, "")));
      const ttl = new Date(Date.now() + INTENT_TTL_MS);
      return { from, goodUntil, parameters, ...payFeeWithDust(ledger, keys, { network: settings.network, base, local, from, ttl, parameters }) };
    },
    (p) => `${p.fee} specks from chain ${p.from.chain.index}, dated ${p.from.ctime.toISOString()} (height ${p.from.height}); settled in ${p.rounds} round${p.rounds === 1 ? "" : "s"}`,
  );

  // The node's own root after the block the paths lead to: a second view of the chain.
  let rootChecked = false;
  if (settings.node !== undefined) {
    const nodeUrl = settings.node;
    rootChecked = await step(
      "Root against the node",
      async () => {
        const node = await NodeConnection.open(platform.openSocket, nodeUrl);
        try {
          const genesis = await genesisHash(node);
          if (genesis !== manifest.genesis) throw new Error(`the node's chain (genesis ${genesis.slice(0, 16)}…) is not the wallet's (${manifest.genesis.slice(0, 16)}…)`);
          const root = await zswapRootAt(node, manifest.height);
          if (root === null) throw new Error(`the node has no block at height ${manifest.height} yet`);
          if (!equalBytes(root, fromHex(transfer.root, 32))) throw new Error(`the node's Zswap root after height ${manifest.height} is not the one the wallet's paths lead to`);
          return true;
        } finally {
          node.close();
        }
      },
      () => `the node's Zswap root after height ${manifest.height} is the wallet's`,
    );
  }

  // The proofs, the binding and the check.
  const proofs: ProofCall[] = [];
  const finished: FinalizedTransaction = await step(
    "Proofs",
    () => proveAndBind(ledger, proofServer(ledger, platform.fetch, settings.prover, platform.now, proofs), paid.transaction),
    () => `${proofs.length} proof${proofs.length === 1 ? "" : "s"} (${proofs.map((p) => p.circuit.replace(/^midnight\//, "")).join(", ")}), then bound`,
  );
  await step(
    "Check",
    () => checkWellFormed(ledger, finished, settings.network, paid.parameters, new Date()),
    () => "well-formed: balanced, within limits, proofs verified",
  );
  const bytes = finished.serialize();

  // The node's verdict on the finished transaction, against the chain's newest state; nothing is submitted.
  let nodeAccepts = false;
  if (settings.node !== undefined) {
    const nodeUrl = settings.node;
    nodeAccepts = await step(
      "Node's verdict",
      async () => {
        const node = await NodeConnection.open(platform.openSocket, nodeUrl);
        try {
          const refusal = await nodeVerdict(node, bytes);
          if (refusal !== undefined) throw new Error(`the node would refuse the transaction (${refusal})`);
          return true;
        } finally {
          node.close();
        }
      },
      () => "the node would take it now (asked without submitting)",
    );
  }
  return {
    review: {
      hash: finished.transactionHash(),
      type: transfer.type,
      amount: request.amount.toString(),
      to: request.to.trim(),
      inputs: transfer.inputs.map((i) => ({ position: i.position, value: i.value.toString() })),
      change: transfer.change === null ? null : transfer.change.value.toString(),
      rootHeight: transfer.rootHeight,
      fee: paid.fee.toString(),
      feeChain: paid.from.chain.index,
      dustHeight: paid.from.height,
      dustTime: paid.from.ctime.toISOString(),
      goodUntil: new Date(paid.goodUntil).toISOString(),
      bytes: bytes.length,
      proofs,
      steps,
      rootChecked,
      nodeAccepts,
    },
    bytes,
    positions: transfer.inputs.map((i) => i.position),
    chainIndex: paid.from.chain.index,
  };
}

/** Submits a prepared transfer to the node and follows it to finality. */
export async function submitPrepared(platform: Platform, settings: TransferSettings, prepared: PreparedTransfer, onStatus?: (status: string) => void): Promise<Submission> {
  if (settings.node === undefined) throw new Error("no node is set to submit to");
  if (Date.now() > Date.parse(prepared.review.goodUntil)) throw new Error("the transfer's Dust spend is too old for the chain to take: prepare it again");
  const node = await NodeConnection.open(platform.openSocket, settings.node);
  try {
    return await submitTransaction(node, prepared.bytes, { now: platform.now, ...(onStatus === undefined ? {} : { onStatus }) });
  } finally {
    node.close();
  }
}
