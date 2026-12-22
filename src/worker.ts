/// <reference lib="webworker" />
/**
 * The wallet in a Web Worker: the page sends it the server's address and the mnemonic once, in memory, and then asks
 * for syncs and views. The mnemonic and the keys never leave this worker, and nothing of them is stored.
 */

import { isErrorCode } from "./connector/protocol.js";
import type { PhaseCost } from "./net/meter.js";
import { browserPlatform } from "./platform/browser.js";
import type { Platform } from "./platform/types.js";
import { CircuitProver, type CircuitSettings, type MaterialCall } from "./prove/circuits.js";
import type { BalanceReview } from "./send/balance.js";
import { NodeRefusal, type Submission } from "./send/node.js";
import { serverProver } from "./send/prove.js";
import type { TransferReview, TransferStep } from "./send/transfer.js";
import { type OnSendStep, type ProvingView, type ScanMeasurement, type SendPlan, type SyncReport, Wallet, type WalletOptions, type WalletView } from "./wallet.js";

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
   * What a transfer would spend, from what the wallet holds: the answer's `plan`. No request is made and nothing is
   * proved. `amount` is in base units. `kind` is `unshielded` for a transfer of unshielded outputs to an unshielded
   * address; without it the transfer is a shielded one. The same for `send` and `prepare-send`.
   */
  | { readonly method: "plan-send"; readonly kind?: "unshielded"; readonly type: string; readonly amount: string; readonly to: string }
  /**
   * A whole transfer: built, proved, checked, then submitted to the node, which spends the coins. `send-steps` follows
   * every step, `send-status` the node's reports. An answer with an `error` is a transfer that ended before its
   * submission: the error is the whole text for the user.
   */
  | { readonly method: "send"; readonly kind?: "unshielded"; readonly type: string; readonly amount: string; readonly to: string }
  /**
   * A transfer built, proved and checked, the node's verdict asked, and nothing submitted: for an automated run that
   * checks the page's proofs against a node. The answer carries the figures; the checks then run on their own and end
   * in `send-checked`, the state holding the review.
   */
  | { readonly method: "prepare-send"; readonly kind?: "unshielded"; readonly type: string; readonly amount: string; readonly to: string }
  /**
   * A transfer built, proved and checked as `prepare-send` does it, its checks run to their end, and handed back
   * unsubmitted in the answer's `transaction`: for a dApp that submits it itself. The wallet keeps nothing of it.
   */
  | { readonly method: "make-transfer"; readonly type: string; readonly amount: string; readonly to: string }
  /**
   * A finished transaction, serialized, submitted to the node and followed as a transfer's submission is. The answer's
   * `submission` says how far it got; a refusal of the node, or its report that it dropped the transaction, is the
   * answer's `refused` in the node's words, not an error.
   */
  | { readonly method: "submit-transaction"; readonly transaction: Uint8Array }
  /**
   * A dApp's proven, unbound transaction read, checked and its Dust fee priced, nothing proved: the answer's `balance`
   * says what it does and costs. Its Dust chain is held until `balance-finish` or `balance-drop` takes its id. A
   * refusal's answer carries its DApp Connector error `code`.
   */
  | { readonly method: "balance-draft"; readonly transaction: Uint8Array }
  /** The drafted balance proved, merged, bound and checked: the answer's `transaction`, unsubmitted. */
  | { readonly method: "balance-finish"; readonly id: string }
  /** The drafted balance dropped: its Dust chain is free again. */
  | { readonly method: "balance-drop"; readonly id: string }
  /** Every coin that transactions handed out hold is free again, and every balance waiting is dropped. */
  | { readonly method: "release-holds" }
  /**
   * A piece of a dApp's key material for one key location, kept under its proving provider's `key` until
   * `circuit-forget`; the bytes are transferred.
   */
  | { readonly method: "circuit-material"; readonly key: string; readonly location: string; readonly call: MaterialCall; readonly bytes: Uint8Array }
  /** A check of any key location (the answer's `checked`), or a proof (`proof`), made where `settings` and the page allow. */
  | { readonly method: "circuit-check"; readonly key: string; readonly location: string; readonly preimage: Uint8Array; readonly settings: CircuitSettings }
  | { readonly method: "circuit-prove"; readonly key: string; readonly location: string; readonly preimage: Uint8Array; readonly overwriteBindingInput?: bigint | undefined; readonly settings: CircuitSettings }
  /** Every dApp's key material dropped: the connection ended. */
  | { readonly method: "circuit-forget" }
  /**
   * Registers the wallet's Night that generates no Dust: built, signed, checked with the node and submitted;
   * `register-steps` follows it. An end before the submission is the answer's `error`, the whole text.
   */
  | { readonly method: "register-night" }
  /** Stops the transfer being sent before its next step, and the proof under way in the page. A submission that started goes on. */
  | { readonly method: "cancel-send" }
  /** Downloads what is missing of the proving material from `source` (a base URL); `proving` follows it. */
  | { readonly method: "material-download"; readonly source: string }
  | { readonly method: "material-delete" }
  /** Proves the two test transactions of made-up keys in the page; `proving` follows them. */
  | { readonly method: "prove-tests" }
  /** Ends the proof under way in the page. */
  | { readonly method: "stop-prover" }
  /** The test transactions as last proved, in the answer's `proved`: for a verifier outside the page. */
  | { readonly method: "test-proofs" }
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
  | {
      readonly id: number;
      readonly state?: State;
      readonly error?: string;
      /** The DApp Connector error code of a refusal, with its `error`. */
      readonly code?: string;
      readonly balance?: BalanceReview;
      readonly plan?: SendPlan;
      readonly proved?: Readonly<Record<string, Uint8Array>>;
      readonly transaction?: Uint8Array;
      readonly submission?: Submission;
      readonly refused?: string;
      readonly checked?: readonly (bigint | undefined)[];
      readonly proof?: Uint8Array;
    }
  /** The page's prover changed: a download's progress, a test transaction's state. */
  | { readonly event: "proving"; readonly proving: ProvingView }
  /** Sent once, when the worker's modules are loaded and it takes requests. */
  | { readonly event: "ready" }
  | { readonly event: "phases"; readonly phases: readonly PhaseCost[] }
  /**
   * A transfer being sent: its steps, each with its state, one note a build after the first, and its figures once it
   * is built (`review`). With the state when the figures changed (a build after an expired root).
   */
  | { readonly event: "send-steps"; readonly steps: readonly TransferStep[]; readonly notes: readonly string[]; readonly review: TransferReview | null; readonly state?: State }
  /** A registration of Night for Dust under way: its steps, each with its state. */
  | { readonly event: "register-steps"; readonly steps: readonly TransferStep[] }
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
const post = (reply: Reply, transfer: Transferable[] = []): void => (self as unknown as Worker).postMessage(reply, transfer);

