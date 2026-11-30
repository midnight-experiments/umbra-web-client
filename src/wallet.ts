/**
 * The wallet: its keys, its shielded and Dust halves, a sync of both against one server, what each sync cost, and the
 * following of new heights through the `generations` topics.
 */

import { addressesOf, clearKeys, keysFromSecret, type WalletKeys } from "./keys.js";
import { fromHex, sha256Hex, toHex } from "./lib/bytes.js";
import { answerBytes, COMMITMENT_ENTRY_BYTES, decodeSpendChunks, FIRST_COIN_CHANGE_BYTES, firstCoinChangesOf, firstCoinMatches, firstCoinRecordParts, nullifierMatches, requestBytes, servesTable, withSpentTime } from "./lib/umbradb.js";
import { ModuleClient } from "./net/http.js";
import { Meter, type PhaseCost, type RequestLog } from "./net/meter.js";
import type { Platform, SocketLike } from "./platform/types.js";
import { appended, DEFAULT_OPTIONS, drawStepBack, type SyncContext, type SyncOptions } from "./sync/common.js";
import { chainValue, dustParameters, type DustSummary, DustWallet, generationInfo, syncDust } from "./sync/dust.js";
import { isSpent, readSpendPlaces, type ShieldedSummary, ShieldedWallet, syncShielded } from "./sync/shielded.js";
import { feeChains } from "./send/dust.js";
import { NodeRefusal } from "./send/node.js";
import { draftTransfer, type PreparedTransfer, submitPrepared, type TransferDraft, type TransferRequest, type TransferReview, type TransferSettings, type TransferStep } from "./send/transfer.js";

/** Preprod's genesis block hash (`reaching-a-server.md`, "The genesis check"). */
export const PREPROD_GENESIS = "df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b";

export interface WalletOptions extends Partial<SyncOptions> {
  /** The network of the wallet's addresses: `preprod` by default. */
  readonly network?: string;
  /** Whether to sync Dust (a wallet opened from a mnemonic does by default). */
  readonly dust?: boolean;
  /** The proof server a transfer is proved at: the user's own, since it is given the coins' secrets. */
  readonly prover?: string;
  /** The node a transfer is submitted to, a WebSocket URL. */
  readonly node?: string;
}

/** A transfer this wallet sent, in public values: kept with the wallet's data. */
export interface SentTransfer {
  readonly hash: string;
  readonly at: string;
  readonly type: string;
  readonly amount: string;
  readonly to: string;
  /** Specks. */
  readonly fee: string;
  /** The Dust chain that paid the fee, by its generation index. */
  readonly feeChain?: number;
  /** Until when the chain takes it: after that, coins it did not spend are free again. */
  readonly goodUntil: string;
  status: "submitted" | "in block" | "finalized" | "refused" | "unknown";
  inBlock?: { readonly hash: string; readonly height: number };
  finalized?: { readonly hash: string; readonly height: number };
  toInBlockMs?: number;
  toFinalizedMs?: number;
  error?: string;
}

/** How old the last sync may be for a transfer to be prepared from it without syncing again. */
const SYNC_FRESH_MS = 3 * 60 * 1000;

/** What one sync did and cost. */
export interface SyncReport {
  readonly startedAt: string;
  readonly kind: "first" | "incremental";
  readonly scanner: string;
  readonly phases: readonly PhaseCost[];
  readonly totals: Omit<PhaseCost, "phase" | "note">;
  /** Every request sent, in order: what the server received. */
  readonly requests: readonly RequestLog[];
  readonly shielded?: ShieldedSummary;
  readonly dust?: DustSummary;
  readonly log: readonly string[];
  readonly error?: string;
}

/** One timing of the scan on this device. */
export interface ScanMeasurement {
  readonly scanner: string;
  readonly entries: number;
  readonly ms: number;
  readonly microsecondsPerEntry: number;
  readonly matches: number;
}

export interface CoinView {
  readonly position: number;
  readonly commitment: string;
  readonly nullifier: string;
  readonly type: string;
  readonly nonce: string;
  readonly value: string;
  readonly spent: boolean;
  readonly spentHeight?: number;
  readonly spentTransaction?: number;
  readonly foundAt: number;
  /** The height of the root its path was last assembled against; absent while its group is unread. */
  readonly pathHeight?: number;
  /** The hash of a transfer this wallet sent that spends it, until a sync sees the spend. */
  readonly sentIn?: string;
  readonly groupReadFull: boolean;
}

export interface ChainView {
  readonly index: number;
  readonly firstPosition: number;
  readonly position: number;
  readonly steps: number;
  readonly status: string;
  readonly nightValue: string;
  /** Seconds since 1970, or null while the Night is unspent. */
  readonly nightSpentTime: string | null;
  /** The chain's last coin: its fields as the ledger's `QualifiedDustOutput` holds them, and its commitment. */
  readonly initialValue: string;
  readonly ctime: string;
  readonly seq: number;
  readonly nonce: string;
  readonly commitment: string;
  /** The Night output's initial nonce, hex. */
  readonly backingNight: string;
  /** What the chain's last coin is worth at the view's time, in specks. */
  readonly value: string;
  /** What a coin of this chain below its cap gains in a second, in specks: the ledger's own figure; 0 once its Night is spent. */
  readonly perSecond: string;
  readonly commitmentPathHeight?: number;
  readonly generationPathHeight?: number;
  readonly sentIn?: string;
}

