/// <reference lib="webworker" />
/**
 * The wallet in a Web Worker: the page sends it the server's address and the mnemonic once, in memory, and then asks
 * for syncs and views. The mnemonic and the keys never leave this worker, and nothing of them is stored.
 */

import type { PhaseCost } from "./net/meter.js";
import { browserPlatform } from "./platform/browser.js";
import type { Platform } from "./platform/types.js";
import type { TransferReview, TransferStep } from "./send/transfer.js";
import { type OnSendStep, type ScanMeasurement, type SyncReport, Wallet, type WalletOptions, type WalletView } from "./wallet.js";

export type Request =
  | { readonly method: "open"; readonly server: string; readonly secret: string; readonly options: WalletOptions; readonly persist: boolean; readonly scanner?: "auto" | "cpu" | "webgpu" }
  /** Moves the open wallet to another server or other options, with the keys it holds: no mnemonic is typed again. */
  | { readonly method: "configure"; readonly server: string; readonly options: WalletOptions; readonly persist: boolean; readonly scanner?: "auto" | "cpu" | "webgpu" }
  /** The ports of the page's scan workers, sent once before the first `open`. */
  | { readonly method: "scan-ports"; readonly ports: readonly MessagePort[] }
  | { readonly method: "sync" }
  /** The incremental update: the files' missing bytes, the scan, and the private reads only for what it found. */
  | { readonly method: "update" }
  | { readonly method: "history" }
  | { readonly method: "measure-scan" }
  | { readonly method: "view" }
  | { readonly method: "follow" }
  | { readonly method: "unfollow" }
  /**
   * Starts a transfer's review; nothing reaches the chain. `amount` is in base units. The answer carries the figures
   * (coins, change, fee); the checks (root, proofs, node's verdict) then run on their own and end in `send-checked`.
   */
  | { readonly method: "prepare-send"; readonly type: string; readonly amount: string; readonly to: string }
  /**
   * Submits the prepared transfer to the node: this spends the coins. One whose Dust spend's time has passed since
   * its review is built and checked again first (`send-steps` follows it).
   */
  | { readonly method: "submit-send" }
  /** Drops the transfer under review; its checks stop before their next step. A submission that started goes on. */
  | { readonly method: "cancel-send" }
  | { readonly method: "close" }
  /**
   * Drops what the wallet stored for the server in use; with `everywhere`, for every server it was synced from. The
   * wallet stays open with its keys.
   */
  | { readonly method: "forget"; readonly everywhere?: boolean };

export interface State {
  readonly view: WalletView;
  readonly reports: readonly SyncReport[];
  /** The last full sync, the last incremental sync and the last update, kept apart from `reports`; null for none. */
  readonly lastFull: SyncReport | null;
  readonly lastIncremental: SyncReport | null;
  readonly lastUpdate: SyncReport | null;
  readonly synced: boolean;
  readonly scanner: string;
  readonly scanMeasurements: readonly ScanMeasurement[];
}

export type Reply =
  | { readonly id: number; readonly state?: State; readonly error?: string }
  /** Sent once, when the worker's modules are loaded and it takes requests. */
  | { readonly event: "ready" }
  | { readonly event: "phases"; readonly phases: readonly PhaseCost[] }
  /**
   * A transfer under review or being sent: its steps, each with its state, and one note a build after the first.
   * With the state when the review's figures changed (a build after an expired root).
   */
  | { readonly event: "send-steps"; readonly steps: readonly TransferStep[]; readonly notes: readonly string[]; readonly state?: State }
  /** A transfer being submitted: what the node last reported. */
  | { readonly event: "send-status"; readonly status: string }
  /** The checks of the transfer under review ended, passed or failed: the state holds the review. */
  | { readonly event: "send-checked"; readonly state: State }
  | { readonly event: "change"; readonly state: State };

let platform: Platform | undefined;
let persisted = false;
let scannerChoice = "auto";
let scanPorts: readonly MessagePort[] = [];
let wallet: Wallet | undefined;
const post = (reply: Reply): void => (self as unknown as Worker).postMessage(reply);