/** A dApp's checks and proofs, with the key material it gave; it outlives a change of platform, not a logout. */
const circuits = new CircuitProver({
  page: () => platform?.prover,
  server: {
    check: (...args) => serverProver(ready().ledger, ready().fetch, ready().now).check(...args),
    prove: (...args) => serverProver(ready().ledger, ready().fetch, ready().now).prove(...args),
  },
  now: () => performance.now(),
  // One line per proof, for whoever reads the frame's console: an automated run reads its time and memory there.
  log: (record) => console.info(`[umbra-proof] ${JSON.stringify(record)}`),
});

function ready(): Platform {
  if (platform === undefined) throw new Error("the wallet is not open");
  return platform;
}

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
    post({ event: "send-steps", steps: progress.steps.map((s) => ({ ...s })), notes: [...progress.notes], review, ...(changed && wallet === opened ? { state: state() } : {}) });
  };
}

/** A transfer as the wallet takes it, from a request of the page. */
const transferOf = (request: { readonly kind?: "unshielded"; readonly type: string; readonly amount: string; readonly to: string }) => ({
  ...(request.kind === undefined ? {} : { kind: request.kind }),
  type: request.type,
  amount: BigInt(request.amount),
  to: request.to,
});

/** A request's answer: the state, and for some requests a value of their own. */
type Answer =
  | {
      readonly state?: State;
      readonly plan?: SendPlan;
      readonly proved?: Readonly<Record<string, Uint8Array>>;
      readonly transaction?: Uint8Array;
      readonly submission?: Submission;
      readonly refused?: string;
      readonly balance?: BalanceReview;
      readonly checked?: readonly (bigint | undefined)[];
      readonly proof?: Uint8Array;
    }
  | undefined;