export interface TableView {
  readonly module: string;
  readonly name: string;
  /** Its records: the entries, or the tree's leaves for a group table. */
  readonly records: number | null;
  readonly tables: number;
  readonly rows: number;
  readonly cols: number;
  readonly requestBytes: number;
  readonly answerBytes: number;
}

export interface WalletView {
  readonly walletId: string;
  readonly server: string;
  readonly network: string;
  readonly addresses: { readonly shielded: string; readonly unshielded: string | null; readonly dust: string | null };
  readonly genesis: string | null;
  readonly shielded: {
    readonly height: number | null;
    readonly blockTime: string | null;
    readonly entries: number;
    readonly coins: readonly CoinView[];
    readonly balances: readonly { readonly type: string; readonly value: string }[];
    readonly pending: number;
  };
  readonly dust: {
    readonly height: number | null;
    readonly blockTime: string | null;
    readonly eraFirstHeight: number | null;
    readonly chains: readonly ChainView[];
    readonly balance: string;
    readonly at: string;
    readonly pending: number;
  } | null;
  readonly parameters: Record<string, unknown> | null;
  /**
   * Sending: where it proves and submits, the transfer under review (its checks running, failed, or passed and
   * waiting for its confirmation), and those sent.
   */
  readonly send: {
    readonly prover: string | null;
    readonly node: string | null;
    readonly prepared: TransferReview | null;
    readonly sent: readonly SentTransfer[];
    /** Whether a Dust coin can pay a fee now, from the last sync's paths. */
    readonly feeReady: boolean;
  };
  /** The tables the wallet calls, as the last manifests give them, with the sizes of a request and an answer. */
  readonly tables: readonly TableView[];
  /** What the wallet holds of each module, in bytes. */
  readonly held: readonly { readonly what: string; readonly bytes: number }[];
  readonly padding: string;
  readonly following: { readonly connected: boolean; readonly shieldedHeight: number | null; readonly dustHeight: number | null; readonly frames: number; readonly gaps: number } | null;
  /** The WebSocket to the topics and what it brought: null until one is opened; kept, as stopped, after a stop. */
  readonly socket: SocketView | null;
}

/** What became of a topic's message. */
export type SocketOutcome = "applied" | "already held" | "gap" | "left for the next sync" | "waiting for the sync" | "dropped: the sync failed" | "not a topic of this wallet";

/** One message of a frame: its topic, its height, the bytes of each of its entries, and what became of it. */
export interface SocketMessageView {
  readonly topic: string;
  readonly height: number;
  readonly entries: Readonly<Record<string, number>>;
  outcome: SocketOutcome;
}

/** One frame received: when, its type (`subscribed`, `height`, or what the server named), its size and its messages. */
export interface SocketFrameView {
  readonly at: string;
  readonly type: string;
  readonly bytes: number;
  readonly height: number | null;
  readonly messages: readonly SocketMessageView[];
}

/** The WebSocket to the topics: its state, its counts, and the last frames. Everything here is public data, the same for every wallet. */
export interface SocketView {
  readonly url: string;
  readonly state: "connecting" | "connected" | "stopped";
  /** When the state last changed. */
  readonly since: string;
  readonly topics: readonly string[];
  /** Frames of type `height` received. */
  readonly frames: number;
  /** Characters received in all, every frame counted. */
  readonly bytes: number;
  readonly gaps: number;
  readonly shieldedHeight: number | null;
  readonly dustHeight: number | null;
  /** The schedule: a sync every `everyHeights` frames, `sinceSync` of them received since the last one. */
  readonly everyHeights: number;
  readonly sinceSync: number;
  /** The last frames, oldest first. */
  readonly log: readonly SocketFrameView[];
  /** The last frame as received, cut after 2,000 characters. */
  readonly lastFrame: string;
}

/** How many frames the socket's log keeps. */
const SOCKET_LOG_FRAMES = 50;
/** How many sync reports a wallet keeps, the last ones. */
const SYNC_REPORTS_KEPT = 60;

export class Wallet {
  readonly shielded: ShieldedWallet;
  readonly dust: DustWallet | undefined;
  readonly reports: SyncReport[] = [];
  parameters: Record<string, unknown> | null = null;
  readonly options: SyncOptions;
  readonly network: string;
  readonly prover: string | undefined;
  readonly node: string | undefined;
  /** The transfer whose checks passed and that is not submitted yet: held in memory only. */
  prepared: PreparedTransfer | undefined;
  /** The transfer whose figures are known and whose checks have not passed: waiting for them, running them, or failed. */
  #reviewing: { readonly draft: TransferDraft; review: TransferReview; started: boolean } | undefined;
  transfers: SentTransfer[] = [];
  #syncedAt: number | undefined;
  #prefix: string;
  #syncing: Promise<SyncReport> | undefined;
  #follow: Follow | undefined;
  /** The last socket's record, kept after a stop. */
  #stoppedSocket: SocketView | undefined;

