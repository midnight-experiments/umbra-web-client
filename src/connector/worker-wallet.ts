/**
 * The connector's wallet: the wallet's worker (`../worker.ts`), opened as the standalone page opens it, from words the
 * user types on the connector page's own screen. The words go to the worker and nowhere else; nothing of them is kept
 * here.
 */

import type { MaterialCall } from "../prove/circuits.js";
import type { BalanceReview } from "../send/balance.js";
import { deleteStoredWallet } from "../storage/indexeddb.js";
import { circuitSettings, type Config, walletOptions } from "../ui/config.js";
import { type WalletWorker, WorkerError } from "../ui/worker-client.js";
import type { SyncReport, WalletView } from "../wallet.js";
import type { State } from "../worker.js";
import { ConnectorError } from "./bridge.js";
import { isErrorCode } from "./protocol.js";
import type { CircuitCall, ConnectorWallet, TransferOrder } from "./service.js";

/** Asks the user for the wallet's words; undefined when the user closes the screen. `problem` says why it asks again. */
export type AskWords = (problem: string) => Promise<string | undefined>;

export interface WorkerWalletOptions {
  /** Starts the wallet's worker: once now, and again after each logout. */
  readonly start: () => WalletWorker;
  readonly config: () => Config;
  readonly askWords: AskWords;
  /** Told when the wallet opens, a sync ends or the wallet logs out: the page redraws. */
  readonly onChange?: () => void;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A worker's failure as the connector's error: with the code the worker gave it, else `InternalError`. */
const connectorError = (error: unknown): ConnectorError => {
  if (error instanceof ConnectorError) return error;
  const code = error instanceof WorkerError ? error.code : undefined;
  return new ConnectorError(code !== undefined && isErrorCode(code) ? code : "InternalError", message(error));
};

export class WorkerWallet implements ConnectorWallet {
  readonly #options: WorkerWalletOptions;
  #worker: WalletWorker;
  #state: State | undefined;
  #opening: Promise<void> | undefined;
  #syncing: Promise<void> | undefined;
  /** Why the last sync failed; empty when it passed or none ran. */
  #syncFailure = "";
  #registering = false;
  #registerProblem = "";
  /** Rises at each logout: what an earlier wallet's requests bring changes nothing. */
  #session = 0;

  constructor(options: WorkerWalletOptions) {
    this.#options = options;
    this.#worker = options.start();
  }

  get isOpen(): boolean {
    return this.#state !== undefined;
  }

  /** Whether the words have been typed and the wallet is being opened. */
  get opening(): boolean {
    return this.#opening !== undefined;
  }

  get syncing(): boolean {
    return this.#syncing !== undefined;
  }

  /** Why the last sync failed; empty when it passed or none ran. */
  get syncFailure(): string {
    return this.#syncFailure;
  }

  /** The last first or incremental sync that ended, as the worker reported it. */
  get lastSync(): SyncReport | undefined {
    return this.#state?.reports.findLast((r) => r.kind === "first" || r.kind === "incremental");
  }

  /** Whether the open wallet has a Dust key; false while none is open. */
  get hasDust(): boolean {
    return this.#state !== undefined && this.#state.view.dust !== null;
  }

  /** The Dust chains the open wallet holds as of its last state; null while none is open or without a Dust key. */
  get dustChains(): number | null {
    return this.#state?.view.dust?.chains.length ?? null;
  }

  /** The open wallet as its last state showed it; undefined while none is open. */
  get shown(): WalletView | undefined {
    return this.#state?.view;
  }