/** The platform for these settings: the one in use, or a new one when what it is built from changed. */
async function platformFor(persist: boolean, scanner: "auto" | "cpu" | "webgpu"): Promise<Platform> {
  if (platform === undefined || persisted !== persist || scannerChoice !== scanner) {
    // The prover of the platform left behind is ended with it.
    platform?.prover?.stop("the wallet's settings changed");
    platform = await browserPlatform({ persist, scanPorts, scanner });
  }
  persisted = persist;
  scannerChoice = scanner;
  return platform;
}

async function handle(request: Request): Promise<Answer> {
  const done = await answer(request);
  return done === undefined ? undefined : "view" in done ? { state: done } : done;
}

async function answer(request: Request): Promise<State | Exclude<Answer, undefined> | undefined> {
  switch (request.method) {
    case "scan-ports":
      scanPorts = request.ports;
      return undefined;
    case "open": {
      wallet?.close();
      wallet = await Wallet.open(await platformFor(request.persist, request.scanner ?? "auto"), request.server, request.secret, request.options);
      return state();
    }
    case "configure": {
      if (wallet === undefined) throw new Error("no wallet is open");
      const keys = wallet.keys;
      wallet.stopFollowing();
      wallet.cancelSend();
      wallet = await Wallet.withKeys(await platformFor(request.persist, request.scanner ?? "auto"), request.server, keys, request.options);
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
      await opened.reviewSend(transferOf(request), onStep);
      // The checks go on after this answer; a failed one is in the review, so this promise does not reject.
      void opened.checkSend(onStep).then(() => {
        if (wallet === opened) post({ event: "send-checked", state: state() });
      });
      return state();
    }
    case "plan-send":
      return { plan: wallet!.planSend(transferOf(request)) };
    case "send":
      await wallet!.send(transferOf(request), (status) => post({ event: "send-status", status }), sendProgress(wallet!));
      return state();
    case "make-transfer": {
      const prepared = await wallet!.prepareTransaction({ type: request.type, amount: BigInt(request.amount), to: request.to });
      return { transaction: prepared.bytes };
    }
    case "submit-transaction":
      try {
        return { submission: await wallet!.submitTransaction(request.transaction) };
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (error instanceof NodeRefusal || /reports the transaction as (invalid|dropped|usurped)/.test(text)) return { refused: text };
        throw error;
      }
    case "balance-draft":
      return { balance: await wallet!.draftBalance(request.transaction) };
    case "balance-finish":
      return { transaction: await wallet!.finishBalance(request.id) };
    case "balance-drop":
      wallet?.dropBalance(request.id);
      return undefined;
    case "release-holds":
      wallet?.releaseHolds();
      return undefined;
    case "circuit-material":
      circuits.give(request.key, request.location, request.call, request.bytes);
      return undefined;
    case "circuit-check":
      ready();
      return { checked: await circuits.check(request, request.settings) };
    case "circuit-prove":
      ready();
      return { proof: (await circuits.prove(request, request.settings)).proof };
    case "circuit-forget":
      circuits.forget();
      return undefined;
    case "register-night":
      await wallet!.registerNight((steps) => post({ event: "register-steps", steps }));
      return state();
    case "cancel-send":
      wallet!.cancelSend();
      return state();
    case "material-download": {
      const opened = wallet!;
      await opened.downloadMaterial(request.source, () => post({ event: "proving", proving: opened.view().send.proving }));
      return state();
    }
    case "material-delete":
      await wallet!.deleteMaterial();
      return state();
    case "prove-tests": {
      const opened = wallet!;
      await opened.proveTests(() => post({ event: "proving", proving: opened.view().send.proving }));
      return state();
    }
    case "stop-prover":
      wallet!.stopProver();
      return state();
    case "test-proofs":
      return { proved: Object.fromEntries(wallet!.platform.prover?.testProved ?? []) };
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
    (result) => post({ id, ...(result ?? {}) }, result?.proof === undefined ? [] : [result.proof.buffer]),
    (error: unknown) => {
      // A refusal that names its DApp Connector error code keeps it.
      const code = (error as { code?: unknown } | null)?.code;
      post({ id, error: error instanceof Error ? error.message : String(error), ...(isErrorCode(code) ? { code } : {}) });
    },
  );
};

// The ledger's WebAssembly loads while this module is evaluated: a message posted before this line would find no
// handler, so the page waits for this one.
post({ event: "ready" });