  private constructor(
    readonly platform: Platform,
    readonly server: string,
    readonly keys: WalletKeys,
    options: WalletOptions,
    prefix: string,
  ) {
    this.network = options.network ?? "preprod";
    this.prover = options.prover;
    this.node = options.node;
    this.#prefix = prefix;
    this.options = {
      ...DEFAULT_OPTIONS,
      ...Object.fromEntries(Object.entries(options).filter(([k, v]) => v !== undefined && !["network", "dust", "prover", "node"].includes(k))),
      // One step back for every file of both modules, drawn afresh for a first sync and never stored.
      stepBackDays: options.stepBackDays ?? (options.startDate === undefined ? 0 : drawStepBack()),
    };
    this.shielded = new ShieldedWallet(platform.storage, `${prefix}/shielded`);
    this.dust = keys.dust !== undefined && options.dust !== false ? new DustWallet(platform.storage, `${prefix}/dust`) : undefined;
  }

  /** Opens the wallet of a mnemonic (or a Zswap seed in hex) against a server, with what an earlier session stored. */
  static async open(platform: Platform, server: string, secret: string, options: WalletOptions = {}): Promise<Wallet> {
    return Wallet.withKeys(platform, server, await keysFromSecret(platform.ledger, platform.kernel, secret), options);
  }

  /**
   * The wallet of keys already derived, against a server: how an open wallet moves to another server or other options
   * without its mnemonic being typed again. The keys are shared with the wallet they came from, which is not closed.
   */
  static async withKeys(platform: Platform, server: string, keys: WalletKeys, options: WalletOptions = {}): Promise<Wallet> {
    const base = server.replace(/\/+$/, "");
    const prefix = `wallet/${keys.walletId}/${(await sha256Hex(new TextEncoder().encode(base))).slice(0, 12)}`;
    const wallet = new Wallet(platform, base, keys, options, prefix);
    await wallet.shielded.load();
    await wallet.dust?.load();
    wallet.transfers = (await platform.storage.get<SentTransfer[]>(`${prefix}/transfers`)) ?? [];
    return wallet;
  }

  /** Whether a sync is running: the topics' messages wait for it to end. */
  get syncing(): boolean {
    return this.#syncing !== undefined;
  }

  /** Whether an earlier session left a synced state. */
  get synced(): boolean {
    return this.shielded.state.manifest !== null;
  }

