/// <reference lib="webworker" />
/**
 * The wallet in a Web Worker: the page sends it the server's address and the mnemonic once, in memory, and then asks
 * for syncs and views. The mnemonic and the keys never leave this worker, and nothing of them is stored.
 */

import type { PhaseCost } from "./net/meter.js";
import { browserPlatform } from "./platform/browser.js";
import type { Platform } from "./platform/types.js";
import { type ScanMeasurement, type SyncReport, Wallet, type WalletOptions, type WalletView } from "./wallet.js";

export type Request =
  | { readonly method: "open"; readonly server: string; readonly secret: string; readonly options: WalletOptions; readonly persist: boolean; readonly scanner?: "auto" | "cpu" | "webgpu" }
  /** Moves the open wallet to another server or other options, with the keys it holds: no mnemonic is typed again. */
  | { readonly method: "configure"; readonly server: string; readonly options: WalletOptions; readonly persist: boolean; readonly scanner?: "auto" | "cpu" | "webgpu" }
  /** The ports of the page's scan workers, sent once before the first `open`. */
  | { readonly method: "scan-ports"; readonly ports: readonly MessagePort[] }
  | { readonly method: "sync" }
  | { readonly method: "history" }
  | { readonly method: "measure-scan" }
  | { readonly method: "view" }
  | { readonly method: "follow"; readonly everyHeights: number }
  | { readonly method: "unfollow" }
  | { readonly method: "close" }
  | { readonly method: "forget" };

export interface State {
  readonly view: WalletView;
  readonly reports: readonly SyncReport[];
  readonly synced: boolean;
  readonly scanner: string;
  readonly scanMeasurements: readonly ScanMeasurement[];
}

export type Reply =
  | { readonly id: number; readonly state?: State; readonly error?: string }
  /** Sent once, when the worker's modules are loaded and it takes requests. */
  | { readonly event: "ready" }
  | { readonly event: "phases"; readonly phases: readonly PhaseCost[] }
  | { readonly event: "change"; readonly state: State };

let platform: Platform | undefined;
let persisted = false;
let scannerChoice = "auto";
let scanPorts: readonly MessagePort[] = [];
let wallet: Wallet | undefined;
const post = (reply: Reply): void => (self as unknown as Worker).postMessage(reply);

const state = (): State => {
  if (wallet === undefined) throw new Error("no wallet is open");
  return { view: wallet.view(), reports: wallet.reports, synced: wallet.synced, scanner: wallet.platform.scannerName, scanMeasurements: wallet.scanMeasurements };
};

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
    case "history":
      await wallet!.readSpendPlaces();
      return state();
    case "measure-scan":
      await wallet!.measureScan();
      return state();
    case "view":
      return state();
    case "follow":
      wallet!.follow(request.everyHeights, () => post({ event: "change", state: state() }));
      return state();
    case "unfollow":
      wallet!.stopFollowing();
      return state();
    case "forget":
      await wallet!.forget();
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