const state = (): State => {
  if (wallet === undefined) throw new Error("no wallet is open");
  return { view: wallet.view(), reports: wallet.reports, lastFull: wallet.lastFull ?? null, lastIncremental: wallet.lastIncremental ?? null, lastUpdate: wallet.lastUpdate ?? null, synced: wallet.synced, scanner: wallet.platform.scannerName, scanMeasurements: wallet.scanMeasurements };
};

/** Posts a transfer's steps as they change, with the state when its review is another one than at the last step. */
function sendProgress(opened: Wallet): OnSendStep {
  let last: TransferReview | null | undefined;
  return (progress) => {
    const review = opened.reviewed;
    const changed = last !== undefined && last !== null && review !== null && review !== last;
    last = review;
    post({ event: "send-steps", steps: progress.steps.map((s) => ({ ...s })), notes: [...progress.notes], ...(changed && wallet === opened ? { state: state() } : {}) });
  };
}

async function handle(request: Request): Promise<State | undefined> {
  switch (request.method) {
    case "scan-ports":
      scanPorts = request.ports;
      return undefined;
    case "open": {
      wallet?.close();
      const scanner = request.scanner ?? "auto";
      if (platform === undefined || persisted !== request.persist || scannerChoice !== scanner) platform = await browserPlatform({ persist: request.persist, scanPorts, scanner });
      persisted = request.persist;
      scannerChoice = scanner;
      wallet = await Wallet.open(platform, request.server, request.secret, request.options);
      return state();
    }
    case "configure": {
      if (wallet === undefined) throw new Error("no wallet is open");
      const scanner = request.scanner ?? "auto";
      const keys = wallet.keys;
      wallet.stopFollowing();
      if (platform === undefined || persisted !== request.persist || scannerChoice !== scanner) platform = await browserPlatform({ persist: request.persist, scanPorts, scanner });
      persisted = request.persist;
      scannerChoice = scanner;
      wallet = await Wallet.withKeys(platform, request.server, keys, request.options);
      return state();
    }
    case "sync":
      await wallet!.sync((phases) => post({ event: "phases", phases: phases.map((p) => ({ ...p })) }));
      return state();
    case "update":
      await wallet!.update({}, (phases) => post({ event: "phases", phases: phases.map((p) => ({ ...p })) }));
      return state();
    case "history":
      await wallet!.readSpendPlaces();
      return state();
    case "measure-scan":
      await wallet!.measureScan();
      return state();
    case "view":
      return state();
    case "follow":
      wallet!.follow(() => post({ event: "change", state: state() }));
      return state();
    case "unfollow":
      wallet!.stopFollowing();
      return state();
    case "prepare-send": {
      const opened = wallet!;
      const onStep = sendProgress(opened);
      await opened.reviewSend({ type: request.type, amount: BigInt(request.amount), to: request.to }, onStep);
      // The checks go on after this answer; a failed one is in the review, so this promise does not reject.
      void opened.checkSend(onStep).then(() => {
        if (wallet === opened) post({ event: "send-checked", state: state() });
      });
      return state();
    }
    case "submit-send":
      await wallet!.submitSend((status) => post({ event: "send-status", status }), sendProgress(wallet!));
      return state();
    case "cancel-send":
      wallet!.cancelSend();
      return state();
    case "forget":
      await wallet!.forget(request.everywhere === true);
      return state();
    case "close":
      wallet?.close();
      wallet = undefined;
      return undefined;
  }
}

self.onmessage = (event: MessageEvent<{ id: number; request: Request }>) => {
  const { id, request } = event.data;
  handle(request).then(
    (result) => post({ id, ...(result === undefined ? {} : { state: result }) }),
    (error: unknown) => post({ id, error: error instanceof Error ? error.message : String(error) }),
  );
};

// The ledger's WebAssembly loads while this module is evaluated: a message posted before this line would find no
// handler, so the page waits for this one.
post({ event: "ready" });