  #context(module: "mod-shielded" | "mod-dust", meter: Meter, log: string[]): SyncContext {
    return {
      platform: this.platform,
      client: new ModuleClient(this.server, module, this.platform.fetch, meter),
      meter,
      keys: this.keys,
      options: this.options,
      log: (text) => log.push(text),
    };
  }

  /** One sync of both modules. A sync already running is joined, not doubled. */
  sync(onPhase?: (phases: readonly PhaseCost[]) => void): Promise<SyncReport> {
    this.#syncing ??= this.#sync(onPhase).finally(() => {
      this.#syncing = undefined;
    });
    return this.#syncing;
  }

  async #sync(onPhase?: (phases: readonly PhaseCost[]) => void): Promise<SyncReport> {
    const meter = new Meter(this.platform.now);
    const log: string[] = [];
    const startedAt = new Date().toISOString();
    const kind = this.synced ? "incremental" : "first";
    let shielded: ShieldedSummary | undefined;
    let dust: DustSummary | undefined;
    let error: string | undefined;
    const timer = onPhase === undefined ? undefined : setInterval(() => onPhase(meter.phases), 250);
    try {
      shielded = await syncShielded(this.#context("mod-shielded", meter, log), this.shielded);
      if (this.dust !== undefined) dust = await syncDust(this.#context("mod-dust", meter, log), this.dust);
      // The ledger parameters, read at each sync: how long a path stays valid, and the fee prices of the last sync.
      await meter.phase("parameters", async (note) => {
        try {
          this.parameters = await new ModuleClient(this.server, "mod-shielded", this.platform.fetch, meter).parameters();
          note(`shieldedRootTtl ${String(this.parameters.shieldedRootTtl)} s`);
        } catch (e) {
          note(`not read: ${(e as Error).message}`);
        }
      });
      this.#syncedAt = Date.now();
      await this.#settleSent();
      this.#follow?.synced();
    } catch (e) {
      error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      this.#follow?.syncFailed();
    } finally {
      if (timer !== undefined) clearInterval(timer);
    }
    const report: SyncReport = {
      startedAt,
      kind,
      scanner: this.platform.scannerName,
      phases: meter.phases,
      totals: meter.totals(),
      requests: meter.requests,
      ...(shielded === undefined ? {} : { shielded }),
      ...(dust === undefined ? {} : { dust }),
      log,
      ...(error === undefined ? {} : { error }),
    };
    this.#keep(report);
    onPhase?.(meter.phases);
    return report;
  }

  /** Keeps a report, and only the last {@link SYNC_REPORTS_KEPT}: a wallet that syncs at every height makes one every few seconds. */
  #keep(report: SyncReport): void {
    this.reports.push(report);
    if (this.reports.length > SYNC_REPORTS_KEPT) this.reports.splice(0, this.reports.length - SYNC_REPORTS_KEPT);
  }

  /** Reads, on demand, where the spent coins were spent (the nullifier table). */
  async readSpendPlaces(): Promise<SyncReport> {
    const meter = new Meter(this.platform.now);
    const log: string[] = [];
    const startedAt = new Date().toISOString();
    let error: string | undefined;
    try {
      await readSpendPlaces(this.#context("mod-shielded", meter, log), this.shielded);
    } catch (e) {
      error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    }
    const report: SyncReport = { startedAt, kind: "incremental", scanner: this.platform.scannerName, phases: meter.phases, totals: meter.totals(), requests: meter.requests, log, ...(error === undefined ? {} : { error }) };
    this.#keep(report);
    return report;
  }

  /**
   * Times the scan on this device: the commitments file held, repeated to each size, with the wallet's own secret, on
   * every scanner the platform has. Nothing is sent. The CPU's threads are timed up to 100,000 entries.
   */
  async measureScan(sizes: readonly number[] = [75_000, 250_000, 1_000_000]): Promise<ScanMeasurement[]> {
    const file = this.shielded.commitments;
    if (file.length === 0) throw new Error("no commitments file is held yet: sync first");
    const out: ScanMeasurement[] = [];
    for (const size of sizes) {
      const entries = new Uint8Array(size * COMMITMENT_ENTRY_BYTES);
      for (let at = 0; at < entries.length; at += file.length) entries.set(file.subarray(0, Math.min(file.length, entries.length - at)), at);
      for (const scanner of this.platform.scanners ?? [{ name: this.platform.scannerName, scan: this.platform.scan }]) {
        if (scanner.name.startsWith("cpu") && size > 100_000) continue;
        const started = this.platform.now();
        const hits = await scanner.scan(entries, this.keys.scanSecret);
        const ms = this.platform.now() - started;
        out.push({ scanner: scanner.name, entries: size, ms, microsecondsPerEntry: (ms * 1000) / size, matches: hits.length });
      }
    }
    this.scanMeasurements = out;
    return out;
  }

  scanMeasurements: ScanMeasurement[] = [];

  #transferSettings(): TransferSettings {
    if (this.prover === undefined) throw new Error("no proof server is set");
    return { network: this.network, prover: this.prover, ...(this.node === undefined ? {} : { node: this.node }) };
  }

  /**
   * Starts a transfer's review: the coins and their paths, and the fee. Returns its figures, with the checks still to
   * run (`checkSend`). A wallet whose last sync is older than a few minutes syncs first, as it does when it opens:
   * the fee is priced with that sync's ledger parameters and dated at its Dust height.
   */
  async reviewSend(request: TransferRequest, onStep?: (steps: readonly TransferStep[], current: string) => void): Promise<TransferReview> {
    const settings = this.#transferSettings();
    this.cancelSend();
    if (this.#syncing !== undefined) await this.#syncing;
    if (this.#syncedAt === undefined || Date.now() - this.#syncedAt > SYNC_FRESH_MS || typeof this.parameters?.parameters !== "string") {
      onStep?.([], "Sync");
      const report = await this.sync();
      if (report.error !== undefined) throw new Error(`the sync before the transfer failed: ${report.error}`);
    }
    if (typeof this.parameters?.parameters !== "string") throw new Error("the server gave no ledger parameters: the fee cannot be priced");
    const draft = await draftTransfer(this.platform, this.keys, this.shielded, this.dust, settings, request, this.parameters.parameters, onStep);
    this.#reviewing = { draft, review: draft.review, started: false };
    return draft.review;
  }

  /**
   * Runs the checks of the transfer under review: the root against the node, the proofs, the well-formedness check,
   * the node's verdict. Nothing reaches the chain. Returns the review, passed or failed; a transfer cancelled while
   * its checks ran is dropped.
   */
  async checkSend(onStep?: (steps: readonly TransferStep[], current: string) => void): Promise<TransferReview> {
    const reviewing = this.#reviewing;
    if (reviewing === undefined || reviewing.started) throw new Error("no transfer waits for its checks");
    reviewing.started = true;
    try {
      const prepared = await reviewing.draft.finish((steps, current) => {
        if (this.#reviewing === reviewing) onStep?.(steps, current);
      });
      if (this.#reviewing === reviewing) {
        this.#reviewing = undefined;
        this.prepared = prepared;
      }
      return prepared.review;
    } catch (e) {
      reviewing.review = { ...reviewing.review, checks: "failed", problem: e instanceof Error ? e.message : String(e) };
      return reviewing.review;
    }
  }

  /** A transfer's review and its checks in one call: returns once it can be submitted, or throws the first refusal. */
  async prepareSend(request: TransferRequest, onStep?: (steps: readonly TransferStep[], current: string) => void): Promise<TransferReview> {
    await this.reviewSend(request, onStep);
    const review = await this.checkSend(onStep);
    if (review.checks !== "passed") {
      this.cancelSend();
      throw new Error(review.problem ?? "the transfer's checks failed");
    }
    return review;
  }

  /** Drops the transfer under review, with its checks if they run: nothing was sent. */
  cancelSend(): void {
    this.prepared = undefined;
    this.#reviewing = undefined;
  }

  /**
   * Submits the prepared transfer to the node and follows it to finality. The coins and the Dust coin it spends are
   * marked from the moment the node takes it, so the wallet does not offer them again before a sync sees them spent.
   */
  async submitSend(onStatus?: (status: string) => void): Promise<SentTransfer> {
    const prepared = this.prepared;
    if (prepared === undefined) throw new Error("no transfer is prepared");
    const settings = this.#transferSettings();
    this.prepared = undefined;
    const r = prepared.review;
    const record: SentTransfer = { hash: prepared.hash, at: new Date().toISOString(), type: r.type, amount: r.amount, to: r.to, fee: r.fee, feeChain: prepared.chainIndex, goodUntil: r.goodUntil, status: "unknown" };
    let taken = false;
    const mark = (hash: string | undefined) => {
      for (const coin of this.shielded.state.coins) if (prepared.positions.includes(coin.position)) hash === undefined ? delete coin.sentIn : (coin.sentIn = hash);
      for (const chain of this.dust?.state.chains ?? []) if (chain.index === prepared.chainIndex) hash === undefined ? delete chain.sentIn : (chain.sentIn = hash);
    };
    try {
      const sent = await submitPrepared(this.platform, settings, prepared, (status) => {
        if (!taken) {
          taken = true;
          record.status = "submitted";
          mark(prepared.hash);
        }
        onStatus?.(status);
      });
      record.status = sent.finalized !== null ? "finalized" : sent.inBlock !== null ? "in block" : "submitted";
      if (sent.inBlock !== null) record.inBlock = sent.inBlock;
      if (sent.finalized !== null) record.finalized = sent.finalized;
      if (sent.toInBlockMs !== null) record.toInBlockMs = sent.toInBlockMs;
      if (sent.toFinalizedMs !== null) record.toFinalizedMs = sent.toFinalizedMs;
    } catch (e) {
      record.error = e instanceof Error ? e.message : String(e);
      // The node's own refusal, or its report that it dropped the transaction: nothing was spent.
      if (e instanceof NodeRefusal || /reports the transaction as (invalid|dropped|usurped)/.test(record.error)) {
        record.status = "refused";
        mark(undefined);
      }
    }
    this.transfers.push(record);
    await this.platform.storage.set(`${this.#prefix}/transfers`, this.transfers);
    await this.shielded.save();
    await this.dust?.save();
    return record;
  }

  /** After a sync: a sent transfer whose coins are spent is settled; one the chain can no longer take frees its coins. */
  async #settleSent(): Promise<void> {
    const now = Date.now();
    let changed = false;
    for (const record of this.transfers) {
      const coins = this.shielded.state.coins.filter((c) => c.sentIn === record.hash);
      const chains = (this.dust?.state.chains ?? []).filter((c) => c.sentIn === record.hash);
      if (coins.length === 0 && chains.length === 0) continue;
      const expired = now > Date.parse(record.goodUntil);
      for (const coin of coins) {
        if (isSpent(coin) || expired) {
          delete coin.sentIn;
          changed = true;
        }
      }
      if (expired) for (const chain of chains) delete chain.sentIn;
      if (expired) changed = true;
    }
    if (changed) {
      await this.shielded.save();
      await this.dust?.save();
    }
  }

  /** The wallet as the page shows it; `now` is the time the Dust is valued at. */
  view(now: Date = new Date()): WalletView {
    const s = this.shielded;
    const coins: CoinView[] = s.state.coins.map((c) => ({
      position: c.position,
      commitment: c.commitment,
      nullifier: c.nullifier,
      type: c.type,
      nonce: c.nonce,
      value: c.value.toString(),
      spent: isSpent(c),
      ...(typeof c.spend === "object" ? { spentHeight: c.spend.height, spentTransaction: c.spend.transactionIndex } : {}),
      foundAt: c.foundAt,
      ...(c.pathHeight === undefined ? {} : { pathHeight: c.pathHeight }),
      ...(c.sentIn === undefined ? {} : { sentIn: c.sentIn }),
      groupReadFull: s.groups.get(Math.floor(c.position / 256))?.full === true,
    }));
    let dust: WalletView["dust"] = null;
    if (this.dust !== undefined) {
      const d = this.dust;
      const owner = this.keys.dustPublicKey!;
      const parameters = d.state.manifest === null ? undefined : dustParameters(this.platform.ledger, d.state.manifest);
      let balance = 0n;
      const chains: ChainView[] = d.state.chains.map((chain) => {
        const parts = firstCoinRecordParts(chain.record);
        const value = parameters === undefined ? 0n : chainValue(this.platform.ledger, owner, chain, now, parameters);
        balance += value;
        // An empty coin made now, valued a second later.
        const perSecond = parameters === undefined ? 0n : this.platform.ledger.updatedValue(now, 0n, generationInfo(owner, chain.record), new Date(now.getTime() + 1000), parameters);
        return {
          index: chain.index,
          firstPosition: chain.first.mtIndex,
          position: chain.last.mtIndex,
          steps: chain.steps,
          status: chain.status,
          nightValue: parts.nightValue.toString(),
          nightSpentTime: parts.spentTime === null ? null : parts.spentTime.toString(),
          initialValue: chain.last.initialValue.toString(),
          ctime: new Date(chain.last.ctime).toISOString(),
          seq: chain.last.seq,
          nonce: chain.last.nonce.toString(),
          commitment: this.platform.ledger
            .dustCommitment({ ...chain.last, owner, ctime: new Date(chain.last.ctime), mtIndex: BigInt(chain.last.mtIndex) })
            .toString(),
          backingNight: chain.last.backingNight,
          value: value.toString(),
          perSecond: perSecond.toString(),
          ...(chain.commitmentPathHeight === undefined ? {} : { commitmentPathHeight: chain.commitmentPathHeight }),
          ...(chain.generationPathHeight === undefined ? {} : { generationPathHeight: chain.generationPathHeight }),
          ...(chain.sentIn === undefined ? {} : { sentIn: chain.sentIn }),
        };
      });
      dust = {
        height: d.state.manifest?.height ?? null,
        blockTime: d.state.manifest?.blockTime ?? null,
        eraFirstHeight: d.state.manifest?.eraFirstHeight ?? null,
        chains,
        balance: balance.toString(),
        at: now.toISOString(),
        pending: d.state.candidates.length,
      };
    }
    return {
      walletId: this.keys.walletId,
      server: this.server,
      network: this.network,
      addresses: addressesOf(this.keys, this.network),
      genesis: s.state.manifest?.genesis ?? null,
      shielded: {
        height: s.state.manifest?.height ?? null,
        blockTime: s.state.manifest?.blockTime ?? null,
        entries: s.state.scanned,
        coins,
        balances: [...s.balances()].map(([type, value]) => ({ type, value: value.toString() })),
        pending: s.state.candidates.length,
      },
      dust,
      parameters: this.parameters,
      send: {
        prover: this.prover ?? null,
        node: this.node ?? null,
        prepared: this.prepared?.review ?? this.#reviewing?.review ?? null,
        sent: this.transfers,
        feeReady: this.dust !== undefined && feeChains(this.platform.ledger, this.keys, this.dust).length > 0,
      },
      tables: this.#tables(),
      held: this.#held(),
      padding: this.options.padding,
      following: this.#follow?.status() ?? null,
      socket: this.#follow?.socket() ?? this.#stoppedSocket ?? null,
    };
  }

  #tables(): TableView[] {
    const out: TableView[] = [];
    for (const manifest of [this.shielded.state.manifest, this.dust?.state.manifest]) {
      if (manifest === null || manifest === undefined) continue;
      for (const [name, entry] of Object.entries(manifest.names)) {
        if (!servesTable(manifest, name)) continue;
        out.push({
          module: manifest.module,
          name,
          records: entry.entries ?? entry.leaves ?? (name === "paths" ? (manifest.names.commitments?.entries ?? null) : name === "generation-paths" ? (manifest.names["first-coins"]?.entries ?? null) : null),
          tables: entry.tables!,
          rows: entry.rows!,
          cols: entry.cols!,
          requestBytes: requestBytes(manifest.profile, entry.rows!),
          answerBytes: answerBytes(manifest.profile, entry.cols!),
        });
      }
    }
    return out;
  }

  #held(): { what: string; bytes: number }[] {
    const s = this.shielded;
    const masks = (store: Map<string, Uint8Array>): number => [...store.values()].reduce((n, b) => n + b.length, 0);
    const out = [
      { what: "shielded: commitments file", bytes: s.commitments.length },
      { what: "shielded: nullifier file", bytes: s.nullifiers.length },
      { what: "shielded: group roots", bytes: s.roots.length },
      { what: "shielded: masks", bytes: masks(s.masks) },
      { what: "shielded: group records read", bytes: [...s.groups.values()].reduce((n, g) => n + g.record.length, 0) },
    ];
    const d = this.dust;
    if (d !== undefined) {
      out.push(
        { what: "dust: first-coins map", bytes: d.map.length },
        { what: "dust: spend entries", bytes: d.spends.prefixes.byteLength + d.spends.declaredTimes.byteLength + d.spends.positions.byteLength + d.spends.fees.length * 16 },
        { what: "dust: group roots of both trees", bytes: d.roots.length + d.generationRoots.length },
        { what: "dust: masks", bytes: masks(d.masks) },
      );
    }
    return out;
  }

  /**
   * Follows new heights through the topics `mod-shielded.generations` and `mod-dust.generations`: each message's bytes
   * are appended to the files held and compared with the wallet's keys on the device. The PIR reads stay on a schedule
   * fixed in advance: a sync every `everyHeights` heights, whatever the messages brought (0 or 1: at every height).
   */
  follow(everyHeights: number, onChange: () => void): void {
    this.stopFollowing();
    this.#follow = new Follow(this, everyHeights, onChange);
  }

  stopFollowing(): void {
    if (this.#follow === undefined) return;
    this.#follow.stop();
    this.#stoppedSocket = this.#follow.socket();
    this.#follow = undefined;
  }

  /** Forgets the secret keys and stops following. What was synced stays in storage, under the wallet's public identifier. */
  close(): void {
    this.stopFollowing();
    clearKeys(this.keys);
  }

  /** Drops everything this wallet stored for this server. */
  async forget(): Promise<void> {
    this.stopFollowing();
    this.cancelSend();
    this.transfers = [];
    await this.platform.storage.delete(`${this.#prefix}/transfers`);
    await this.shielded.reset();
    await this.dust?.reset();
  }
}