  /** A state the worker sent by itself, while it follows new heights: what the page shows moves with it. */
  noteState(state: State): void {
    if (this.#state === undefined || state.view.walletId !== this.#state.view.walletId) return;
    this.#state = state;
    this.#options.onChange?.();
  }

  /** Whether a registration of Night for Dust is under way, and why the last one ended before its submission. */
  get registering(): boolean {
    return this.#registering;
  }

  get registerProblem(): string {
    return this.#registerProblem;
  }

  /**
   * Registers the wallet's Night that generates no Dust, for whoever looks into the frame; the worker's
   * `register-steps` follow it. A sync follows a registration the node took, to find the new Dust.
   */
  registerNight(): void {
    if (!this.isOpen || this.#registering) return;
    const session = this.#session;
    this.#registering = true;
    this.#registerProblem = "";
    this.#options.onChange?.();
    void (async () => {
      let sent = false;
      try {
        if (this.#syncing !== undefined) await this.#syncing;
        const state = (await this.#worker.ask({ method: "register-night" })).state;
        if (session !== this.#session) return;
        this.#state = state ?? this.#state;
        const record = state?.view.send.sent.findLast((t) => t.registration === true);
        if (record?.status === "refused" || record?.error !== undefined) this.#registerProblem = `The node did not take the registration: ${record.error ?? "refused"}.`;
        else sent = true;
      } catch (error) {
        if (session === this.#session) this.#registerProblem = message(error);
      } finally {
        if (session === this.#session) {
          this.#registering = false;
          if (sent && this.#syncing === undefined) this.#startSync();
          this.#options.onChange?.();
        }
      }
    })();
  }

  /** Syncs again, unless a sync runs or no wallet is open. */
  resync(): void {
    if (!this.isOpen || this.#syncing !== undefined) return;
    this.#startSync();
    this.#options.onChange?.();
  }

  open(): Promise<void> {
    if (this.isOpen) return Promise.resolve();
    this.#opening ??= this.#open().finally(() => {
      this.#opening = undefined;
      this.#options.onChange?.();
    });
    return this.#opening;
  }

  async #open(): Promise<void> {
    const session = this.#session;
    let problem = "";
    for (;;) {
      const secret = await this.#options.askWords(problem);
      if (secret === undefined) throw new ConnectorError("Rejected", "the user closed the wallet without opening it");
      if (session !== this.#session) throw new ConnectorError("Disconnected", "the wallet was logged out");
      const c = this.#options.config();
      try {
        // The frame's storage is the dApp page's partition, which may hold none of the proving material: the prover
        // fetches each file from Config's source when it first needs it.
        const options = { ...walletOptions(c), ...(c.material.trim() === "" ? {} : { material: c.material.trim() }) };
        const answer = await this.#worker.ask({ method: "open", server: c.server.trim(), secret, persist: c.persist, scanner: c.scanner, options });
        if (session !== this.#session) throw new ConnectorError("Disconnected", "the wallet was logged out");
        this.#state = answer.state;
        break;
      } catch (error) {
        if (error instanceof ConnectorError) throw error;
        problem = message(error);
      }
    }
    this.#startSync();
  }

  /** A sync, as the standalone page runs one when it opens a wallet, then the following of new heights. */
  #startSync(): void {
    const session = this.#session;
    this.#syncing = (async () => {
      try {
        const state = (await this.#worker.ask({ method: "sync" })).state;
        if (session !== this.#session) return;
        this.#state = state ?? this.#state;
        this.#syncFailure = state?.reports.findLast((r) => r.kind === "first" || r.kind === "incremental")?.error ?? "";
        if (this.#syncFailure === "" && this.#options.config().follow) await this.#worker.ask({ method: "follow" });
      } catch (error) {
        if (session === this.#session) this.#syncFailure = message(error);
      } finally {
        if (session === this.#session) this.#syncing = undefined;
        this.#options.onChange?.();
      }
    })();
  }

  async #ask(request: Parameters<WalletWorker["ask"]>[0], transfer: Transferable[] = []): Promise<Awaited<ReturnType<WalletWorker["ask"]>>> {
    if (!this.isOpen) throw new ConnectorError("Disconnected", "the wallet is not open");
    return this.#worker.ask(request, transfer);
  }

  async view(): Promise<WalletView> {
    const state = (await this.#ask({ method: "view" })).state;
    if (state === undefined) throw new ConnectorError("InternalError", "the wallet gave no state");
    this.#state = state;
    return state.view;
  }

  async synced(): Promise<WalletView> {
    if (this.#syncing !== undefined) await this.#syncing;
    const view = await this.view();
    if (!this.#state!.synced) throw new ConnectorError("InternalError", `the wallet has not synced yet${this.#syncFailure === "" ? "" : `: ${this.#syncFailure}`}`);
    return view;
  }

  async checkTransfer(order: TransferOrder): Promise<void> {
    await this.synced();
    try {
      await this.#ask({ method: "plan-send", type: order.type, amount: order.amount.toString(), to: order.to });
    } catch (error) {
      // The plan's own words, or those of the coin choice under it.
      if (/do not hold that amount|^the coins that can be spent now hold \d+, less than \d+$/.test(message(error))) {
        throw new ConnectorError("InsufficientFunds", `the wallet's coins that can be spent now do not hold ${order.amount} of the token ${order.type}`);
      }
      throw new ConnectorError("InternalError", message(error));
    }
  }

  async makeTransfer(order: TransferOrder): Promise<Uint8Array> {
    try {
      const answer = await this.#ask({ method: "make-transfer", type: order.type, amount: order.amount.toString(), to: order.to });
      if (answer.transaction === undefined) throw new Error("the wallet gave no transaction");
      return answer.transaction;
    } catch (error) {
      if (error instanceof ConnectorError) throw error;
      const text = message(error);
      throw new ConnectorError(/no Dust coin of this wallet can pay a fee/.test(text) ? "InsufficientFunds" : "InternalError", text);
    }
  }

  async submit(transaction: Uint8Array): Promise<{ readonly refused?: string }> {
    try {
      const answer = await this.#ask({ method: "submit-transaction", transaction });
      return answer.refused === undefined ? {} : { refused: answer.refused };
    } catch (error) {
      if (error instanceof ConnectorError) throw error;
      throw new ConnectorError("InternalError", message(error));
    }
  }

  async draftBalance(transaction: Uint8Array): Promise<BalanceReview> {
    await this.synced();
    try {
      const answer = await this.#ask({ method: "balance-draft", transaction });
      if (answer.balance === undefined) throw new Error("the wallet gave no balance");
      return answer.balance;
    } catch (error) {
      throw connectorError(error);
    }
  }

  async finishBalance(id: string): Promise<Uint8Array> {
    try {
      const answer = await this.#ask({ method: "balance-finish", id });
      if (answer.transaction === undefined) throw new Error("the wallet gave no transaction");
      return answer.transaction;
    } catch (error) {
      throw connectorError(error);
    }
  }

  async dropBalance(id: string): Promise<void> {
    await this.#ask({ method: "balance-drop", id });
  }

  async releaseHolds(): Promise<void> {
    await this.#ask({ method: "release-holds" });
  }

  /** The bytes cross to the worker transferred: nothing of them stays in this page. */
  async giveCircuitMaterial(key: string, location: string, call: MaterialCall, bytes: Uint8Array): Promise<void> {
    const own = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
    try {
      await this.#ask({ method: "circuit-material", key, location, call, bytes: own }, [own.buffer]);
    } catch (error) {
      throw connectorError(error);
    }
  }

  async checkCircuit(request: CircuitCall): Promise<(bigint | undefined)[]> {
    try {
      const answer = await this.#ask({ method: "circuit-check", ...request, settings: circuitSettings(this.#options.config()) }, [request.preimage.buffer]);
      if (answer.checked === undefined) throw new Error("the wallet gave no check");
      return [...answer.checked];
    } catch (error) {
      throw connectorError(error);
    }
  }

  async proveCircuit(request: CircuitCall & { readonly overwriteBindingInput: bigint | undefined }): Promise<Uint8Array> {
    try {
      const answer = await this.#ask({ method: "circuit-prove", ...request, settings: circuitSettings(this.#options.config()) }, [request.preimage.buffer]);
      if (answer.proof === undefined) throw new Error("the wallet gave no proof");
      return answer.proof;
    } catch (error) {
      throw connectorError(error);
    }
  }

  async forgetCircuits(): Promise<void> {
    if (this.isOpen) await this.#ask({ method: "circuit-forget" });
  }

  /**
   * Logout, as the standalone page's: the worker is ended at once (its requests, its socket, its scan, any further
   * write), everything stored for the wallet in this browser is deleted, and a new worker takes the next wallet.
   */
  async logout(): Promise<void> {
    const walletId = this.#state?.view.walletId;
    this.#session++;
    this.#worker.stop("the wallet was logged out");
    this.#state = undefined;
    this.#syncing = undefined;
    this.#syncFailure = "";
    this.#registering = false;
    this.#registerProblem = "";
    this.#worker = this.#options.start();
    this.#options.onChange?.();
    if (walletId !== undefined) await deleteStoredWallet(walletId);
  }
}