interface TopicMessage {
  readonly topic: string;
  readonly value: { readonly height: number; readonly entries: Record<string, string> };
}

/** The wallet's connection to the topics, and the schedule of its syncs while connected. */
class Follow {
  #socket: SocketLike | undefined;
  #stopped = false;
  #connected = false;
  #frames = 0;
  #gaps = 0;
  #sinceSync = 0;
  #url = "";
  #state: SocketView["state"] = "connecting";
  #since = new Date().toISOString();
  #topics: readonly string[] = [];
  #bytes = 0;
  #log: SocketFrameView[] = [];
  #lastFrame = "";
  /** The height the files held are at, per module: a message applies only when it is the next one. */
  #at: { shielded: number | null; dust: number | null } = { shielded: null, dust: null };
  #retry: ReturnType<typeof setTimeout> | undefined;
  /** Messages that arrived during a sync, each with its line in the log. */
  #waiting: { readonly message: TopicMessage; readonly record: SocketMessageView }[] = [];

  constructor(
    readonly wallet: Wallet,
    readonly everyHeights: number,
    readonly onChange: () => void,
  ) {
    this.synced();
    this.#connect();
  }

  /**
   * After a sync: the files are at the manifests' heights. The messages that arrived while it ran are applied now,
   * those of heights the sync already read left out.
   */
  synced(): void {
    this.#at = { shielded: this.wallet.shielded.state.manifest?.height ?? null, dust: this.wallet.dust?.state.manifest?.height ?? null };
    this.#sinceSync = 0;
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const { message, record } of waiting) record.outcome = this.#apply(message);
  }

  /** After a sync that failed part way: what the files hold is not known to be one height's, so the next sync catches up. */
  syncFailed(): void {
    if (this.#waiting.length > 0) this.#gaps++;
    for (const { record } of this.#waiting) record.outcome = "dropped: the sync failed";
    this.#waiting = [];
    this.#at = { shielded: null, dust: null };
  }

  #apply(message: TopicMessage): SocketOutcome {
    if (message.topic === "mod-shielded.generations") return this.#shielded(message.value);
    if (message.topic === "mod-dust.generations") return this.#dust(message.value);
    return "not a topic of this wallet";
  }

  socket(): SocketView {
    return {
      url: this.#url,
      state: this.#state,
      since: this.#since,
      topics: this.#topics,
      frames: this.#frames,
      bytes: this.#bytes,
      gaps: this.#gaps,
      shieldedHeight: this.#at.shielded,
      dustHeight: this.#at.dust,
      everyHeights: this.everyHeights,
      sinceSync: this.#sinceSync,
      log: this.#log.map((frame) => ({ ...frame, messages: frame.messages.map((m) => ({ ...m })) })),
      lastFrame: this.#lastFrame,
    };
  }

  #setState(state: SocketView["state"]): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#since = new Date().toISOString();
  }

  #record(frame: SocketFrameView, raw: string): void {
    this.#bytes += raw.length;
    this.#lastFrame = raw.length > 2000 ? `${raw.slice(0, 2000)}… (${raw.length} characters in all)` : raw;
    this.#log.push(frame);
    if (this.#log.length > SOCKET_LOG_FRAMES) this.#log.shift();
  }

  status(): NonNullable<WalletView["following"]> {
    return { connected: this.#connected, shieldedHeight: this.#at.shielded, dustHeight: this.#at.dust, frames: this.#frames, gaps: this.#gaps };
  }

  stop(): void {
    this.#stopped = true;
    this.#setState("stopped");
    if (this.#retry !== undefined) clearTimeout(this.#retry);
    this.#socket?.close();
  }

  #connect(): void {
    if (this.#stopped) return;
    const url = this.wallet.server.replace(/^http/, "ws");
    this.#url = url;
    const socket = this.wallet.platform.openSocket(url);
    this.#socket = socket;
    socket.onopen = () => {
      const topics = ["mod-shielded.generations", ...(this.wallet.dust === undefined ? [] : ["mod-dust.generations"])];
      this.#topics = topics;
      socket.send(JSON.stringify({ type: "subscribe", topics }));
    };
    socket.onmessage = (event) => {
      const raw = String(event.data);
      let frame: { type?: string; messages?: TopicMessage[] };
      try {
        frame = JSON.parse(raw) as { type?: string; messages?: TopicMessage[] };
      } catch {
        // A frame the wallet cannot read is a gap: the next sync catches up through the routes.
        this.#gaps++;
        this.#record({ at: new Date().toISOString(), type: "unreadable", bytes: raw.length, height: null, messages: [] }, raw);
        this.onChange();
        return;
      }
      this.#frame(frame, raw);
    };
    socket.onclose = () => {
      this.#connected = false;
      if (!this.#stopped) this.#setState("connecting");
      this.onChange();
      // After a reconnect nothing is replayed: the next sync reads the files from the counts held.
      if (!this.#stopped) this.#retry = setTimeout(() => this.#connect(), 3000);
    };
    socket.onerror = () => undefined;
  }

  #frame(frame: { type?: string; messages?: TopicMessage[] }, raw: string): void {
    const at = new Date().toISOString();
    const type = typeof frame.type === "string" ? frame.type : "untyped";
    if (frame.type === "subscribed") {
      this.#connected = true;
      this.#setState("connected");
      this.#record({ at, type, bytes: raw.length, height: null, messages: [] }, raw);
      // Whatever was published before the subscription is caught up through the routes.
      void this.#sync();
      return;
    }
    if (frame.type !== "height") {
      this.#record({ at, type, bytes: raw.length, height: null, messages: [] }, raw);
      this.onChange();
      return;
    }
    this.#frames++;
    const records: SocketMessageView[] = [];
    for (const message of frame.messages ?? []) {
      const entries = Object.fromEntries(Object.entries(message.value.entries ?? {}).map(([name, hex]) => [name, Math.floor(String(hex).length / 2)]));
      const record: SocketMessageView = { topic: message.topic, height: message.value.height, entries, outcome: "waiting for the sync" };
      records.push(record);
      // A sync reads the same heights from the routes: a message that arrives while one runs waits for its end.
      if (this.wallet.syncing) this.#waiting.push({ message, record });
      else record.outcome = this.#apply(message);
    }
    this.#record({ at, type, bytes: raw.length, height: records[0]?.height ?? null, messages: records }, raw);
    this.#sinceSync++;
    this.onChange();
    // The schedule does not depend on what the messages brought.
    if (this.#sinceSync >= this.everyHeights) void this.#sync();
  }

  async #sync(): Promise<void> {
    this.#sinceSync = 0;
    await this.wallet.sync();
    this.onChange();
  }

  #shielded(value: TopicMessage["value"]): SocketOutcome {
    const w = this.wallet.shielded;
    // A height the files already hold is left out; one past the next is a gap, which the next sync closes.
    if (this.#at.shielded === null) return "left for the next sync";
    if (value.height <= this.#at.shielded) return "already held";
    if (value.height > this.#at.shielded + 1) {
      this.#gaps++;
      this.#at.shielded = null;
      return "gap";
    }
    const commitments = fromHex(value.entries.commitments ?? "");
    const nullifiers = fromHex(value.entries.nullifiers ?? "");
    const first = w.commitmentsHeld;
    const firstNullifier = w.nullifiersHeld;
    w.commitments = appended(w.commitments, commitments);
    w.nullifiers = appended(w.nullifiers, nullifiers);
    // The new entries are scanned on the device at once; a match waits for the next scheduled sync's call.
    if (commitments.length > 0 && w.state.scanned === first) {
      const keys = this.wallet.keys;
      for (const hit of this.wallet.platform.kernel.scan(commitments, keys.scanSecret)) {
        const entry = commitments.slice(hit * COMMITMENT_ENTRY_BYTES, (hit + 1) * COMMITMENT_ENTRY_BYTES);
        if (this.wallet.platform.kernel.pads(entry.subarray(0, 32), keys.scanSecret) !== null) w.state.candidates.push({ position: first + hit, entry, tries: 0 });
      }
      w.state.scanned += commitments.length / COMMITMENT_ENTRY_BYTES;
    }
    // A spend shows at once, with no request.
    if (nullifiers.length > 0) {
      for (const coin of w.state.coins) {
        const matches = nullifierMatches(nullifiers, fromHex(coin.nullifier, 32), firstNullifier).filter((p) => !coin.spentEntries.includes(p));
        if (matches.length > 0) coin.spentEntries.push(...matches);
      }
    }
    this.#at.shielded = value.height;
    return "applied";
  }

  #dust(value: TopicMessage["value"]): SocketOutcome {
    const w = this.wallet.dust;
    if (w === undefined) return "not a topic of this wallet";
    if (this.#at.dust === null) return "left for the next sync";
    if (value.height <= this.#at.dust) return "already held";
    if (value.height > this.#at.dust + 1) {
      this.#gaps++;
      this.#at.dust = null;
      return "gap";
    }
    const owner = this.wallet.keys.dustPublicKey!;
    const map = fromHex(value.entries["first-coins"] ?? "");
    if (map.length > 0 && w.state.scanned === w.mapHeld) {
      const ownerBytes = new Uint8Array(32);
      for (let i = 0, v = owner; i < 32; i++, v >>= 8n) ownerBytes[i] = Number(v & 0xffn);
      for (const match of firstCoinMatches(map, [ownerBytes], w.mapHeld)) w.state.candidates.push({ index: match.index, tries: 0 });
      w.map = appended(w.map, map);
      w.state.scanned = w.mapHeld;
    } else w.map = appended(w.map, map);
    const changes = fromHex(value.entries["first-coins-changes"] ?? "");
    if (changes.length > 0 && w.state.changesHeld !== undefined) {
      for (const change of firstCoinChangesOf(changes, w.state.chains.map((c) => c.index))) {
        const chain = w.state.chains.find((c) => c.index === change.index)!;
        chain.record = withSpentTime(chain.record, change.spentTime);
      }
      w.state.changesHeld += changes.length / FIRST_COIN_CHANGE_BYTES;
    }
    // The height's spends, as one chunk of the file's format holding them alone: kept as entries, walked at the next sync.
    const spends = fromHex(value.entries.spends ?? "");
    if (spends.length > 0) {
      for (const chunk of decodeSpendChunks(spends)) {
        if (chunk.first !== w.spendsHeld) {
          this.#gaps++;
          return "gap";
        }
        const count = w.spends.prefixes.length;
        const words = new Uint32Array(count + chunk.count);
        words.set(w.spends.prefixes);
        for (let i = 0; i < chunk.count; i++) {
          const at = i * 4;
          words[count + i] = (chunk.prefixes[at]! | (chunk.prefixes[at + 1]! << 8) | (chunk.prefixes[at + 2]! << 16) | (chunk.prefixes[at + 3]! << 24)) >>> 0;
        }
        const times = new Float64Array(count + chunk.count);
        times.set(w.spends.declaredTimes);
        times.set(chunk.declaredTimes, count);
        const positions = new Float64Array(count + chunk.count);
        positions.set(w.spends.positions);
        positions.set(chunk.positions, count);
        w.spends = { first: w.spends.first, prefixes: words, declaredTimes: times, positions, fees: [...w.spends.fees, ...chunk.fees] };
      }
    }
    this.#at.dust = value.height;
    return "applied";
  }
}

export { toHex };
