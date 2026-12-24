/**
 * The wallet: its keys, its shielded and Dust halves, and one path for an incremental update of both against one server
 * (the two at the same time): the files' missing bytes by their tails, the scan of them, then the manifest, the masks
 * and the PIR calls only when the scan found something to read privately (after the wallet's delay in blocks, 0 by
 * default) or the files must get in step with the topic. A sync is that path with its calls at once, whatever the scan
 * found: it runs when the wallet's user asks (opening the wallet, Sync now, opening Send). An update runs when the page
 * comes back after a minute away, when the topic missed a height, about every 10 seconds while the WebSocket is down,
 * and when something a topic message brought is due to be read. What each cost, and the following of new heights
 * through the `generations` topics.
 *
 * A wallet opened from a mnemonic also holds an unshielded half: the outputs of its unshielded address, read from
 * `mod-unshielded` by address (`./sync/unshielded.ts`) at each sync, kept current by the topic `unshielded.changes`
 * and read again after a missed height or a reconnect. A server that does not serve the module leaves the two other
 * halves as they are: the unshielded half says so.
 */

import { addressesOf, clearKeys, keysFromSecret, type WalletKeys } from "./keys.js";
import { fromHex, sha256Hex, toHex } from "./lib/bytes.js";
import {
  answerBytes,
  COMMITMENT_ENTRY_BYTES,
  decodeSpendChunks,
  FIRST_COIN_CHANGE_BYTES,
  FIRST_COIN_MAP_ENTRY_BYTES,
  firstCoinChangesOf,
  firstCoinMatches,
  firstCoinRecordParts,
  NULLIFIER_ENTRY_BYTES,
  nullifierMatches,
  requestBytes,
  servesTable,
  type SpendChunk,
} from "./lib/umbradb.js";
import { ModuleClient, ServerError } from "./net/http.js";
import { NotServed, readChanges, type UnshieldedChanges, UnshieldedClient, UNSHIELDED_TOPIC } from "./net/unshielded.js";
import { Meter, type PhaseCost, type RequestLog } from "./net/meter.js";
import type { Platform, SocketLike } from "./platform/types.js";
import { appended, DEFAULT_OPTIONS, drawStepBack, due, type ModuleUpdate, type SyncContext, type SyncOptions, TargetGone, type UpdateHow } from "./sync/common.js";
import { chainNotSynced, chainValue, changeRecord, dustParameters, type DustSummary, DustWallet, generationInfo, markFound as markFoundDust, updateDust, withChunks } from "./sync/dust.js";
import { deleteUnder } from "./storage/storage.js";
import { notTheFile } from "./sync/files.js";
import { isSpent, markFound as markFoundShielded, readSpendPlaces, type ShieldedCoin, type ShieldedSummary, ShieldedWallet, updateShielded } from "./sync/shielded.js";
import { outputKey, readBlockTimes, readUnshielded, type UnshieldedOutput, type UnshieldedRead, UnshieldedWallet } from "./sync/unshielded.js";
import { MATERIAL_BYTES, MATERIAL_FILES, type MaterialStatus } from "./prove/material.js";
import { ProofStopped, type TestProof } from "./prove/page-prover.js";
import { BalanceRefusal, type BalanceReview, Balances, checkHandBack, earliestTtl, ownRegisteredInputs } from "./send/balance.js";
import { dustLocalState, feeChains } from "./send/dust.js";
import { Holds } from "./send/holds.js";
import { type ProofCall, proofServer } from "./send/prove.js";
import { chooseCoins, coinNotSynced, decodeShieldedAddress, spendable } from "./send/shielded.js";
import { finishRegistration, generatedBy, idleNight, NIGHT, NightTooYoung, registration, REGISTRATION_INPUTS } from "./send/register.js";
import { chooseOutputs, decodeUnshieldedAddress } from "./send/unshielded.js";
import { expiredReason, nodeVerdict, NodeRefusal, type Submission, submitTransaction, withNode, WouldRefuse } from "./send/node.js";
import {
  draftTransfer,
  failureText,
  INTENT_TTL_MS,
  type PreparedTransfer,
  stillGood,
  submitPrepared,
  TransferCancelled,
  type TransferDraft,
  TransferFailure,
  type TransferRequest,
  type TransferReview,
  type TransferSettings,
  type TransferStep,
} from "./send/transfer.js";

/** Preprod's genesis block hash (`reaching-a-server.md`, "The genesis check"). */
export const PREPROD_GENESIS = "df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b";

export interface WalletOptions extends Partial<SyncOptions> {
  /** The network of the wallet's addresses: `preprod` by default. */
  readonly network?: string;
  /** Whether to sync Dust (a wallet opened from a mnemonic does by default). */
  readonly dust?: boolean;
  /**
   * A proof server to prove a transfer at, in place of the prover in the page: the user's own, since it is given the
   * coins' secrets. Without one a transfer is proved where the wallet runs (`Platform.prover`).
   */
  readonly prover?: string;
  /** The threads of the prover in the page; by default as many as it allows. */
  readonly threads?: number;
  /**
   * Where the page's prover fetches a file of its proving material it does not hold, when a proof first needs it (a
   * base URL). Without one, the material is downloaded before the first transfer.
   */
  readonly material?: string;
  /** The node a transfer is submitted to, a WebSocket URL. */
  readonly node?: string;
  /**
   * Blocks to wait before reading what the scan found (the manifest, the masks, the calls of its module), counted from
   * the height it was found at to the height the wallet sees: the topic's, else the `X-Umbra-Height` of the file
   * answers. The same for bytes a topic message brought and bytes read by range. 0 by default: at once.
   */
  readonly delayBlocks?: number;
}

/** A transfer this wallet sent, in public values: kept with the wallet's data. */
export interface SentTransfer {
  readonly hash: string;
  readonly at: string;
  /** Absent in a record of a shielded transfer. */
  readonly kind?: "shielded" | "unshielded";
  /** A registration of Night for Dust: the Night it spends is paid back to this wallet, and no Dust chain pays its fee. */
  readonly registration?: true;
  readonly type: string;
  readonly amount: string;
  readonly to: string;
  /** Specks. */
  readonly fee: string;
  /**
   * The Dust chains that paid the fee, by generation index, in the order taken. A record stored when a fee took one
   * chain (`feeChain`) is read as a list of one (`readTransfers`).
   */
  readonly feeChains?: readonly number[];
  /** Until when the chain takes it: after that, coins it did not spend are free again. */
  readonly goodUntil: string;
  status: "submitted" | "in block" | "finalized" | "refused" | "unknown";
  inBlock?: { readonly hash: string; readonly height: number };
  finalized?: { readonly hash: string; readonly height: number };
  toInBlockMs?: number;
  toFinalizedMs?: number;
  error?: string;
  /** The positions of the coins it spends. Absent in a record stored before they were kept. */
  readonly positions?: readonly number[];
  /** The unshielded outputs it spends, each as its intent hash, a slash and its output number. */
  readonly outputs?: readonly string[];
  /** The change back to this wallet, in base units; null for none. Absent in a record stored before it was kept. */
  readonly change?: string | null;
  /**
   * What the syncs since found, the first finding: a sync saw its coins spent, or the chain stopped taking it before
   * one did and its coins are free again. Absent until either.
   */
  settled?: "spent" | "expired";
}

/** A sent transfer's record as stored: one stored when a fee took one chain names it in `feeChain`. */
type StoredTransfer = SentTransfer & { readonly feeChain?: number };

/** The sent transfers' records as stored, each with its fee's chains as a list: one chain (`feeChain`) a list of one. */
export function readTransfers(stored: readonly StoredTransfer[] | undefined): SentTransfer[] {
  return (stored ?? []).map(({ feeChain, ...record }) => (feeChain === undefined || record.feeChains !== undefined ? record : { ...record, feeChains: [feeChain] }));
}

/** The last full and incremental syncs' reports as stored with the wallet's data; one of another format counts as none. */
interface SavedReports {
  readonly format: 1;
  readonly full?: SyncReport;
  readonly incremental?: SyncReport;
}

/** How old the last sync may be for a transfer to be prepared from it without syncing again. */
const SYNC_FRESH_MS = 3 * 60 * 1000;
/** How old the last sync may be for a registration of Night to be dated at its time without syncing again. */
const REGISTER_FRESH_MS = 15_000;
/** How many times a transfer is built: once, and again after each of two expired roots. */
const SEND_BUILDS = 3;
/**
 * The most syncs a draft runs for the paths of the coins it uses (Decision 8 of spec 00105). In each, the module of
 * anything not synced reads every group the wallet lacks, in as many padded calls as they take, and the target height
 * moves at most 5 times, as in every sync.
 */
const PATH_SYNCS = 3;

/**
 * Something a draft would use that is not synced: its module, what it is (a coin, a Dust chain, or the module itself:
 * not served, or its half with no private read passed) and why, in words.
 */
interface Unsynced {
  readonly module: "shielded" | "dust";
  readonly what: "coin" | "chain" | "module";
  readonly why: string;
}

/** The coins (by position) and Dust chains (by generation index) held out of selections now. */
interface HeldCoins {
  readonly positions: ReadonlySet<number>;
  readonly chains: ReadonlySet<number>;
}

/** The syncs a draft ran for its paths so far, over all its rounds, and the last one's failure. */
interface PathSyncs {
  syncs: number;
  failed?: string | undefined;
}

/**
 * What a draft uses that is still not synced after the syncs for its paths (Decision 8 of spec 00105): each coin (by
 * position) or chain (by generation index) and why, the syncs run and the last one's failure.
 */
class NotSynced extends Error {
  override readonly name = "NotSynced";

  constructor(
    readonly missing: readonly Unsynced[],
    readonly syncs: number,
    readonly failed: string | undefined,
  ) {
    super(missing.map((m) => m.why).join("; ") + NotSynced.#after(syncs, failed === undefined ? "" : `; the last failed: ${failed}`));
  }

  /**
   * The same for a dApp's page, which is not told the positions of the wallet's coins or the indexes of its Dust chains,
   * nor a sync's failure (it may name them): how many of each are not synced, a module not served, the syncs, and
   * whether the last failed.
   */
  get forPage(): string {
    const count = (what: Unsynced["what"], noun: string): string[] => {
      const n = this.missing.filter((m) => m.what === what).length;
      return n === 0 ? [] : [`${n} ${noun}${n === 1 ? "" : "s"} not synced`];
    };
    const parts = [...this.missing.filter((m) => m.what === "module").map((m) => m.why), ...count("coin", "coin"), ...count("chain", "Dust chain")];
    return parts.join("; ") + NotSynced.#after(this.syncs, this.failed === undefined ? "" : ", the last of which failed");
  }

  static #after(syncs: number, last: string): string {
    return syncs === 0 ? "" : ` (after ${syncs} sync${syncs === 1 ? "" : "s"} for the paths${last})`;
  }
}

/** A draft's answer that it uses something not synced (`Wallet.#draftSynced`): the syncs for its paths run first. */
const NEEDS_SYNC = Symbol("needs a sync");

/** A transfer's step Paths, as `Wallet.#draftSynced` tells of its syncs. */
interface PathsStep {
  /** The first sync for the paths starts. */
  readonly start: () => void;
  /** The syncs ended: the draft follows (`refused` false), or what is still not synced refuses it. */
  readonly end: (syncs: number, refused: boolean) => void;
}
/** Why a transfer whose Dust spend's time passed before its submission is built again, in the node's own reason's words. */
const EXPIRED_DUST = "its Dust spend is outside the time the chain takes it";

/** What a transfer would spend, from what the wallet holds now: worked out with no request and no proof. */
export interface SendPlan {
  readonly kind: "shielded" | "unshielded";
  readonly type: string;
  readonly amount: string;
  readonly to: string;
  /** The coins a shielded transfer would spend; none for an unshielded one. */
  readonly inputs: readonly { readonly position: number; readonly value: string }[];
  /** The outputs an unshielded transfer would spend; none for a shielded one. */
  readonly outputs: readonly { readonly intentHash: string; readonly outputNo: number; readonly value: string }[];
  readonly change: string | null;
  /**
   * The height whose Zswap root the coins' paths lead to now; a sync before the transfer moves it. For an unshielded
   * transfer, the height its outputs are synced to.
   */
  readonly rootHeight: number | null;
  /**
   * The proofs it needs, by the ledger's circuit: one Zswap spend a coin spent, one Zswap output a new coin (the
   * payment, the change), one Dust spend for the fee. An unshielded transfer needs the Dust spend's alone.
   */
  readonly proofs: Readonly<Record<string, number>>;
}

/**
 * How long the last proof of each circuit took in the page's prover, by the ledger's key location, with the threads
 * and the time of the latest: an estimate of the next transfer's. Kept in the store.
 */
export interface LastProof {
  readonly circuits: Readonly<Record<string, number>>;
  readonly threads: number;
  readonly at: string;
}

/** The time a transfer's proofs would take, from the last proof of each circuit; undefined when one was never made. */
export function estimateProofs(last: LastProof | null, proofs: Readonly<Record<string, number>>): number | undefined {
  if (last === null) return undefined;
  let ms = 0;
  for (const [circuit, count] of Object.entries(proofs)) {
    const one = last.circuits[circuit];
    if (one === undefined) return undefined;
    ms += one * count;
  }
  return ms;
}

/** How a transfer is proved, for the page. */
export interface ProvingView {
  /** `page`: the prover in the page; `server`: the proof server set. */
  readonly kind: "page" | "server";
  readonly server: string | null;
  /** Why the page cannot prove; null when it can. */
  readonly unavailable: string | null;
  readonly material: MaterialStatus & { readonly of: number; readonly total: number };
  readonly threads: number;
  readonly maxThreads: number;
  readonly memoryBytes: number;
  readonly last: LastProof | null;
  readonly tests: readonly TestProof[];
  readonly testing: boolean;
}

const LAST_PROOF = "prover/last";

/** A transfer's steps so far, the sync before its draft first, and what was said of its builds. */
export interface SendProgress {
  readonly steps: readonly TransferStep[];
  readonly notes: readonly string[];
}
export type OnSendStep = (progress: SendProgress) => void;

/** A transfer from its review to its submission: what was asked, and its latest build. */
interface Sending {
  readonly request: TransferRequest;
  /** How many times it was built. */
  builds: number;
  /** One note a build after the first: why it was built again. */
  readonly notes: string[];
  /** The latest build's steps before the draft's own: its sync, when it made one. */
  lead: TransferStep[];
  draft: TransferDraft;
  review: TransferReview;
  /** Whether its checks were started. */
  started: boolean;
  cancelled: boolean;
  /** Why its checks failed, as thrown: the text for a dApp's page may be in it (`TransferFailure.forPage`). */
  failure?: unknown;
}

/**
 * What one sync or update did and cost. A sync (`first`, `incremental`) reads the files, the manifests, the masks and
 * makes the calls; an `update` reads the files' missing bytes and scans them, and goes on to a module's manifest when it
 * found something due to read or must get in step, to its masks and calls only for something due to read.
 */
export interface SyncReport {
  readonly startedAt: string;
  /** Its own time from start to end, in ms: its two halves run at once, so the phases' times add up to more. */
  readonly wallMs: number;
  readonly kind: "first" | "incremental" | "update";
  readonly scanner: string;
  readonly phases: readonly PhaseCost[];
  readonly totals: Omit<PhaseCost, "phase" | "note" | "at">;
  /** Every request sent, in order: what the server received. */
  readonly requests: readonly RequestLog[];
  readonly shielded?: ShieldedSummary;
  readonly dust?: DustSummary;
  /**
   * What it read of the unshielded outputs, when it read them. A failure of that read is here and not in `error`: the
   * shielded and Dust halves' results stand without it.
   */
  readonly unshielded?: UnshieldedSummary;
  readonly log: readonly string[];
  readonly error?: string;
}

/** A sync's read of the unshielded outputs: what the server answered, or why there is nothing. */
export interface UnshieldedSummary {
  /** Whether the server serves `mod-unshielded`; null when the read failed before that was known. */
  readonly served: boolean | null;
  readonly read?: UnshieldedRead;
  readonly error?: string;
}

/** One unshielded output, for the page. */
export interface OutputView {
  readonly intentHash: string;
  readonly outputNo: number;
  readonly type: string;
  readonly value: string;
  readonly height: number;
  readonly txIndex: number;
  readonly blockTime: string | null;
  readonly spent: boolean;
  readonly spentHeight?: number;
  readonly spentTransaction?: number;
  /** The hash of a transfer this wallet sent that spends it, until a row shows it spent. */
  readonly sentIn?: string;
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
  /**
   * Whether the server serves `mod-shielded` and `mod-dust`: null until a height was asked of the module, false when it
   * answered `404`. A module not served is shown unavailable; the other parts of the wallet sync without it.
   */
  readonly served: { readonly shielded: boolean | null; readonly dust: boolean | null };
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
    /**
     * The most Dust the wallet's Night generates, in specks: each chain whose Night is not spent at its Night value
     * times the Dust parameters' ratio, as the wallet SDK reports a chain's cap.
     */
    readonly cap: string;
    readonly at: string;
    readonly pending: number;
  } | null;
  /** The unshielded half; null for a wallet opened from a Zswap seed, which has no unshielded key. */
  readonly unshielded: {
    /** The address its rows are asked by, 32 bytes in hex. */
    readonly address: string;
    /** Whether the server serves `mod-unshielded`: null until a read was answered or refused. */
    readonly served: boolean | null;
    /** Why the last read failed; null when it passed or the module is not served. */
    readonly problem: string | null;
    /** The height the rows are synced to; null before the first read. */
    readonly height: number | null;
    readonly outputs: readonly OutputView[];
    /** By token type: the sum of the rows with no spent height, and of those a transfer may spend now. */
    readonly balances: readonly { readonly type: string; readonly value: string; readonly spendable: string }[];
    /** The topic's subscription on the socket now: `none` when there is no socket or no answer yet. */
    readonly topic: "none" | "subscribed" | "refused";
    /** Whether the rows are at a height the topic's next frame follows. */
    readonly inStep: boolean;
    readonly lastRead: (UnshieldedRead & { readonly at: string }) | null;
  } | null;
  /**
   * The wallet's Night that generates no Dust, which a registration would make generate it: how many outputs, their
   * sum in base units, the specks the one that generated most would have generated at the last Dust sync's time (what
   * a registration's fee is taken from), and how many more Night outputs the next sync has to settle. Null when it
   * cannot be told: no unshielded or Dust key, or no sync of both yet.
   */
  readonly idleNight: { readonly outputs: number; readonly value: string; readonly generated: string; readonly later: number; readonly registering: boolean } | null;
  readonly parameters: Record<string, unknown> | null;
  /**
   * Sending: where it proves and submits, the transfer under review (its checks running, failed, or passed and
   * waiting for its confirmation), and those sent.
   */
  readonly send: {
    readonly prover: string | null;
    readonly proving: ProvingView;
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
  readonly following: {
    readonly connected: boolean;
    /** Whether the files are at a known height that the topic's next message follows. */
    readonly inStep: boolean;
    readonly shieldedHeight: number | null;
    readonly dustHeight: number | null;
    readonly frames: number;
    readonly gaps: number;
  } | null;
  /** The WebSocket to the topics and what it brought: null until one is opened; kept, as stopped, after a stop. */
  readonly socket: SocketView | null;
  /**
   * Blocks left before an update reads privately what the scan found: the wallet's delay counted from the height the
   * oldest of it was found at, against the last height the wallet saw; 0 when it is due. Null when nothing found waits
   * for its delay (nothing is incoming, or what is was read once by a call and not settled).
   */
  readonly readIn: number | null;
}

/** What became of a topic's message. */
export type SocketOutcome = "applied" | "already held" | "gap" | "out of step" | "waiting for the wallet" | "not a topic of this wallet" | "incomplete, read by the route";

/**
 * One message of a frame: its topic, its height, the bytes of each of its entries, and what became of it. For
 * `unshielded.changes` the entries are `created` and `spent`, each with its number of rows.
 */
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
  /** Whether the files are at a known height that the topic's next message follows: then the wallet sends nothing. */
  readonly inStep: boolean;
  /** Updates run while the socket was down: the files' tails, about every 10 seconds. */
  readonly tailReads: number;
  /** Updates run with the socket up to put the files back in step. A private read made in step counts in neither. */
  readonly steps: number;
  /** Blocks the wallet waits before reading what the scan found. */
  readonly delayBlocks: number;
  /** The subscription to `unshielded.changes` on this socket, and the height the unshielded rows are synced to. */
  readonly unshieldedTopic: "none" | "subscribed" | "refused";
  readonly unshieldedHeight: number | null;
  /** The last frames, oldest first. */
  readonly log: readonly SocketFrameView[];
  /** The last frame as received, cut after 2,000 characters. */
  readonly lastFrame: string;
}

/** How many frames the socket's log keeps. */
const SOCKET_LOG_FRAMES = 50;
/** How many sync reports a wallet keeps, the last ones. */
const SYNC_REPORTS_KEPT = 60;

const describe = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/** Two modules' work at the same time, the second absent for a wallet with no Dust; the first failure is thrown once both ended. */
async function both(a: (() => Promise<void>) | undefined, b: (() => Promise<void>) | undefined): Promise<void> {
  const results = await Promise.allSettled([a?.(), b?.()]);
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed !== undefined) throw failed.reason;
}

export class Wallet {
  readonly shielded: ShieldedWallet;
  readonly dust: DustWallet | undefined;
  /** The unshielded half; absent for a wallet opened from a Zswap seed. */
  readonly unshielded: UnshieldedWallet | undefined;
  /** The reads of the unshielded routes, one at a time; frames that arrive during one wait for its end. */
  #unshieldedQueue: Promise<unknown> = Promise.resolve();
  #unshieldedWork = 0;
  readonly reports: SyncReport[] = [];
  /**
   * The last sync of kind `first` (the wallet's first, or the first after its data was deleted), the last of kind
   * `incremental` (a read of where coins were spent is not one), and the last update: kept apart from the last 60
   * reports, which an update about every 10 seconds fills in ten minutes. The two syncs' are stored with the wallet's
   * data.
   */
  lastFull: SyncReport | undefined;
  lastIncremental: SyncReport | undefined;
  lastUpdate: SyncReport | undefined;
  parameters: Record<string, unknown> | null = null;
  readonly options: SyncOptions;
  readonly network: string;
  /** Blocks to wait before reading what the scan found (`WalletOptions.delayBlocks`). */
  readonly delayBlocks: number;
  readonly prover: string | undefined;
  readonly node: string | undefined;
  /** The transfer whose checks passed and that is not submitted yet: held in memory only. */
  prepared: PreparedTransfer | undefined;
  /** The transfer whose figures are known and whose checks have not passed: waiting for them, running them, or failed. */
  #reviewing: Sending | undefined;
  /** What `prepared` was built from: a submission whose Dust spend's time has passed builds it again. */
  #preparedFrom: Sending | undefined;
  transfers: SentTransfer[] = [];
  /** Rises at each `cancelSend`: a transfer being sent in one call (`send`) sees that it was cancelled. */
  #sendRun = 0;
  /** The page's prover: the time of its last proof of each circuit. */
  #lastProof: LastProof | null = null;
  #syncedAt: number | undefined;
  #prefix: string;
  #syncing: Promise<SyncReport> | undefined;
  /** Whether a registration of Night for Dust is under way. */
  #registering = false;
  /** The wallet's work on its files, one at a time: a sync, the topic's tail reads, a step. */
  #queue: Promise<unknown> = Promise.resolve();
  #follow: Follow | undefined;
  /**
   * The height the topic's files are at, per module, when known: after a sync or an update that left them exactly at a
   * manifest's counts, and after each message applied. A topic message applies only when its height is the next one.
   */
  readonly filesAt: { shielded: number | null; dust: number | null } = { shielded: null, dust: null };
  /** Syncs and updates waiting or running. */
  #work = 0;
  /** The last height the wallet saw (the topic's, a manifest's, the file answers' `X-Umbra-Height`): its block clock. */
  height: number | undefined;
  /** The last socket's record, kept after a stop. */
  #stoppedSocket: SocketView | undefined;
  /** What the transactions handed out unsubmitted hold: left out of later selections. */
  readonly holds = new Holds();
  /** Balances drafted and waiting for their approval; each holds its Dust chain. */
  readonly #balances = new Balances(this.holds);
  /** The work that selects coins and hands out transactions, one at a time: transfers and balances. */
  #coinWork: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly platform: Platform,
    readonly server: string,
    readonly keys: WalletKeys,
    options: WalletOptions,
    prefix: string,
  ) {
    this.network = options.network ?? "preprod";
    this.delayBlocks = Math.max(0, Math.floor(options.delayBlocks ?? 0));
    this.prover = options.prover;
    this.node = options.node;
    if (platform.prover !== undefined && options.threads !== undefined) platform.prover.threads = Math.max(1, Math.min(platform.prover.maxThreads, Math.round(options.threads)));
    if (platform.prover !== undefined) platform.prover.material.source = options.material?.trim() || undefined;
    this.#prefix = prefix;
    this.options = {
      ...DEFAULT_OPTIONS,
      ...Object.fromEntries(Object.entries(options).filter(([k, v]) => v !== undefined && !["network", "dust", "prover", "threads", "material", "node", "delayBlocks"].includes(k))),
      // One step back for every file of both modules, drawn afresh for a first sync and never stored.
      stepBackDays: options.stepBackDays ?? (options.startDate === undefined ? 0 : drawStepBack()),
    };
    this.shielded = new ShieldedWallet(platform.storage, `${prefix}/shielded`);
    this.dust = keys.dust !== undefined && options.dust !== false ? new DustWallet(platform.storage, `${prefix}/dust`) : undefined;
    this.unshielded = keys.unshieldedAddress === undefined ? undefined : new UnshieldedWallet(platform.storage, `${prefix}/unshielded`, keys.unshieldedAddress, addressesOf(keys, this.network).unshielded!);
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
    await wallet.unshielded?.load();
    wallet.transfers = readTransfers(await platform.storage.get<StoredTransfer[]>(`${prefix}/transfers`));
    // The last syncs' reports, shown before this session's first sync ends: none for a value this build cannot read.
    const saved = await platform.storage.get<SavedReports>(`${prefix}/reports`).catch(() => undefined);
    if (saved?.format === 1) {
      wallet.lastFull = saved.full;
      wallet.lastIncremental = saved.incremental;
    }
    const last = await platform.storage.get<LastProof>(LAST_PROOF).catch(() => undefined);
    wallet.#lastProof = last !== undefined && typeof last.circuits === "object" ? last : null;
    await platform.prover?.material.refresh();
    return wallet;
  }

  /**
   * Runs `body` once the wallet's other work on its files has ended: syncs, updates and a draft's last check with its
   * draft never overlap.
   */
  #exclusive<T>(body: () => Promise<T>): Promise<T> {
    this.#work++;
    const run = this.#queue.then(body, body).finally(() => {
      this.#work--;
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Whether a sync is waiting or running. */
  get syncing(): boolean {
    return this.#syncing !== undefined;
  }

  /**
   * Whether a sync, an update or a draft's last check with its draft is waiting or running: the topics' messages wait
   * for it to end.
   */
  get busy(): boolean {
    return this.#work > 0;
  }

  /**
   * Whether the server serves `mod-shielded` and `mod-dust`: null until a height was asked of the module, false when it
   * answered `404`. A sync asks again; an update leaves a module not served out.
   */
  readonly served: { shielded: boolean | null; dust: boolean | null } = { shielded: null, dust: null };

  /** Whether an earlier session left a synced state. */
  get synced(): boolean {
    return this.shielded.state.manifest !== null;
  }

  /** Whether a read of the unshielded routes is waiting or running: the topic's frames wait for it to end. */
  get unshieldedBusy(): boolean {
    return this.#unshieldedWork > 0;
  }

  /**
   * One read of the unshielded outputs, after any other: every page of `outputs` and the changes since for a wallet
   * that holds none, the changes since the synced height otherwise. It never throws: a server without the module
   * leaves `served` false, any other failure is the half's `problem`, and the shielded and Dust halves are not touched.
   * Returns what the read did, for a sync's report.
   */
  readUnshielded(meter: Meter = new Meter(this.platform.now)): Promise<UnshieldedSummary | undefined> {
    const half = this.unshielded;
    if (half === undefined) return Promise.resolve(undefined);
    this.#unshieldedWork++;
    const run = this.#unshieldedQueue
      .then(() => this.#readUnshielded(half, meter))
      .finally(() => {
        this.#unshieldedWork--;
        this.#follow?.afterUnshielded();
      });
    this.#unshieldedQueue = run.catch(() => undefined);
    return run;
  }

  async #readUnshielded(half: UnshieldedWallet, meter: Meter): Promise<UnshieldedSummary> {
    try {
      const read = await meter.phase("unshielded", async (note) => {
        const done = await readUnshielded(new UnshieldedClient(this.server, this.platform.fetch, meter), half);
        note(`${done.kind === "outputs" ? "every output, then the changes since" : "the changes since the synced height"}: ${done.rows} row${done.rows === 1 ? "" : "s"} in ${done.pages} page${done.pages === 1 ? "" : "s"}, at height ${done.height}`);
        return done;
      });
      half.served = true;
      half.problem = null;
      this.height = Math.max(this.height ?? 0, read.height);
      await this.#settleSent("unshielded");
      return { served: true, read };
    } catch (e) {
      if (e instanceof NotServed) {
        half.served = false;
        half.problem = null;
        return { served: false };
      }
      half.problem = describe(e);
      return { served: half.served, error: half.problem };
    }
  }

  /** After a frame of the topic changed rows: they are saved, and a transfer whose outputs now show spent is settled. */
  async unshieldedChanged(): Promise<void> {
    await this.unshielded?.save();
    await this.#settleSent("unshielded");
  }

  #context(module: "mod-shielded" | "mod-dust", meter: Meter, log: string[], waitsBeyondCommitted = true): SyncContext {
    const note = (text: string): void => void log.push(`${module}: ${text}`);
    return {
      platform: this.platform,
      client: new ModuleClient(this.server, module, this.platform.fetch, meter, { waitsBeyondCommitted, onBusy: note }),
      meter,
      keys: this.keys,
      options: this.options,
      log: note,
    };
  }

  /**
   * A sync of both modules: the update path with its calls at once, whatever the scan found and whatever the delay. It
   * runs on its user's request (opening the wallet, Sync now, opening Send, Save and sync, Resync). A sync already
   * waiting or running is joined, not doubled.
   */
  sync(onPhase?: (phases: readonly PhaseCost[]) => void): Promise<SyncReport> {
    this.#syncing ??= this.#exclusive(() => this.#run("sync", { tails: true }, onPhase)).finally(() => {
      this.#syncing = undefined;
    });
    return this.#syncing;
  }

  /**
   * The sync a draft runs for the paths of the coins it uses (Decision 8 of spec 00105): a sync in which the group
   * tables of `modules` read every group the wallet lacks, in as many padded calls as they take
   * (`UpdateHow.allPaths`); the other module syncs as any sync does. It starts after the sync under way; a sync asked
   * for while it runs joins it.
   */
  async #syncPaths(modules: ReadonlySet<Unsynced["module"]>): Promise<SyncReport> {
    while (this.#syncing !== undefined) await this.#syncing.catch(() => undefined);
    const run: Promise<SyncReport> = this.#exclusive(() => this.#run("sync", { tails: true, allPaths: modules })).finally(() => {
      if (this.#syncing === run) this.#syncing = undefined;
    });
    this.#syncing = run;
    return run;
  }

  /**
   * What a draft would use that is not synced (Decision 8 of spec 00105), each with its module and why; empty when
   * everything is. A shielded transfer's coins are chosen as its draft chooses them, among those that can be spent once
   * synced (`spendable`). The Dust is every chain that can pay a fee (not in a transfer sent, not held) and every chain
   * found and not checked yet (a candidate), for every draft: each pays its fee in Dust, and the draft chooses among all
   * of them; a Dust half no private read of which passed yet (an update that started it again after a new ledger era
   * and did not read privately) is one entry, whatever its scan found. A module the server stopped serving (`404`)
   * cannot be synced: it is one entry. `held`: the coins and chains held, as the draft is given them.
   */
  #notSynced(request: TransferRequest | undefined, held: HeldCoins): Unsynced[] {
    const out: Unsynced[] = [];
    if (request !== undefined && (request.kind ?? "shielded") === "shielded") {
      let coins: ShieldedCoin[] = [];
      try {
        coins = chooseCoins(spendable(this.shielded, request.type, held.positions), request.amount);
      } catch {
        // The coins do not hold the amount: the draft says so.
      }
      if (coins.length > 0 && this.served.shielded === false) {
        out.push({ module: "shielded", what: "module", why: "the server does not serve mod-shielded (404): the coins cannot be synced" });
      } else {
        for (const coin of coins) {
          const why = coinNotSynced(this.shielded, coin);
          if (why !== undefined) out.push({ module: "shielded", what: "coin", why: `the coin at position ${coin.position}: ${why}` });
        }
      }
    }
    const dust = this.dust;
    const height = dust?.state.manifest?.height;
    if (dust !== undefined) {
      if (this.served.dust === false) {
        if (dust.state.chains.length + dust.state.candidates.length > 0) out.push({ module: "dust", what: "module", why: "the server does not serve mod-dust (404): the Dust chains cannot be synced" });
      } else if (height === undefined) {
        // Which chains can pay is known only once a private read of the Dust half passed: its scan's finds are checked there.
        out.push({ module: "dust", what: "module", why: "the wallet's Dust has not synced yet" });
      } else {
        for (const chain of dust.state.chains) {
          if (chain.sentIn !== undefined || held.chains.has(chain.index)) continue;
          const why = chainNotSynced(chain, height);
          if (why !== undefined) out.push({ module: "dust", what: "chain", why: `Dust chain ${chain.index}: ${why}` });
        }
        for (const candidate of dust.state.candidates) out.push({ module: "dust", what: "chain", why: `Dust chain ${candidate.index}: found, its first coin not checked yet` });
      }
    }
    return out;
  }

  /**
   * Syncs what a draft would use, `missing` as its last check found it, until all of it is synced (`#notSynced`),
   * whatever the age of the last sync: a sync for the paths of the modules concerned (`#syncPaths`), then the check
   * again, the shielded coins chosen again. The syncs of the draft's every round count in `run`: at most
   * {@link PATH_SYNCS}, whether they failed (a server error, a target that moved more than 5 times) or passed and left
   * something unsynced (a group whose answer failed its check); none for a module the server does not serve. What is
   * still not synced then is the draft's last check's to refuse (`#draftSynced`). Waiting for a sync is never a reason
   * to refuse.
   */
  async #syncFor(request: TransferRequest | undefined, run: PathSyncs, missing: readonly Unsynced[]): Promise<void> {
    while (this.#canSync(missing, run)) {
      const report = await this.#syncPaths(new Set(missing.map((m) => m.module)));
      run.syncs++;
      run.failed = report.error;
      missing = this.#notSynced(request, this.#heldCoins());
    }
  }

  /** Whether a sync for the paths of `missing` may still run: the bound not reached, and each module served. */
  #canSync(missing: readonly Unsynced[], run: PathSyncs): boolean {
    return missing.length > 0 && run.syncs < PATH_SYNCS && missing.every((m) => this.served[m.module] !== false);
  }

  /**
   * A draft of what `request` uses (none: a dApp's fee, the Dust alone), with all of it synced (Decision 8 of spec
   * 00105). The last check (`#notSynced`) and the draft run in one step of the wallet's work (`#exclusive`): no sync or
   * update runs between them, the follower's messages that wait are applied before the check, and one that arrives
   * during the draft waits for its end. So nothing following applies, such as a chain's Night record rewritten, comes
   * between the check and the draft; the check and the draft are given the same coins and chains held, taken once at
   * `now`. `draft` is told whether something is not synced and answers {@link NEEDS_SYNC} when it would use it: the
   * syncs for the paths then run (`#syncFor`, told to `paths`), and the step again. The syncs of every round count
   * against the one bound. Only a step's own check refuses, once no sync may run: throws `NotSynced`.
   */
  async #draftSynced<T>(
    request: TransferRequest | undefined,
    draft: (unsynced: boolean, held: HeldCoins) => T | typeof NEEDS_SYNC | Promise<T | typeof NEEDS_SYNC>,
    paths?: PathsStep,
    now: () => number = Date.now,
  ): Promise<T> {
    const run: PathSyncs = { syncs: 0 };
    let started = false;
    for (;;) {
      const step = await this.#exclusive(async (): Promise<{ readonly value: T } | { readonly missing: readonly Unsynced[] }> => {
        try {
          this.#follow?.applyWaiting();
          const held = this.#heldCoins(now());
          const missing = this.#notSynced(request, held);
          if (started && missing.length === 0) paths?.end(run.syncs, false);
          const value = await draft(missing.length > 0, held);
          if (value !== NEEDS_SYNC) return { value };
          if (missing.length === 0) throw new Error("the draft asked for a sync though everything it uses is synced");
          return { missing };
        } finally {
          // The messages that arrived during the draft are applied after it.
          this.#follow?.afterWork(false);
        }
      });
      if ("value" in step) return step.value;
      if (!started) paths?.start();
      started = true;
      if (!this.#canSync(step.missing, run)) {
        paths?.end(run.syncs, true);
        throw new NotSynced(step.missing, run.syncs, run.failed);
      }
      await this.#syncFor(request, run, step.missing);
    }
  }

  /**
   * An incremental update of both modules, at the same time: the files' missing bytes and the scan (unless `tails` is
   * false: a topic message in step brought them), then per module the manifest when something it found is due to be
   * read or its files must get in step with the topic (the socket is up and they are out of step), and the masks and
   * calls only for something due to read. `height` is the height the wallet sees, when the topic gave it.
   */
  update(options: { readonly tails?: boolean; readonly height?: number } = {}, onPhase?: (phases: readonly PhaseCost[]) => void): Promise<SyncReport> {
    return this.#exclusive(() => this.#run("update", { tails: options.tails ?? true, ...(options.height === undefined ? {} : { height: options.height }) }, onPhase));
  }

  /** Blocks left before the private read of what was found (`WalletView.readIn`). */
  get readIn(): number | null {
    const found = [this.shielded.state.foundAt, this.dust?.state.foundAt].filter((height): height is number => height !== undefined);
    if (found.length === 0) return null;
    return this.height === undefined ? 0 : Math.max(0, Math.min(...found) + this.delayBlocks - this.height);
  }

  /** Whether something a module found is due to be read at `height`, after the wallet's delay. */
  due(height: number | undefined): boolean {
    return due(this.shielded.state.foundAt, height, this.delayBlocks) || due(this.dust?.state.foundAt, height, this.delayBlocks);
  }

  /**
   * The target height T of a sync or an update that no topic message gave one: the server's height now (the
   * `X-Umbra-Height` of a first answer), never below a height the wallet holds its files at (a server behind that is
   * answered `409` and waited for). Not the heights the topic's frames named (`height`, the clock the delay is counted
   * against): a frame may name a height no server reached.
   */
  async #targetHeight(meter: Meter, recheck = false): Promise<number | undefined> {
    return meter.phase("height", async (note) => {
      // The height of `mod-shielded`, or of `mod-dust` on a server without it. A module that answers `404` is not
      // served: undefined when neither is.
      const ask = async (key: "shielded" | "dust", module: "mod-shielded" | "mod-dust", file: string): Promise<number | undefined> => {
        if (!recheck && this.served[key] === false) return undefined;
        try {
          const height = await new ModuleClient(this.server, module, this.platform.fetch, meter).serverHeight(file);
          this.served[key] = true;
          return height;
        } catch (e) {
          if (!notServed(e)) throw e;
          this.served[key] = false;
          return undefined;
        }
      };
      const served = (await ask("shielded", "mod-shielded", "commitments")) ?? (this.dust === undefined ? undefined : await ask("dust", "mod-dust", "spends"));
      if (served === undefined) {
        note(`the server serves ${this.dust === undefined ? "no mod-shielded" : "neither mod-shielded nor mod-dust"}: no file is read`);
        return undefined;
      }
      const target = Math.max(served, this.shielded.state.filesHeight ?? 0, this.dust?.state.filesHeight ?? 0);
      note(`the server at ${served}: every file is read as of height ${target}`);
      return target;
    });
  }

  /**
   * The one path of a sync and an update, for both modules at the same time, each on a lane of the meter: every file
   * of both read as of one target height T, and when T is no longer served (it left the window, or a file's bytes of
   * T are gone), both again as of a newer T, at most 5 times. A module makes its private read once a run: one that made
   * it at T moves its files to the newer T as an update that found nothing does. A module whose pass fails is left as
   * it was before that pass, in memory (`snapshot`, `restore`) and in storage (a pass writes at its last step, in one
   * change); the other's result stands.
   */
  async #run(
    kind: "sync" | "update",
    given: { readonly tails: boolean; readonly height?: number; readonly allPaths?: ReadonlySet<"shielded" | "dust"> },
    onPhase?: (phases: readonly PhaseCost[]) => void,
  ): Promise<SyncReport> {
    const meter = new Meter(this.platform.now);
    const log: string[] = [];
    const startedAt = new Date().toISOString();
    const started = this.platform.now();
    const reportKind: SyncReport["kind"] = kind === "update" ? "update" : this.synced ? "incremental" : "first";
    let shielded: ModuleUpdate<ShieldedSummary> | undefined;
    let dust: ModuleUpdate<DustSummary> | undefined;
    let error: string | undefined;
    const timer = onPhase === undefined ? undefined : setInterval(() => onPhase(meter.phases), 250);
    // The unshielded outputs, beside the two modules, on a lane of its own: at every sync, and at an update while the
    // topic does not keep them current. Its failure is its own (`readUnshielded` never throws).
    const unshieldedRead = kind === "sync" || (this.unshielded?.served !== false && this.#follow?.unshieldedInStep !== true) ? this.readUnshielded(meter.lane()) : undefined;
    let unshielded: UnshieldedSummary | undefined;
    try {
      const asked = given.height ?? (await this.#targetHeight(meter, kind === "sync"));
      // Neither module served: no file is read, and the unshielded half is the run.
      if (asked !== undefined) {
        let target = asked;
        let tails = given.tails;
        // A missed message's height is not waited for beyond the server's committed height: a frame may name a height no
        // server reached, or one of another server behind the same address. The server's own height is then taken.
        let waits = !(given.tails && given.height !== undefined);
        const privateDone = new Set<"shielded" | "dust">();
        /** A pass's result over the module's earlier one of this run: the summary and reasons of its private read are kept. */
        const over = <S extends { readonly calls: boolean }>(earlier: ModuleUpdate<S> | undefined, now: ModuleUpdate<S>): ModuleUpdate<S> =>
          earlier?.summary?.calls === true && now.summary?.calls !== true ? { ...now, summary: earlier.summary, reasons: earlier.reasons } : now;
        for (let attempt = 0; ; attempt++) {
          const how = (module: "shielded" | "dust"): UpdateHow => ({
            sync: kind === "sync",
            tails,
            delay: kind === "sync" ? 0 : this.delayBlocks,
            target,
            privateRead: !privateDone.has(module),
            ...(given.allPaths?.has(module) === true ? { allPaths: true } : {}),
          });
          // Both modules at the same time; a failure of one does not hide the other's result.
          // A module the server does not serve is left out; one that answers `404` now is not served from here on.
          const dustWallet = this.served.dust === false ? undefined : this.dust;
          const shieldedServed = this.served.shielded !== false;
          const before = { shielded: this.shielded.snapshot(), dust: dustWallet?.snapshot() };
          const [s, d] = await Promise.allSettled([
            shieldedServed ? updateShielded(this.#context("mod-shielded", meter.lane(), log, waits), this.shielded, how("shielded")) : Promise.resolve(undefined),
            dustWallet === undefined ? Promise.resolve(undefined) : Promise.resolve().then(() => updateDust(this.#context("mod-dust", meter.lane(), log, waits), dustWallet, how("dust"))),
          ]);
          for (const [key, result] of [["shielded", s], ["dust", d]] as const) {
            if (result.status === "rejected" && notServed(result.reason)) {
              this.served[key] = false;
              log.push(`${key}: the server does not serve mod-${key} (404)`);
            } else if (result.status === "fulfilled" && result.value !== undefined) this.served[key] = true;
          }
          if (s.status === "fulfilled") {
            if (s.value !== undefined) {
              shielded = over(shielded, s.value);
              this.filesAt.shielded = s.value.filesAt ?? null;
              if (s.value.summary?.calls === true) privateDone.add("shielded");
            }
          } else {
            // What the failed pass read is not kept: the half is as before it, at the height its files were at.
            this.shielded.restore(before.shielded);
            if (notTheFile(s.reason)) this.filesAt.shielded = null;
          }
          if (d.status === "fulfilled") {
            if (d.value !== undefined) {
              dust = over(dust, d.value);
              this.filesAt.dust = d.value.filesAt ?? null;
              if (d.value.summary?.calls === true) privateDone.add("dust");
            }
          } else {
            dustWallet?.restore(before.dust!);
            if (notTheFile(d.reason)) this.filesAt.dust = null;
          }
          const gone = [s, d].flatMap((r) => (r.status === "rejected" && r.reason instanceof TargetGone ? [r.reason] : []));
          if (gone.length > 0 && attempt < 5) {
            const ahead = gone.find((g) => g.ahead && g.latest !== undefined);
            if (ahead !== undefined) {
              // T was a message's, above the server's committed height: the server's own, never below the files' height.
              target = Math.max(ahead.latest!, this.shielded.state.filesHeight ?? 0, this.dust?.state.filesHeight ?? 0);
              waits = true;
            } else {
              // A newer T for both modules, every file read as of it.
              const latest = Math.max(...gone.map((g) => g.latest ?? 0));
              target = Math.max(target + 1, latest > 0 ? latest : ((await this.#targetHeight(meter)) ?? target + 1));
            }
            tails = true;
            log.push(`${gone.map((g) => g.message).join("; ")}: every file read again as of height ${target}`);
            continue;
          }
          const errors: string[] = [];
          if (s.status === "rejected" && !notServed(s.reason)) errors.push(`shielded: ${describe(s.reason)}`);
          if (d.status === "rejected" && !notServed(d.reason)) errors.push(`dust: ${describe(d.reason)}`);
          if (errors.length > 0) error = errors.join("; ");
          break;
        }
      }
      for (const result of [shielded, dust]) if (result?.height !== undefined) this.height = Math.max(this.height ?? 0, result.height);
      const calls = shielded?.summary?.calls === true || dust?.summary?.calls === true;
      if (calls) {
        // The ledger parameters, read with every read of the tables: how long a path stays valid, and the fee prices.
        await meter.phase("parameters", async (note) => {
          try {
            this.parameters = await new ModuleClient(this.server, "mod-shielded", this.platform.fetch, meter).parameters();
            note(`shieldedRootTtl ${String(this.parameters.shieldedRootTtl)} s`);
          } catch (e) {
            note(`not read: ${(e as Error).message}`);
          }
        });
      }
      if (error === undefined && calls) {
        if (kind === "sync") this.#syncedAt = Date.now();
        await this.#settleSent();
      }
      const found = [...(shielded?.reasons ?? []).map((r) => `shielded: ${r}`), ...(dust?.reasons ?? []).map((r) => `dust: ${r}`)];
      if (kind === "update" && found.length > 0) log.push(`read privately: ${found.join("; ")}`);
    } catch (e) {
      error = describe(e);
    } finally {
      unshielded = await unshieldedRead;
      if (timer !== undefined) clearInterval(timer);
      this.#follow?.afterWork(kind === "sync");
    }
    const report: SyncReport = {
      startedAt,
      wallMs: this.platform.now() - started,
      kind: reportKind,
      scanner: this.platform.scannerName,
      phases: meter.phases,
      totals: meter.totals(),
      requests: meter.requests,
      ...(shielded?.summary === undefined ? {} : { shielded: shielded.summary }),
      ...(dust?.summary === undefined ? {} : { dust: dust.summary }),
      ...(unshielded === undefined ? {} : { unshielded }),
      log,
      ...(error === undefined ? {} : { error }),
    };
    await this.#keep(report);
    onPhase?.(meter.phases);
    return report;
  }

  /**
   * Keeps a report, and only the last {@link SYNC_REPORTS_KEPT}: a wallet that syncs at every height makes one every
   * few seconds. A sync's or an update's (`sync`; not a read of where coins were spent) is kept apart too, as the last
   * of its kind, and a sync's is saved with the wallet's data: a write that fails is not the sync's failure.
   */
  async #keep(report: SyncReport, sync = true): Promise<void> {
    this.reports.push(report);
    if (this.reports.length > SYNC_REPORTS_KEPT) this.reports.splice(0, this.reports.length - SYNC_REPORTS_KEPT);
    if (!sync) return;
    if (report.kind === "update") {
      this.lastUpdate = report;
      return;
    }
    if (report.kind === "first") this.lastFull = report;
    else this.lastIncremental = report;
    const saved: SavedReports = { format: 1, ...(this.lastFull === undefined ? {} : { full: this.lastFull }), ...(this.lastIncremental === undefined ? {} : { incremental: this.lastIncremental }) };
    await this.platform.storage.set(`${this.#prefix}/reports`, saved).catch(() => undefined);
  }

  /** Reads, on demand, where the spent coins were spent (the nullifier table). */
  async readSpendPlaces(): Promise<SyncReport> {
    const meter = new Meter(this.platform.now);
    const log: string[] = [];
    const startedAt = new Date().toISOString();
    const started = this.platform.now();
    let error: string | undefined;
    try {
      await readSpendPlaces(this.#context("mod-shielded", meter, log), this.shielded);
    } catch (e) {
      error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    }
    const report: SyncReport = { startedAt, wallMs: this.platform.now() - started, kind: "incremental", scanner: this.platform.scannerName, phases: meter.phases, totals: meter.totals(), requests: meter.requests, log, ...(error === undefined ? {} : { error }) };
    await this.#keep(report, false);
    return report;
  }

  /** Saves the files the topic's messages grew, between syncs. */
  saveFiles(): Promise<void> {
    return this.#exclusive(async () => {
      await this.shielded.saveFiles();
      await this.dust?.saveFiles();
      // The height the frames moved the unshielded rows to.
      if (this.unshielded !== undefined && this.unshielded.state.height !== null) await this.unshielded.save();
    });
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
    if (this.prover === undefined) {
      const inPage = this.platform.prover;
      if (inPage === undefined) throw new Error("no prover: this platform has none of its own, and no proof server is set");
      if (inPage.unavailable !== undefined) throw new Error(inPage.unavailable);
      // With a source set, a file not held is fetched when the prover asks for it.
      if (!inPage.material.complete && inPage.material.source === undefined) throw new Error(`the prover needs its proving material: ${inPage.material.status.files} of ${MATERIAL_FILES.length} files are held`);
    }
    return { network: this.network, ...(this.prover === undefined ? {} : { prover: this.prover }), ...(this.node === undefined ? {} : { node: this.node }) };
  }

  /** How a transfer is proved: the prover in the page with its material and last proofs, or the proof server set. */
  #proving(): ProvingView {
    const inPage = this.platform.prover;
    const status: MaterialStatus = inPage?.material.status ?? { files: 0, bytes: 0, source: null, downloading: null, problem: "" };
    return {
      kind: this.prover === undefined ? "page" : "server",
      server: this.prover ?? null,
      unavailable: inPage === undefined ? "this platform has no prover of its own" : (inPage.unavailable ?? null),
      material: { ...status, of: MATERIAL_FILES.length, total: MATERIAL_BYTES },
      threads: inPage?.threads ?? 0,
      maxThreads: inPage?.maxThreads ?? 0,
      memoryBytes: inPage?.memoryBytes ?? 0,
      last: this.#lastProof,
      tests: inPage?.tests ?? [],
      testing: inPage?.testing ?? false,
    };
  }

  /** Keeps the time of proofs just made in the page, the last of each circuit: the next transfer's estimate. */
  async #keepLastProof(calls: readonly ProofCall[]): Promise<void> {
    const inPage = this.platform.prover;
    if (inPage === undefined || calls.length === 0) return;
    const circuits = { ...(this.#lastProof?.circuits ?? {}) };
    for (const call of calls) circuits[call.circuit] = call.ms;
    this.#lastProof = { circuits, threads: inPage.threads, at: new Date().toISOString() };
    await this.platform.storage.set(LAST_PROOF, this.#lastProof).catch(() => undefined);
  }

  /** Downloads what is missing of the proving material from `source`; `onChange` follows it. */
  async downloadMaterial(source: string, onChange?: () => void): Promise<void> {
    const inPage = this.platform.prover;
    if (inPage === undefined) throw new Error("this platform has no prover of its own");
    await inPage.material.download(source, onChange);
  }

  /** Deletes the proving material held, and ends the prover that held it in memory. */
  async deleteMaterial(): Promise<void> {
    const inPage = this.platform.prover;
    if (inPage === undefined) return;
    inPage.stop("the proving material was deleted");
    await inPage.material.delete();
  }

  /** Ends the proof under way in the page, a test transaction's or a transfer's. */
  stopProver(): void {
    this.platform.prover?.stop();
  }

  /**
   * Proves the two test transactions, of made-up keys, one after the other: for each its time, the threads, the
   * prover's memory and the hash of what was proved. Nothing of the wallet is in them, and nothing is sent anywhere.
   */
  async proveTests(onChange?: () => void): Promise<void> {
    const inPage = this.platform.prover;
    if (inPage === undefined) throw new Error("this platform has no prover of its own");
    if (inPage.unavailable !== undefined) throw new Error(inPage.unavailable);
    if (!inPage.material.complete) throw new Error(`the prover needs its proving material: ${inPage.material.status.files} of ${MATERIAL_FILES.length} files are held`);
    if (inPage.testing) return;
    inPage.testing = true;
    const { ledger } = this.platform;
    try {
      const transactions = await inPage.testTransactions();
      inPage.tests = transactions.map((t): TestProof => ({ name: t.name, label: t.label, state: "waiting", proofs: 0, ms: 0, threads: inPage.threads, memoryBytes: 0, hash: null, bytes: null, error: "" }));
      inPage.testProved.clear();
      onChange?.();
      let stopped = false;
      for (const [at, transaction] of transactions.entries()) {
        const put = (change: Partial<TestProof>): void => {
          inPage.tests = inPage.tests.map((t, i) => (i === at ? { ...t, ...change } : t));
          onChange?.();
        };
        if (stopped) {
          put({ state: "stopped" });
          continue;
        }
        put({ state: "running", threads: inPage.threads });
        const calls: ProofCall[] = [];
        const started = this.platform.now();
        try {
          const unproven = ledger.Transaction.deserialize("signature", "pre-proof", "pre-binding", transaction.bytes);
          const proven = await unproven.prove(inPage.provider(calls), ledger.CostModel.initialCostModel());
          const bound = proven.bind();
          const bytes = bound.serialize();
          inPage.testProved.set(transaction.name, bytes);
          put({ state: "done", proofs: calls.length, ms: this.platform.now() - started, memoryBytes: inPage.memoryBytes, hash: bound.transactionHash(), bytes: bytes.length });
          await this.#keepLastProof(calls);
        } catch (e) {
          stopped = e instanceof ProofStopped;
          put({ state: stopped ? "stopped" : "failed", ms: this.platform.now() - started, error: stopped ? "" : e instanceof Error ? e.message : String(e) });
        }
      }
    } finally {
      inPage.testing = false;
      onChange?.();
    }
  }

  /**
   * What a transfer would spend, from what the wallet holds now: the coins, the change, the root's height and how
   * many proofs it needs. No request is made and nothing is proved; throws what is wrong with the request.
   */
  planSend(request: TransferRequest): SendPlan {
    if (request.kind === "unshielded") {
      const half = this.unshielded;
      if (half === undefined) throw new Error("the wallet has no unshielded key: it was opened from a Zswap seed");
      if (half.served === false) throw new Error("the server does not serve unshielded tokens (mod-unshielded)");
      decodeUnshieldedAddress(request.to, this.network);
      const outputs = chooseOutputs(half.spendable(request.type), request.amount);
      const spent = outputs.reduce((n, o) => n + o.value, 0n);
      const change = spent - request.amount;
      return {
        kind: "unshielded",
        type: request.type,
        amount: request.amount.toString(),
        to: request.to.trim(),
        inputs: [],
        outputs: outputs.map((o) => ({ intentHash: o.intentHash, outputNo: o.outputNo, value: o.value.toString() })),
        change: change === 0n ? null : change.toString(),
        rootHeight: half.state.height,
        proofs: { "midnight/dust/spend": 1 },
      };
    }
    decodeShieldedAddress(request.to, this.network);
    const coins = chooseCoins(spendable(this.shielded, request.type, this.#heldCoins().positions), request.amount);
    const spent = coins.reduce((n, c) => n + c.value, 0n);
    if (spent < request.amount) throw new Error("the wallet's coins that can be spent now do not hold that amount");
    const change = spent - request.amount;
    return {
      kind: "shielded",
      type: request.type,
      amount: request.amount.toString(),
      to: request.to.trim(),
      inputs: coins.map((c) => ({ position: c.position, value: c.value.toString() })),
      outputs: [],
      change: change === 0n ? null : change.toString(),
      rootHeight: this.shielded.state.manifest?.height ?? null,
      proofs: { "midnight/zswap/spend": coins.length, "midnight/zswap/output": change === 0n ? 1 : 2, "midnight/dust/spend": 1 },
    };
  }

  /** The transfer under review or prepared, in public values; null for none. */
  get reviewed(): TransferReview | null {
    return this.prepared?.review ?? this.#reviewing?.review ?? null;
  }

  /**
   * One build of a transfer: a sync when the last one is older than a few minutes or read no ledger parameters (as
   * the wallet does when it opens), or whatever its age with `force` (a build after an expired root: new paths), then,
   * whatever its age, the syncs for the paths of the coins and the Dust the draft uses (step `Paths`), then the draft,
   * in one step with the last check (`#draftSynced`). The fee is priced with that sync's ledger parameters and dated at
   * its Dust height. The sync is the build's first step. A refusal for what could not be synced carries its words for a
   * dApp's page (`TransferFailure.forPage`).
   */
  async #build(request: TransferRequest, settings: TransferSettings, force: boolean, notes: readonly string[], onStep?: OnSendStep): Promise<{ lead: TransferStep[]; draft: TransferDraft }> {
    const lead: TransferStep[] = [];
    const tell = (steps: readonly TransferStep[]): void => onStep?.({ steps: [...lead, ...steps], notes });
    const stale = this.#syncedAt === undefined || Date.now() - this.#syncedAt > SYNC_FRESH_MS || typeof this.parameters?.parameters !== "string";
    try {
      if (force || stale) {
        const note = force ? "a new sync, for new paths" : this.#syncedAt === undefined ? "no sync had passed yet" : "the last sync was older than 3 minutes";
        const started = this.platform.now();
        lead.push({ step: "Sync", state: "running", ms: 0, note: "" });
        tell([]);
        const report = await this.sync();
        lead[0] = { step: "Sync", state: report.error === undefined ? "done" : "failed", ms: this.platform.now() - started, note: report.error === undefined ? note : "" };
        tell([]);
        if (report.error !== undefined) throw new Error(report.error);
      }
      if (typeof this.parameters?.parameters !== "string") throw new Error("the server gave no ledger parameters: the fee cannot be priced");
      // Every coin and Dust chain the draft uses is synced before it, however fresh the last sync (Decision 8): step
      // Paths whenever something is not synced, and the last check in the draft's own step.
      let paths = { at: -1, started: 0 };
      const draft = await this.#draftSynced(
        request,
        (unsynced, held) => {
          if (unsynced) return NEEDS_SYNC;
          // An unshielded transfer spends from the rows of the last sync: a read of them that failed is the build's failure.
          if (request.kind === "unshielded" && this.unshielded?.problem != null) throw new Error(`the unshielded outputs could not be read: ${this.unshielded.problem}`);
          const parameters = this.parameters?.parameters;
          if (typeof parameters !== "string") throw new Error("the server gave no ledger parameters: the fee cannot be priced");
          return draftTransfer(this.platform, this.keys, this.shielded, this.dust, { ...settings, held }, request, parameters, tell, this.unshielded);
        },
        {
          start: () => {
            paths = { at: lead.push({ step: "Paths", state: "running", ms: 0, note: "" }) - 1, started: this.platform.now() };
            tell([]);
          },
          end: (syncs, refused) => {
            const ms = this.platform.now() - paths.started;
            lead[paths.at] = refused ? { step: "Paths", state: "failed", ms, note: "" } : { step: "Paths", state: "done", ms, note: `${syncs} sync${syncs === 1 ? "" : "s"} for the paths of the coins and Dust the transfer uses` };
            tell([]);
          },
        },
      );
      return { lead, draft };
    } catch (e) {
      // The draft's own steps are lost with it: the sync's says whether it was the one that failed.
      throw new TransferFailure(failureText(lead, e), e instanceof NotSynced ? failureText(lead, new Error(e.forPage)) : undefined);
    }
  }

  /**
   * Starts a transfer's review: the coins and their paths, and the fee. Returns its figures, with the checks still to
   * run (`checkSend`).
   */
  async reviewSend(request: TransferRequest, onStep?: OnSendStep): Promise<TransferReview> {
    this.#transferSettings();
    this.cancelSend();
    return this.#review(request, onStep);
  }

  async #review(request: TransferRequest, onStep?: OnSendStep): Promise<TransferReview> {
    const settings = this.#transferSettings();
    if (this.#syncing !== undefined) await this.#syncing;
    const notes: string[] = [];
    const { lead, draft } = await this.#build(request, settings, false, notes, onStep);
    this.#reviewing = { request, builds: 1, notes, lead, draft, review: draft.review, started: false, cancelled: false };
    return draft.review;
  }

  /**
   * Builds the transfer again from a new sync, after the chain moved past the state it was built against (`reason`).
   * Three builds at most.
   */
  async #buildAgain(sending: Sending, settings: TransferSettings, reason: string, onStep?: OnSendStep): Promise<void> {
    if (sending.builds >= SEND_BUILDS) throw new TransferFailure(`The root expired again (${reason}) after ${SEND_BUILDS} builds: nothing was submitted. Try again later.`);
    sending.notes.push(`The transfer was built against a state the chain has moved past: ${reason}. It is built and proved again from a new sync.`);
    const { lead, draft } = await this.#build(sending.request, settings, true, sending.notes, onStep);
    if (sending.cancelled) throw new TransferCancelled();
    sending.builds += 1;
    sending.lead = lead;
    sending.draft = draft;
    sending.review = draft.review;
  }

  /**
   * Runs the checks of a transfer's draft to their end. A verdict of the node that names a state the chain has moved
   * past is not a refusal: the transfer is built again from a new sync and checked again.
   */
  async #finish(sending: Sending, settings: TransferSettings, onStep?: OnSendStep): Promise<PreparedTransfer> {
    for (;;) {
      const tell = (steps: readonly TransferStep[]): void => onStep?.({ steps: [...sending.lead, ...steps], notes: sending.notes });
      try {
        return await sending.draft.finish(tell);
      } catch (e) {
        const reason = e instanceof WouldRefuse ? expiredReason(e.verdict) : undefined;
        if (reason === undefined || sending.cancelled) throw new TransferFailure(failureText(sending.draft.review.steps, e));
        await this.#buildAgain(sending, settings, reason, onStep);
      }
    }
  }

  /**
   * Runs the checks of the transfer under review: the root against the node, the proofs, the well-formedness check,
   * the node's verdict. Nothing reaches the chain. Returns the review, passed or failed (`problem` is the whole text);
   * a transfer cancelled while its checks ran is dropped.
   */
  async checkSend(onStep?: OnSendStep): Promise<TransferReview> {
    const reviewing = this.#reviewing;
    if (reviewing === undefined || reviewing.started) throw new Error("no transfer waits for its checks");
    reviewing.started = true;
    const settings = this.#transferSettings();
    try {
      const prepared = await this.#finish(reviewing, settings, (progress) => {
        // The steps of a transfer that was cancelled are still told: its last one, as cancelled.
        if (this.#reviewing === reviewing || reviewing.cancelled) onStep?.(progress);
      });
      if (this.#reviewing === reviewing) {
        this.#reviewing = undefined;
        this.prepared = prepared;
        this.#preparedFrom = reviewing;
      }
      if (this.prover === undefined) await this.#keepLastProof(prepared.review.proofs);
      return prepared.review;
    } catch (e) {
      reviewing.review = { ...reviewing.review, checks: "failed", problem: e instanceof Error ? e.message : String(e) };
      reviewing.failure = e;
      return reviewing.review;
    }
  }

  /** A transfer's review and its checks in one call: returns once it can be submitted, or throws the first refusal. */
  async prepareSend(request: TransferRequest, onStep?: OnSendStep): Promise<TransferReview> {
    await this.reviewSend(request, onStep);
    const reviewing = this.#reviewing;
    const review = await this.checkSend(onStep);
    if (review.checks !== "passed") {
      this.cancelSend();
      // A build again that failed (an expired root) keeps its text for a dApp's page.
      if (reviewing?.failure instanceof TransferFailure) throw reviewing.failure;
      throw new Error(review.problem ?? "the transfer's checks failed");
    }
    return review;
  }

  /**
   * A transfer built, proved and checked as `prepareSend` does it, and handed out unsubmitted. Its coins and its Dust
   * chain are held (`holds`) until a sync sees it on chain, the chain can no longer take it, or the holds are released.
   * Its refusal goes to a dApp's page: what could not be synced is counted, no coin position or chain index named
   * (`TransferFailure.forPage`).
   */
  prepareTransaction(request: TransferRequest, onStep?: OnSendStep): Promise<PreparedTransfer> {
    return this.#oneAtATime(async () => {
      try {
        await this.prepareSend(request, onStep);
      } catch (e) {
        throw e instanceof TransferFailure && e.forPage !== undefined ? new TransferFailure(e.forPage) : e;
      }
      const prepared = this.prepared;
      this.cancelSend();
      if (prepared === undefined) throw new Error("the transfer was cancelled before it was prepared");
      const chains = (this.dust?.state.chains ?? []).filter((c) => prepared.chains.includes(c.index));
      const sealed = this.platform.ledger.Transaction.deserialize("signature", "proof", "binding", prepared.bytes);
      this.holds.add(`transfer ${prepared.hash}`, {
        chains: chains.map((chain) => ({ index: chain.index, nonce: chain.last.nonce })),
        positions: prepared.positions,
        until: Math.min(Date.parse(prepared.review.goodUntil), earliestTtl(sealed)),
      });
      return prepared;
    });
  }

  /** Runs `body` once the coin work before it ended: what one selects is held before the next selects. */
  #oneAtATime<T>(body: () => Promise<T>): Promise<T> {
    const run = this.#coinWork.then(body, body);
    this.#coinWork = run.catch(() => undefined);
    return run;
  }

  /** The coins and Dust chains held now, after the holds that ended at `now` or with the last sync are let go. */
  #heldCoins(now: number = Date.now()): HeldCoins {
    this.holds.settle(this.shielded.state.coins, this.dust?.state.chains ?? [], now);
    return { positions: this.holds.positions(), chains: this.holds.chains() };
  }

  /**
   * Reads a dApp's proven, unbound transaction, checks it and prices its Dust fee: what it does and costs, for the
   * approval, under an id that `finishBalance` or `dropBalance` takes. The Dust chains that pay are held from now on;
   * none is taken when the Dust the transaction carries pays the whole fee.
   * Syncs first when the last sync is older than a few minutes, as a transfer does, and, when the fee takes a chain,
   * the Dust chains not synced (`#draftSynced`). Throws a `BalanceRefusal`.
   */
  draftBalance(transaction: Uint8Array, now: Date = new Date()): Promise<BalanceReview> {
    return this.#oneAtATime(async () => {
      const stale = this.#syncedAt === undefined || now.getTime() - this.#syncedAt > SYNC_FRESH_MS || typeof this.parameters?.parameters !== "string";
      if (stale) {
        const report = await this.sync();
        if (report.error !== undefined) throw new BalanceRefusal("InternalError", `the sync before balancing failed: ${report.error}`);
      }
      // The check before the transaction goes back takes the creation time of this wallet's NIGHT its registrations let
      // pay a fee, and whether it generates Dust, from the wallet's rows (Decision 10). NIGHT the rows do not hold yet
      // (a frame missed since the last sync) is read as a catch-up reads it; a row without its block time (a topic's
      // message gives none) or without the flag is read now.
      const half = this.unshielded;
      const registered = half === undefined ? [] : ownRegisteredInputs(this.platform.ledger, transaction, this.keys.unshieldedVerifyingKey);
      if (half !== undefined && registered.length > 0) {
        const wanted = registered.map((i) => ({ intentHash: i.intentHash.toLowerCase(), outputNo: i.outputNo }));
        const held = new Set(half.state.outputs.map(outputKey));
        if (wanted.some((w) => !held.has(outputKey(w)))) await this.readUnshielded();
        let failure: unknown;
        try {
          await readBlockTimes(new UnshieldedClient(this.server, this.platform.fetch), half, wanted);
        } catch (e) {
          failure = e;
        }
        const keys = new Set(wanted.map(outputKey));
        const rows = half.state.outputs.filter((o) => keys.has(outputKey(o)));
        // Without a block time the check counts the NIGHT's Dust as 0 and refuses: said now, before the approval.
        if (failure !== undefined && rows.some((o) => o.blockTime === null)) {
          throw new BalanceRefusal("InternalError", `the creation time of this wallet's NIGHT the transaction registers could not be read: ${describe(failure)}`);
        }
        // NIGHT that already generates Dust counts 0 toward an allowance on chain; a server without
        // `core-dust-generations` gives no flag that says so: refused before anything is held (Decision 11).
        if (rows.some((o) => o.registeredForDustGeneration === undefined)) {
          if (failure !== undefined) throw new BalanceRefusal("InternalError", `whether this wallet's NIGHT the transaction registers already generates Dust could not be read: ${describe(failure)}`);
          throw new BalanceRefusal("InvalidRequest", "the server does not say which NIGHT already generates Dust, so this transaction's fee allowance cannot be checked");
        }
      }
      // The Dust chains that can pay are synced before a draft whose fee takes one, however fresh the last sync
      // (Decision 8). Each draft tells whether it does: with something not synced, it stops at `needsSync` exactly when
      // the fee takes a chain, before anything is held, and the syncs for the paths run; a transaction whose own Dust
      // pays its fee is drafted without a sync. The last check and the draft run in one step of the wallet's work
      // (`#draftSynced`). What is still not synced after the syncs refuses the balance, in words for the dApp's page:
      // how many chains, no index (`NotSynced.forPage`).
      const needsSync = new BalanceRefusal("InternalError", "this wallet's Dust is not synced");
      try {
        return await this.#draftSynced(
          undefined,
          (unsynced) => {
            try {
              return this.#draftBalanceNow(transaction, now, unsynced ? needsSync : undefined);
            } catch (e) {
              if (e === needsSync) return NEEDS_SYNC;
              throw e;
            }
          },
          undefined,
          () => now.getTime(),
        );
      } catch (e) {
        if (!(e instanceof NotSynced)) throw e;
        throw new BalanceRefusal("InternalError", `this wallet's Dust could not be synced to pay the fee: ${e.forPage}`);
      }
    });
  }

  /**
   * `draftBalance`'s draft from the wallet as it is now; `notSynced` is raised when the fee takes a chain, before the
   * want of a Dust sync it covers.
   */
  #draftBalanceNow(transaction: Uint8Array, now: Date, notSynced: BalanceRefusal | undefined): BalanceReview {
    const dust = this.dust;
    const manifest = dust?.state.manifest ?? null;
    if (this.shielded.state.manifest === null) throw new BalanceRefusal("InternalError", "the wallet has not synced yet");
    if (typeof this.parameters?.parameters !== "string") throw new BalanceRefusal("InternalError", "the server gave no ledger parameters: the fee cannot be priced");
    const { ledger } = this.platform;
    const parameters = ledger.LedgerParameters.deserialize(fromHex(this.parameters.parameters.replace(/^0x/, "")));
    // Raised only when the fee takes a chain: a transaction whose own Dust pays its fee needs none of this wallet's.
    const unavailable =
      dust === undefined
        ? new BalanceRefusal("InternalError", "the wallet has no Dust key: it cannot pay a fee")
        : (notSynced ?? (manifest === null ? new BalanceRefusal("InternalError", "the wallet has not synced yet") : undefined));
    this.#heldCoins(now.getTime());
    return this.#balances.draft(
      {
        ledger,
        keys: this.keys,
        network: this.network,
        chains: (held) => (dust === undefined ? [] : feeChains(ledger, this.keys, dust, held)),
        localFor: (from) => dustLocalState(ledger, this.keys, dust!, from.chain),
        parameters,
        graceSeconds: manifest === null ? parameters.dust.dustGracePeriodSeconds : BigInt(manifest.parameters!.dustGracePeriodSeconds),
        ...(unavailable === undefined ? {} : { unavailable }),
        outputs: this.#checkedRows(),
      },
      transaction,
      now,
    );
  }

  /**
   * The unshielded rows the draft of a dApp's fee and the check before its hand-back count registered NIGHT from: a row
   * that does not say whether its NIGHT generates Dust (one that came after the draft, from a server without
   * `core-dust-generations`) is left out, so its NIGHT counts 0 (Decision 11).
   */
  #checkedRows(): UnshieldedOutput[] {
    return (this.unshielded?.state.outputs ?? []).filter((o) => o.registeredForDustGeneration !== undefined);
  }

  /**
   * Proves the drafted balance's part with the wallet's prover (the page's, or the proof server set), merges it with
   * the dApp's transaction, binds and checks it, and returns it serialized; with no part of the wallet's, binds and
   * checks the dApp's transaction as it is. It holds its Dust chains until a sync sees it on chain or the chain can no
   * longer take it; a failure lets them go.
   */
  finishBalance(id: string): Promise<Uint8Array> {
    return this.#oneAtATime(async () => {
      this.#heldCoins();
      const { ledger } = this.platform;
      const calls: ProofCall[] = [];
      // No prover is asked for when the Dust the transaction carries pays the whole fee: nothing is proved.
      let settings: TransferSettings | undefined;
      if (this.#balances.proves(id)) {
        try {
          settings = this.#transferSettings();
        } catch (error) {
          this.#balances.drop(id);
          throw error;
        }
      }
      const provider =
        settings === undefined ? undefined : settings.prover !== undefined ? proofServer(ledger, this.platform.fetch, settings.prover, this.platform.now, calls) : this.platform.prover!.provider(calls);
      // A blank state holds no contract: the dApp's contract proofs are the chain's to verify. It holds the NIGHT this
      // wallet's registrations in the transaction let pay a fee, at the creation times of this wallet's unshielded rows
      // (`#checkedRows`).
      const outputs = this.#checkedRows();
      const sealed = await this.#balances.finish(ledger, id, provider, (tx, parameters) =>
        checkHandBack(ledger, tx, { network: this.network, parameters, now: new Date(), nightKey: this.keys.unshieldedVerifyingKey, outputs }),
      );
      if (settings !== undefined && settings.prover === undefined) await this.#keepLastProof(calls);
      return sealed.serialize();
    });
  }

  /** Drops a drafted balance (its approval was refused): its Dust chains are free again. */
  dropBalance(id: string): void {
    this.#balances.drop(id);
  }

  /** Lets go of everything the transactions handed out hold, and of the balances waiting: their connection ended. */
  releaseHolds(): void {
    this.#balances.releaseAll();
  }

  /**
   * Submits a finished transaction, serialized, to the node and follows it as a transfer's submission is followed: to
   * finality, or to its block when finality does not come in time. Throws the node's refusal (`NodeRefusal`), or an
   * error naming the node's report when it drops the transaction.
   */
  async submitTransaction(transaction: Uint8Array, onStatus?: (status: string) => void): Promise<Submission> {
    const node = this.node;
    if (node === undefined) throw new Error("no node is set to submit to");
    return withNode(this.platform.openSocket, node, (connection, answered) =>
      submitTransaction(connection, transaction, {
        now: this.platform.now,
        onStatus: (status) => {
          answered();
          onStatus?.(status);
        },
      }),
    );
  }

  /**
   * Drops the transfer under review: nothing was sent. Checks that run stop before their next step; one under way (a
   * proof at the proof server) ends on its own and its result is dropped. A submission that started is not stopped.
   */
  cancelSend(): void {
    this.#sendRun += 1;
    const reviewing = this.#reviewing;
    if (reviewing !== undefined) {
      reviewing.cancelled = true;
      reviewing.draft.cancel();
    }
    this.prepared = undefined;
    this.#preparedFrom = undefined;
    this.#reviewing = undefined;
  }

  /**
   * A whole transfer in one call, as Send now runs it: the sync when the last one is old, the build, the root against
   * the node, the proofs, the check, the node's verdict, then the submission. `onStep` follows every step. A
   * `cancelSend` before the submission starts ends it with nothing submitted; throws a `TransferFailure` whose message
   * is the whole text for the user when it ends before its submission.
   */
  async send(request: TransferRequest, onStatus?: (status: string) => void, onStep?: OnSendStep): Promise<SentTransfer> {
    const cancelled = "Cancelled: nothing was submitted, and no coin is marked spent.";
    this.cancelSend();
    const run = this.#sendRun;
    try {
      await this.#review(request, onStep);
    } catch (e) {
      throw e instanceof TransferFailure ? e : new TransferFailure(failureText([], e));
    }
    if (this.#sendRun !== run) {
      this.cancelSend();
      throw new TransferFailure(cancelled);
    }
    const review = await this.checkSend(onStep);
    if (review.checks !== "passed") {
      const was = this.#sendRun !== run;
      this.cancelSend();
      throw new TransferFailure(was ? cancelled : (review.problem ?? "A check failed. Nothing was submitted."));
    }
    if (this.#sendRun !== run || this.prepared === undefined) {
      this.cancelSend();
      throw new TransferFailure(cancelled);
    }
    return this.submitSend(onStatus, onStep);
  }

  /**
   * Submits the prepared transfer to the node and follows it to finality. The coins and the Dust coins it spends are
   * marked from the moment the node takes it, so the wallet does not offer them again before a sync sees them spent.
   *
   * A transfer whose Dust spend's time has passed since its review is built, proved and checked again from a new
   * sync first (`onStep` follows it, and `cancelSend` stops it); the submission is the last step, "Submit".
   */
  async submitSend(onStatus?: (status: string) => void, onStep?: OnSendStep): Promise<SentTransfer> {
    let prepared = this.prepared;
    const sending = this.#preparedFrom;
    if (prepared === undefined) throw new Error("no transfer is prepared");
    const settings = this.#transferSettings();
    this.prepared = undefined;
    this.#preparedFrom = undefined;
    if (sending !== undefined && !stillGood(prepared.review.goodUntil, Date.now())) {
      // Under review again while it is rebuilt: the view shows its new figures, and a cancel reaches it.
      this.#reviewing = sending;
      try {
        await this.#buildAgain(sending, settings, EXPIRED_DUST, onStep);
        prepared = await this.#finish(sending, settings, onStep);
      } catch (e) {
        throw e instanceof TransferFailure ? e : new TransferFailure(failureText([], e));
      } finally {
        if (this.#reviewing === sending) this.#reviewing = undefined;
      }
    }
    const before = [...(sending?.lead ?? []), ...prepared.review.steps];
    const notes = sending?.notes ?? [];
    const started = this.platform.now();
    const submit = (state: TransferStep["state"], note: string): void =>
      onStep?.({ steps: [...before, { step: "Submit", state, ms: state === "running" ? 0 : this.platform.now() - started, note }], notes });
    submit("running", "");
    const tx = prepared;
    const r = tx.review;
    const record: SentTransfer = {
      hash: tx.hash,
      at: new Date().toISOString(),
      ...(r.kind === "unshielded" ? { kind: r.kind } : {}),
      type: r.type,
      amount: r.amount,
      to: r.to,
      fee: r.fee,
      feeChains: [...tx.chains],
      goodUntil: r.goodUntil,
      status: "unknown",
      positions: [...tx.positions],
      ...(tx.outputs.length === 0 ? {} : { outputs: [...tx.outputs] }),
      change: r.change,
    };
    let taken = false;
    const mark = (hash: string | undefined) => {
      for (const coin of this.shielded.state.coins) if (tx.positions.includes(coin.position)) hash === undefined ? delete coin.sentIn : (coin.sentIn = hash);
      // The unshielded outputs it spends: pending from the moment the node takes it, until a row shows them spent.
      for (const output of this.unshielded?.state.outputs ?? []) if (tx.outputs.includes(outputKey(output))) hash === undefined ? delete output.sentIn : (output.sentIn = hash);
      for (const chain of this.dust?.state.chains ?? []) if (tx.chains.includes(chain.index)) hash === undefined ? delete chain.sentIn : (chain.sentIn = hash);
    };
    try {
      const sent = await submitPrepared(this.platform, settings, tx, (status) => {
        if (!taken) {
          taken = true;
          record.status = "submitted";
          mark(tx.hash);
        }
        submit("running", status);
        onStatus?.(status);
      });
      record.status = sent.finalized !== null ? "finalized" : sent.inBlock !== null ? "in block" : "submitted";
      if (sent.inBlock !== null) record.inBlock = sent.inBlock;
      if (sent.finalized !== null) record.finalized = sent.finalized;
      if (sent.toInBlockMs !== null) record.toInBlockMs = sent.toInBlockMs;
      if (sent.toFinalizedMs !== null) record.toFinalizedMs = sent.toFinalizedMs;
      submit("done", sent.finalized !== null ? `finalized at height ${sent.finalized.height.toLocaleString("en-US")}` : sent.inBlock !== null ? `in block ${sent.inBlock.height.toLocaleString("en-US")}, not finalized yet` : "the node took it; no block yet");
    } catch (e) {
      record.error = e instanceof Error ? e.message : String(e);
      // The node's own refusal, or its report that it dropped the transaction: nothing was spent.
      if (e instanceof NodeRefusal || /reports the transaction as (invalid|dropped|usurped)/.test(record.error)) {
        record.status = "refused";
        mark(undefined);
      }
      submit("failed", "");
    }
    this.transfers.push(record);
    await this.platform.storage.set(`${this.#prefix}/transfers`, this.transfers);
    await this.shielded.save();
    await this.dust?.save();
    if (tx.outputs.length > 0) await this.unshielded?.save();
    return record;
  }

  /** The view's figures of the Night that generates no Dust. */
  #idleNight(): WalletView["idleNight"] {
    const { ledger } = this.platform;
    if (this.unshielded === undefined || this.dust === undefined || this.keys.dustPublicKey === undefined) return null;
    const idle = idleNight(ledger, this.unshielded, this.dust, this.filesAt.dust);
    const manifest = this.dust.state.manifest;
    if (idle === undefined || manifest === null) return null;
    const at = new Date(manifest.blockTime);
    const parameters = dustParameters(ledger, manifest);
    const generated = idle.outputs.reduce((most, o) => {
      const value = generatedBy(ledger, this.keys.dustPublicKey!, o, at, parameters);
      return value > most ? value : most;
    }, 0n);
    return { outputs: idle.outputs.length, value: idle.outputs.reduce((sum, o) => sum + o.value, 0n).toString(), generated: generated.toString(), later: idle.later, registering: this.#registering };
  }

  /**
   * Registers the wallet's Night that generates no Dust (`./send/register.ts`): a sync unless one just ended, the
   * transaction built and signed, the node's verdict asked without submitting, then the submission,
   * followed to finality. The outputs it spends are marked from the moment the node takes it. Its record is kept with
   * the transfers'. Throws `TransferFailure`, whose message is the whole text, when it ends before the submission.
   */
  async registerNight(onStep?: (steps: readonly TransferStep[]) => void, onStatus?: (status: string) => void): Promise<SentTransfer> {
    const { ledger } = this.platform;
    const nodeUrl = this.node;
    if (nodeUrl === undefined) throw new TransferFailure("No node is set: a registration cannot be submitted.");
    if (this.#registering) throw new TransferFailure("A registration is already under way.");
    this.#registering = true;
    const steps: TransferStep[] = [];
    const put = (entry: TransferStep): void => {
      const at = steps.findIndex((s) => s.step === entry.step);
      if (at < 0) steps.push(entry);
      else steps[at] = entry;
      onStep?.(steps.map((s) => ({ ...s })));
    };
    const step = async <T>(name: string, body: () => T | Promise<T>, note: (value: T) => string): Promise<T> => {
      put({ step: name, state: "running", ms: 0, note: "" });
      const started = this.platform.now();
      try {
        const value = await body();
        put({ step: name, state: "done", ms: this.platform.now() - started, note: note(value) });
        return value;
      } catch (error) {
        put({ step: name, state: "failed", ms: this.platform.now() - started, note: "" });
        throw error;
      }
    };
    const dustFigure = (specks: bigint): string => (Number(specks / 10n ** 9n) / 1e6).toFixed(6);
    try {
      if (this.#syncing !== undefined) await this.#syncing;
      // The fee is taken from what the Night generated up to the last Dust sync's time: a sync first, unless one just ended.
      if (this.#syncedAt === undefined || Date.now() - this.#syncedAt > REGISTER_FRESH_MS || typeof this.parameters?.parameters !== "string") {
        await step(
          "Sync",
          async () => {
            const report = await this.sync();
            if (report.error !== undefined) throw new Error(report.error);
          },
          () => "the wallet's Night and the time its Dust is counted to",
        );
      }
      const built = await step(
        "Night and signature",
        () => {
          const unshielded = this.unshielded;
          const dust = this.dust;
          if (unshielded === undefined) throw new Error("the wallet has no unshielded key: it was opened from a Zswap seed");
          if (dust === undefined) throw new Error("the wallet has no Dust key");
          if (unshielded.problem != null) throw new Error(`the unshielded outputs could not be read: ${unshielded.problem}`);
          const idle = idleNight(ledger, unshielded, dust, this.filesAt.dust);
          const manifest = dust.state.manifest;
          if (idle === undefined || manifest === null) throw new Error("the wallet's Night and Dust are not synced yet");
          if (idle.outputs.length === 0) throw new Error(idle.later > 0 ? "the wallet's Dust sync has not reached its newest Night yet: sync again" : "all of the wallet's Night already generates Dust");
          if (typeof this.parameters?.parameters !== "string") throw new Error("the server gave no ledger parameters: the fee cannot be priced");
          const parameters = ledger.LedgerParameters.deserialize(fromHex(this.parameters.parameters.replace(/^0x/, "")));
          const ctime = new Date(manifest.blockTime);
          const ttl = new Date(Date.now() + INTENT_TTL_MS);
          const graceEnd = ctime.getTime() + Number(parameters.dust.dustGracePeriodSeconds) * 1000;
          // A minute in hand for the block.
          if (Date.now() > graceEnd - 60_000) throw new Error(`the wallet's Dust sync is of ${ctime.toISOString()}, too old for the chain to take a registration dated then: sync again`);
          const outputs = idle.outputs.slice(0, REGISTRATION_INPUTS);
          return { ...registration(ledger, this.keys, { network: this.network, outputs, ttl, ctime, parameters }), outputs, goodUntil: new Date(Math.min(graceEnd, ttl.getTime())) };
        },
        (b) => `${b.outputs.length} output${b.outputs.length === 1 ? "" : "s"} paid back to this wallet; fee ${dustFigure(b.fee)} DUST of the ${dustFigure(b.generated)} the Night generated`,
      );
      const finished = await finishRegistration(ledger, built.transaction);
      const bytes = finished.serialize();
      const hash = finished.transactionHash();
      await step(
        "Node's verdict",
        () =>
          withNode(this.platform.openSocket, nodeUrl, async (node) => {
            const refusal = await nodeVerdict(node, bytes);
            if (refusal !== undefined) throw new WouldRefuse(refusal);
          }),
        () => "the node would take it now (asked without submitting)",
      );

      const record: SentTransfer = {
        hash,
        at: new Date().toISOString(),
        kind: "unshielded",
        registration: true,
        type: NIGHT,
        amount: built.total.toString(),
        to: addressesOf(this.keys, this.network).unshielded ?? "",
        fee: built.fee.toString(),
        goodUntil: built.goodUntil.toISOString(),
        status: "unknown",
        positions: [],
        outputs: built.outputs.map(outputKey),
        change: null,
      };
      const spent = new Set(record.outputs);
      const mark = (to: string | undefined): void => {
        for (const output of this.unshielded?.state.outputs ?? []) if (spent.has(outputKey(output))) to === undefined ? delete output.sentIn : (output.sentIn = to);
      };
      const started = this.platform.now();
      const submit = (state: TransferStep["state"], note: string): void => put({ step: "Submit", state, ms: state === "running" ? 0 : this.platform.now() - started, note });
      submit("running", "");
      let taken = false;
      try {
        const sent = await withNode(this.platform.openSocket, nodeUrl, (node, answered) =>
          submitTransaction(node, bytes, {
            now: this.platform.now,
            onStatus: (status) => {
              answered();
              if (!taken) {
                taken = true;
                record.status = "submitted";
                mark(hash);
              }
              submit("running", status);
              onStatus?.(status);
            },
          }),
        );
        record.status = sent.finalized !== null ? "finalized" : sent.inBlock !== null ? "in block" : "submitted";
        if (sent.inBlock !== null) record.inBlock = sent.inBlock;
        if (sent.finalized !== null) record.finalized = sent.finalized;
        if (sent.toInBlockMs !== null) record.toInBlockMs = sent.toInBlockMs;
        if (sent.toFinalizedMs !== null) record.toFinalizedMs = sent.toFinalizedMs;
        submit("done", sent.finalized !== null ? `finalized at height ${sent.finalized.height.toLocaleString("en-US")}` : sent.inBlock !== null ? `in block ${sent.inBlock.height.toLocaleString("en-US")}, not finalized yet` : "the node took it; no block yet");
      } catch (e) {
        record.error = e instanceof Error ? e.message : String(e);
        // The node's own refusal, or its report that it dropped the transaction: nothing was spent.
        if (e instanceof NodeRefusal || /reports the transaction as (invalid|dropped|usurped)/.test(record.error)) {
          record.status = "refused";
          mark(undefined);
        }
        submit("failed", "");
      }
      this.transfers.push(record);
      await this.platform.storage.set(`${this.#prefix}/transfers`, this.transfers);
      await this.unshielded?.save();
      return record;
    } catch (e) {
      if (e instanceof TransferFailure) throw e;
      if (e instanceof NightTooYoung) {
        const wait = e.seconds === null ? "It can never generate that much: more Night is needed." : `Try again in about ${e.seconds < 90 ? `${e.seconds} seconds` : `${Math.ceil(e.seconds / 60)} minutes`}.`;
        throw new TransferFailure(`This Night has generated ${dustFigure(e.generated)} DUST so far and the registration's fee is ${dustFigure(e.fee)} DUST. ${wait} Nothing was submitted.`);
      }
      if (e instanceof WouldRefuse) throw new TransferFailure(`The node would refuse the registration (${e.verdict}). Nothing was submitted.`);
      throw new TransferFailure(`The registration could not be made: ${e instanceof Error ? e.message : String(e)}. Nothing was submitted.`);
    } finally {
      this.#registering = false;
    }
  }

  /**
   * After a sync: a sent transfer whose coins are spent is settled; one the chain can no longer take frees its coins.
   * What was found is written in the record, the first finding only (a chain still marked after its coins were seen
   * spent expires later), and the records are saved when one changed.
   *
   * With `scope` "unshielded" (after a read of the unshielded routes or a frame of the topic) only the unshielded
   * outputs are looked at and saved: the coins and the chains belong to a sync, which may be running.
   */
  async #settleSent(scope: "all" | "unshielded" = "all"): Promise<void> {
    const now = Date.now();
    const all = scope === "all";
    let changed = false;
    let outputsChanged = false;
    let recordsChanged = false;
    for (const record of this.transfers) {
      const coins = all ? this.shielded.state.coins.filter((c) => c.sentIn === record.hash) : [];
      const chains = all ? (this.dust?.state.chains ?? []).filter((c) => c.sentIn === record.hash) : [];
      const outputs = (this.unshielded?.state.outputs ?? []).filter((o) => o.sentIn === record.hash);
      if (coins.length === 0 && chains.length === 0 && outputs.length === 0) continue;
      const expired = now > Date.parse(record.goodUntil);
      const allSpent = coins.length + outputs.length > 0 && coins.every(isSpent) && outputs.every((o) => o.spentHeight !== null);
      for (const coin of coins) {
        if (isSpent(coin) || expired) {
          delete coin.sentIn;
          changed = true;
        }
      }
      for (const output of outputs) {
        if (output.spentHeight !== null || expired) {
          delete output.sentIn;
          outputsChanged = true;
        }
      }
      if (expired) for (const chain of chains) delete chain.sentIn;
      if (expired && all) changed = true;
      const found = allSpent ? "spent" : expired ? "expired" : undefined;
      if (found !== undefined && record.settled === undefined) {
        record.settled = found;
        recordsChanged = true;
      }
    }
    if (changed) {
      await this.shielded.save();
      await this.dust?.save();
    }
    if (outputsChanged) await this.unshielded?.save();
    if (recordsChanged) await this.platform.storage.set(`${this.#prefix}/transfers`, this.transfers);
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
      let cap = 0n;
      const chains: ChainView[] = d.state.chains.map((chain) => {
        const parts = firstCoinRecordParts(chain.record);
        const value = parameters === undefined ? 0n : chainValue(this.platform.ledger, owner, chain, now, parameters);
        balance += value;
        if (parameters !== undefined && parts.spentTime === null) cap += parts.nightValue * parameters.nightDustRatio;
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
        cap: cap.toString(),
        at: now.toISOString(),
        pending: d.state.candidates.length,
      };
    }
    const u = this.unshielded;
    const unshielded: WalletView["unshielded"] =
      u === undefined
        ? null
        : {
            address: u.address,
            served: u.served,
            problem: u.problem,
            height: u.state.height,
            outputs: u.state.outputs.map((o) => ({
              intentHash: o.intentHash,
              outputNo: o.outputNo,
              type: o.tokenType,
              value: o.value.toString(),
              height: o.height,
              txIndex: o.txIndex,
              blockTime: o.blockTime,
              spent: o.spentHeight !== null,
              ...(o.spentHeight === null ? {} : { spentHeight: o.spentHeight, spentTransaction: o.spentTxIndex! }),
              ...(o.sentIn === undefined ? {} : { sentIn: o.sentIn }),
            })),
            balances: [...u.balances()].map(([type, value]) => ({ type, value: value.toString(), spendable: u.spendable(type).reduce((n, o) => n + o.value, 0n).toString() })),
            topic: this.#follow?.unshieldedTopic ?? "none",
            inStep: this.#follow?.unshieldedInStep ?? false,
            lastRead: u.lastRead,
          };
    return {
      walletId: this.keys.walletId,
      server: this.server,
      network: this.network,
      addresses: addressesOf(this.keys, this.network),
      genesis: s.state.manifest?.genesis ?? null,
      served: { ...this.served },
      shielded: {
        height: s.state.manifest?.height ?? null,
        blockTime: s.state.manifest?.blockTime ?? null,
        entries: s.state.scanned,
        coins,
        balances: [...s.balances()].map(([type, value]) => ({ type, value: value.toString() })),
        pending: s.state.candidates.length,
      },
      dust,
      unshielded,
      idleNight: this.#idleNight(),
      parameters: this.parameters,
      send: {
        prover: this.prover ?? null,
        proving: this.#proving(),
        node: this.node ?? null,
        prepared: this.reviewed,
        sent: this.transfers,
        feeReady: this.dust !== undefined && feeChains(this.platform.ledger, this.keys, this.dust, this.holds.chains()).length > 0,
      },
      tables: this.#tables(),
      held: this.#held(),
      padding: this.options.padding,
      following: this.#follow?.status() ?? null,
      socket: this.#follow?.socket() ?? this.#stoppedSocket ?? null,
      readIn: this.readIn,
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
    const u = this.unshielded;
    // A row is two 32-byte values, a value of up to 16 bytes and five numbers.
    if (u !== undefined) out.push({ what: "unshielded: output rows", bytes: u.state.outputs.length * 120 });
    if (d !== undefined) {
      out.push(
        { what: "dust: first-coins map", bytes: d.map.length },
        { what: "dust: spend file, as read (stored)", bytes: d.spendBytes.length },
        { what: "dust: spend entries decoded (memory only)", bytes: d.spends.prefixes.byteLength + d.spends.declaredTimes.byteLength + d.spends.positions.byteLength + d.spends.fees.length * 16 },
        { what: "dust: group roots of both trees", bytes: d.roots.length + d.generationRoots.length },
        { what: "dust: masks", bytes: masks(d.masks) },
      );
    }
    return out;
  }

  /**
   * Follows new heights through the topics `shielded.generations` and `dust.generations`: a message whose
   * height is the next one is appended to the files held and scanned on the device; what it holds of the wallet's is
   * shown as incoming and read by an update once the delay has passed; a message with nothing of the wallet's sends
   * nothing. A missed height (a message that is not the next one, a socket that connected again) runs an update at
   * once; while the socket is down, an update about every 10 seconds.
   */
  follow(onChange: () => void, timing: FollowTiming = {}): void {
    this.stopFollowing();
    this.#follow = new Follow(this, onChange, { tailReadMs: timing.tailReadMs ?? TAIL_READ_MS, reconnectMs: timing.reconnectMs ?? RECONNECT_MS });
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
    this.cancelSend();
    clearKeys(this.keys);
  }

  /**
   * Drops everything this wallet stored for this server: the files, what was found, the transfers sent (their records
   * would mark coins of a state no longer held) and the last syncs' reports. With `everywhere`, also what it stored
   * for every other server it was synced from: every key under `wallet/<wallet identifier>/`. The keys stay, and the
   * wallet stays open: its next sync is a first sync.
   */
  async forget(everywhere = false): Promise<void> {
    this.stopFollowing();
    this.cancelSend();
    this.transfers = [];
    await this.platform.storage.delete(`${this.#prefix}/transfers`);
    await this.platform.storage.delete(`${this.#prefix}/reports`);
    this.lastFull = undefined;
    this.lastIncremental = undefined;
    this.lastUpdate = undefined;
    this.#syncedAt = undefined;
    this.filesAt.shielded = null;
    this.filesAt.dust = null;
    await this.shielded.drop();
    await this.dust?.drop();
    await this.#unshieldedQueue;
    await this.unshielded?.drop();
    if (everywhere) await deleteUnder(this.platform.storage, `wallet/${this.keys.walletId}/`);
  }
}

/** A topic's message as read: its entries' hex decoded, and for the Dust topic its spend chunks decoded. */
interface TopicMessage {
  readonly topic: string;
  readonly height: number;
  /** Each entry's bytes, by its file's name. */
  readonly entries: Readonly<Record<string, Uint8Array>>;
  readonly spendChunks: readonly SpendChunk[];
}

const SHIELDED_TOPIC = "shielded.generations";
const DUST_TOPIC = "dust.generations";
const NO_BYTES = new Uint8Array(0);

/** A frame as read: see {@link readFrame}. The optional fields are absent when the frame gave none. */
export interface Frame {
  readonly type: string;
  /** The messages of the `generations` topics. */
  readonly messages: readonly TopicMessage[];
  /** The frame's own height: a `height` frame's, and the height a `subscribed` frame acknowledges at. */
  readonly height?: number;
  /** A `height` frame's block hash, hex. */
  readonly hash?: string;
  /** The topics a `subscribed` frame says the connection holds. */
  readonly topics?: readonly string[];
  /** What an `error` frame refused. */
  readonly error?: { readonly code: string; readonly message: string };
  /** The messages of `unshielded.changes`: one an address the block touched. */
  readonly unshielded?: readonly UnshieldedChanges[];
}

/** A height as a frame gives it: a number, or a decimal string. */
function frameHeight(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/**
 * Reads a frame whole, before anything of it is applied: its JSON, its type, and for a `height` frame each message.
 * Undefined for a frame that breaks the schema: text that is not JSON, messages that are not a list, a message with
 * no topic or height, an entry that is not lower-case hex, an entry of the wallet's topics that is not whole entries
 * of its file, a first-coins change log or a spend chunk that does not decode, a message of `unshielded.changes`
 * that is not `{ address, spent, created }`.
 */
export function readFrame(raw: string): Frame | undefined {
  let frame: unknown;
  try {
    frame = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return undefined;
  const given = frame as { type?: unknown; messages?: unknown; height?: unknown; hash?: unknown; topics?: unknown; error?: { code?: unknown; message?: unknown } };
  const type = typeof given.type === "string" ? given.type : "untyped";
  const height = frameHeight(given.height);
  const own = {
    ...(height === undefined ? {} : { height }),
    ...(typeof given.hash === "string" && /^0x[0-9a-f]{64}$/.test(given.hash) ? { hash: given.hash.slice(2) } : {}),
    ...(type === "subscribed" && Array.isArray(given.topics) && given.topics.every((t) => typeof t === "string") ? { topics: given.topics as string[] } : {}),
    ...(type === "error" && typeof given.error === "object" && given.error !== null ? { error: { code: String(given.error.code ?? "unknown"), message: String(given.error.message ?? "") } } : {}),
  };
  if (type !== "height" || given.messages === undefined || given.messages === null) return { type, messages: [], ...own };
  if (!Array.isArray(given.messages)) return undefined;
  const messages: TopicMessage[] = [];
  const unshielded: UnshieldedChanges[] = [];
  for (const item of given.messages as unknown[]) {
    const { topic, value } = (typeof item === "object" && item !== null ? item : {}) as { topic?: unknown; value?: unknown };
    if (typeof topic !== "string" || typeof value !== "object" || value === null) return undefined;
    if (topic === UNSHIELDED_TOPIC) {
      // Its value names no height: the frame's own is the block's.
      const changes = readChanges(value);
      if (changes === undefined) return undefined;
      unshielded.push(changes);
      continue;
    }
    const { height, entries: hex } = value as { height?: unknown; entries?: unknown };
    if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) return undefined;
    if (hex !== undefined && (typeof hex !== "object" || hex === null || Array.isArray(hex))) return undefined;
    const entries: Record<string, Uint8Array> = {};
    for (const [name, text] of Object.entries(hex ?? {})) {
      if (typeof text !== "string" || !/^(?:[0-9a-f]{2})*$/.test(text)) return undefined;
      entries[name] = fromHex(text);
    }
    const whole = (name: string, size: number): boolean => (entries[name]?.length ?? 0) % size === 0;
    let spendChunks: SpendChunk[] = [];
    if (topic === SHIELDED_TOPIC) {
      if (!whole("commitments", COMMITMENT_ENTRY_BYTES) || !whole("nullifiers", NULLIFIER_ENTRY_BYTES)) return undefined;
    } else if (topic === DUST_TOPIC) {
      if (!whole("first-coins", FIRST_COIN_MAP_ENTRY_BYTES) || !whole("first-coins-changes", FIRST_COIN_CHANGE_BYTES)) return undefined;
      try {
        firstCoinChangesOf(entries["first-coins-changes"] ?? NO_BYTES, []);
        const spends = entries.spends ?? NO_BYTES;
        if (spends.length > 0) spendChunks = decodeSpendChunks(spends);
      } catch {
        return undefined;
      }
    }
    messages.push({ topic, height, entries, spendChunks });
  }
  return { type, messages, ...own, ...(unshielded.length === 0 ? {} : { unshielded }) };
}

/** How often an update runs while the topic does not deliver (the socket down, or the files out of step with it). */
export const TAIL_READ_MS = 10_000;
/** How long after the socket closed it is opened again. */
const RECONNECT_MS = 3000;

/** The follower's intervals; tests shorten them. */
export interface FollowTiming {
  readonly tailReadMs?: number;
  readonly reconnectMs?: number;
}

/** How long after a message the files it grew are saved, at most. */
const SAVE_AFTER_MS = 30_000;

/**
 * The wallet's connection to the topics. A message applies only when its height follows the height the files are at
 * (`Wallet.filesAt`), and is scanned on the device: what it holds of the wallet's shows as incoming and is read by an
 * update once the wallet's delay has passed (at once by default); a message with nothing of the wallet's sends nothing.
 * A missed height (a message that is not the next one, a socket that connected again) runs an update at once, which
 * brings the files to a manifest's counts and puts them back in step; again every 10 seconds until it does. While the
 * socket is down, an update about every 10 seconds: the files' tails and the scan, and the private reads only for
 * something found whose delay has passed.
 *
 * A wallet with an unshielded address also subscribes to `unshielded.changes`, in a message of its own, with its
 * address as the topic's filter: a server without the module or without topic filters refuses that message and
 * leaves the first subscription as it is. Once it is acknowledged the wallet reads `changes` since the height its rows
 * are synced to (the routes up to the acknowledgement's height), then applies each frame of the next height with no
 * request. A missed height, a message that is incomplete, or a refused topic is read through `changes`: at once
 * for a missed height, about every 10 seconds while the topic is refused and the routes are served.
 */
/** A frame's height for the unshielded rows: its message of this wallet's address when it has one, and its line in the log. */
interface UnshieldedHeight {
  readonly height: number;
  readonly hash: string | null;
  readonly message: UnshieldedChanges | undefined;
  readonly record: SocketMessageView | undefined;
}

class Follow {
  #socket: SocketLike | undefined;
  #stopped = false;
  #connected = false;
  /** Whether a subscription was taken before: another one is a socket that connected again, a missed height. */
  #subscribed = false;
  #frames = 0;
  #gaps = 0;
  #url = "";
  #state: SocketView["state"] = "connecting";
  #since = new Date().toISOString();
  #topics: readonly string[] = [];
  #bytes = 0;
  #log: SocketFrameView[] = [];
  #lastFrame = "";
  #retry: ReturnType<typeof setTimeout> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** Updates run while the socket was down, and those run with it up to put the files back in step. */
  #tailReads = 0;
  #steps = 0;
  /**
   * The height of the latest message not applied while the socket is up (one past the next height, or any message while
   * the files are at no known height): the update it starts reads every file as of it (a height the modules have
   * published), with no request for the server's height, which can be a committed one not published yet. Undefined
   * after a reconnect or an unreadable frame: the update asks the server.
   */
  #gapHeight: number | undefined;
  /** Messages that arrived during a sync or an update, each with its line in the log. */
  #waiting: { readonly message: TopicMessage; readonly record: SocketMessageView }[] = [];
  /** Whether this socket's subscription to the `generations` topics was acknowledged. */
  #filesAcked = false;
  /** Whether this socket sent the subscription to `unshielded.changes`, and what the server answered. */
  #unshieldedSent = false;
  #unshieldedTopic: "none" | "subscribed" | "refused" = "none";
  /** A read of `changes` is due: the subscription was just taken, or a height was missed. */
  #unshieldedGap = true;
  /** Frames that arrived during a read of the unshielded routes. */
  #unshieldedWaiting: UnshieldedHeight[] = [];
  #unshieldedTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly wallet: Wallet,
    readonly onChange: () => void,
    readonly timing: { readonly tailReadMs: number; readonly reconnectMs: number },
  ) {
    this.#connect();
    this.#schedule();
  }

  get #at(): Wallet["filesAt"] {
    return this.wallet.filesAt;
  }

  get connected(): boolean {
    return this.#connected;
  }

  /** Whether the files are at a known height that the topic's next message follows. A module not served has none. */
  get inStep(): boolean {
    const served = this.wallet.served;
    return (served.shielded === false || this.#at.shielded !== null) && (this.wallet.dust === undefined || served.dust === false || this.#at.dust !== null);
  }

  get unshieldedTopic(): "none" | "subscribed" | "refused" {
    return this.#unshieldedTopic;
  }

  /** Whether the unshielded rows are at a height the topic's next frame follows. */
  get unshieldedInStep(): boolean {
    return this.#connected && this.#unshieldedTopic === "subscribed" && !this.#unshieldedGap && this.wallet.unshielded?.state.height != null;
  }

  /**
   * After a read of the unshielded routes, passed or not: one that passed put the rows at the server's height, and the
   * frames that arrived meanwhile are applied now; one that failed is tried again in about 10 seconds.
   */
  afterUnshielded(): void {
    const half = this.wallet.unshielded;
    // Another read is waiting: the frames wait for it too.
    if (half === undefined || this.#stopped || this.wallet.unshieldedBusy) return;
    if (half.served === true && half.problem === null) this.#unshieldedGap = false;
    const waiting = this.#unshieldedWaiting;
    this.#unshieldedWaiting = [];
    for (const item of waiting) this.#applyUnshielded(item);
    this.#scheduleUnshielded();
    this.onChange();
  }

  /**
   * The next read of the unshielded routes while the socket is up and the topic does not keep the rows current (a
   * missed height, a read that failed, a refused topic): at once (`soon`) for a missed height, else in about 10
   * seconds. None while the server does not serve the module, and none while the socket is down: the updates made
   * then read the routes too.
   */
  #scheduleUnshielded(soon = false): void {
    const half = this.wallet.unshielded;
    const needed = !this.#stopped && half !== undefined && this.#connected && this.#unshieldedTopic !== "none" && half.served !== false && !this.unshieldedInStep;
    if (!needed) {
      if (this.#unshieldedTimer !== undefined) clearTimeout(this.#unshieldedTimer);
      this.#unshieldedTimer = undefined;
      return;
    }
    if (this.#unshieldedTimer !== undefined) {
      if (!soon) return;
      clearTimeout(this.#unshieldedTimer);
    }
    this.#unshieldedTimer = setTimeout(
      () => {
        this.#unshieldedTimer = undefined;
        // A read already waiting or running ends with `afterUnshielded`, which schedules the next one.
        if (this.#stopped || this.wallet.unshieldedBusy) return;
        void this.wallet.readUnshielded();
      },
      soon ? 0 : this.timing.tailReadMs,
    );
  }

  /** A frame's height for the unshielded rows: applied now, or after the read of the routes under way. */
  #unshieldedHeight(item: UnshieldedHeight): void {
    if (this.wallet.unshieldedBusy) this.#unshieldedWaiting.push(item);
    else this.#applyUnshielded(item);
  }

  #applyUnshielded(item: UnshieldedHeight): void {
    const half = this.wallet.unshielded;
    if (half === undefined) return;
    const { outcome, changed } = half.applyFrame(item.height, item.hash, item.message);
    if (item.record !== undefined) item.record.outcome = outcome === "incomplete" ? "incomplete, read by the route" : outcome;
    if (outcome === "applied") {
      // Rows that changed are saved now, and a transfer whose outputs they show spent is settled; a height with no
      // change of this address is saved with the files.
      if (changed > 0) void this.wallet.unshieldedChanged().catch(() => undefined).finally(() => this.onChange());
      else this.#saveSoon();
      // A frame's new output has no block time, which a registration of Night for Dust counts from: the routes give it.
      if (half.timeless().length > 0 && !this.wallet.unshieldedBusy) void this.wallet.readUnshielded();
      return;
    }
    if (outcome === "already held") return;
    // A missed height, an incomplete message, or nothing read yet: the routes are read at once.
    this.#gaps++;
    this.#unshieldedGap = true;
    this.#scheduleUnshielded(true);
  }

  /**
   * After a sync, an update or a draft, passed or not: the files are where it left them (`Wallet.filesAt`); the
   * messages that arrived meanwhile are applied now. After a sync, files left out of step are put in step at once;
   * after an update that could not (a manifest behind the files), in about 10 seconds.
   */
  afterWork(sync: boolean): void {
    this.#drain();
    this.#schedule(sync);
  }

  /**
   * Applies the messages that still wait: those that arrived during the wallet's work after it applied the others (while
   * it saved its report or its files). A draft's last check sees them.
   */
  applyWaiting(): void {
    this.#drain();
  }

  #drain(): void {
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const { message, record } of waiting) record.outcome = this.#apply(message);
    if (waiting.some(({ record }) => record.outcome === "applied")) {
      this.#saveSoon();
      this.#readIfDue(Math.max(...waiting.map(({ message }) => message.height)));
    }
  }

  /**
   * The next update: none while the socket is up and the files in step; at once (`soon`) for files that just went out of
   * step with the socket up (a missed height); else in about 10 seconds. A tick already due keeps its time: a socket
   * that fails to open again every few seconds does not put the updates off.
   */
  #schedule(soon = false): void {
    if (this.#stopped || (this.#connected && this.inStep)) {
      if (this.#timer !== undefined) clearTimeout(this.#timer);
      this.#timer = undefined;
      return;
    }
    const now = soon && this.#connected;
    if (this.#timer !== undefined) {
      if (!now) return;
      clearTimeout(this.#timer);
    }
    this.#timer = setTimeout(() => void this.#tick(), now ? 0 : this.timing.tailReadMs);
  }

  /** An update off the topic: the files' tails, the scan, and the manifest, masks and calls as the update decides. */
  async #tick(): Promise<void> {
    this.#timer = undefined;
    if (this.#stopped) return;
    // A sync or an update already waiting or running ends with `afterWork`, which schedules the next one.
    if (this.wallet.busy) return;
    if (this.#connected) this.#steps++;
    else this.#tailReads++;
    const height = this.#connected ? this.#gapHeight : undefined;
    this.#gapHeight = undefined;
    try {
      await this.wallet.update(height === undefined ? {} : { height });
    } catch {
      // The report holds the error; the next tick tries again.
    } finally {
      this.onChange();
    }
  }

  /** What a message in step brought of the wallet's is read once the delay has passed: an update with no tail read. */
  #readIfDue(height: number): void {
    if (this.#stopped || !this.wallet.due(height)) return;
    void this.wallet
      .update({ tails: false, height })
      .catch(() => undefined)
      .finally(() => this.onChange());
  }

  /** Saves the files the messages grew, at most every 30 seconds, never during the wallet's other work. */
  #saveSoon(): void {
    if (this.#saveTimer !== undefined || this.#stopped) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = undefined;
      void this.wallet.saveFiles().catch(() => undefined);
    }, SAVE_AFTER_MS);
  }

  #apply(message: TopicMessage): SocketOutcome {
    if (message.topic === SHIELDED_TOPIC) return this.#shielded(message);
    if (message.topic === DUST_TOPIC) return this.#dust(message);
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
      inStep: this.inStep,
      tailReads: this.#tailReads,
      steps: this.#steps,
      delayBlocks: this.wallet.delayBlocks,
      unshieldedTopic: this.#unshieldedTopic,
      unshieldedHeight: this.wallet.unshielded?.state.height ?? null,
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
    return { connected: this.#connected, inStep: this.inStep, shieldedHeight: this.#at.shielded, dustHeight: this.#at.dust, frames: this.#frames, gaps: this.#gaps };
  }

  stop(): void {
    this.#stopped = true;
    this.#setState("stopped");
    if (this.#retry !== undefined) clearTimeout(this.#retry);
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    if (this.#unshieldedTimer !== undefined) clearTimeout(this.#unshieldedTimer);
    if (this.#saveTimer !== undefined) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = undefined;
      void this.wallet.saveFiles().catch(() => undefined);
    }
    this.#socket?.close();
  }

  #connect(): void {
    if (this.#stopped) return;
    const url = this.wallet.server.replace(/^http/, "ws");
    this.#url = url;
    const socket = this.wallet.platform.openSocket(url);
    this.#socket = socket;
    // A new connection holds no subscription: what the last one acknowledged is not this one's.
    this.#filesAcked = false;
    this.#unshieldedSent = false;
    this.#unshieldedTopic = "none";
    this.#unshieldedGap = true;
    this.#unshieldedWaiting = [];
    socket.onopen = () => {
      // The topics of the modules the server serves (or may serve: not asked yet).
      const served = this.wallet.served;
      const topics = [...(served.shielded === false ? [] : [SHIELDED_TOPIC]), ...(this.wallet.dust === undefined || served.dust === false ? [] : [DUST_TOPIC])];
      this.#topics = topics;
      if (topics.length > 0) socket.send(JSON.stringify({ type: "subscribe", topics }));
      else {
        // No file to follow: the open socket is the connection, and the unshielded topic's own answer says the rest.
        this.#filesAcked = true;
        this.#connected = true;
        this.#setState("connected");
        this.#schedule();
        this.onChange();
      }
      // The unshielded topic in a message of its own, with the wallet's address as its filter: a server that refuses
      // it (no such module, or no topic filters) keeps the subscription above.
      const half = this.wallet.unshielded;
      if (half !== undefined) {
        socket.send(JSON.stringify({ type: "subscribe", topics: { [UNSHIELDED_TOPIC]: { address: [half.addressText] } } }));
        this.#unshieldedSent = true;
      }
    };
    socket.onmessage = (event) => {
      const raw = String(event.data);
      const frame = readFrame(raw);
      if (frame === undefined) {
        // A frame the wallet cannot read applies nothing and is a missed height of no known height: an update at the
        // server's height puts the files back in step.
        this.#gaps++;
        this.#at.shielded = null;
        this.#at.dust = null;
        this.#gapHeight = undefined;
        this.#record({ at: new Date().toISOString(), type: "unreadable", bytes: raw.length, height: null, messages: [] }, raw);
        this.#schedule(true);
        if (this.#unshieldedTopic === "subscribed") {
          this.#unshieldedGap = true;
          this.#scheduleUnshielded(true);
        }
        this.onChange();
        return;
      }
      this.#frame(frame, raw);
    };
    socket.onclose = () => {
      if (this.#socket !== socket) return;
      this.#connected = false;
      if (!this.#stopped) this.#setState("connecting");
      // Nothing is replayed after a reconnect: until then, an update about every 10 seconds.
      this.#schedule();
      this.#unshieldedTopic = "none";
      this.#unshieldedGap = true;
      this.#unshieldedWaiting = [];
      this.#scheduleUnshielded();
      this.onChange();
      if (!this.#stopped) this.#retry = setTimeout(() => this.#connect(), this.timing.reconnectMs);
    };
    socket.onerror = () => undefined;
  }

  #frame(frame: NonNullable<ReturnType<typeof readFrame>>, raw: string): void {
    const at = new Date().toISOString();
    const type = frame.type;
    if (frame.type === "subscribed") {
      this.#record({ at, type, bytes: raw.length, height: null, messages: [] }, raw);
      // The acknowledgement names every topic the connection holds: the first one is the `generations` topics', and
      // one that names the unshielded topic is that subscription's. One that names no topic is taken as the first.
      const files = frame.topics === undefined || frame.topics.includes(SHIELDED_TOPIC) || frame.topics.includes(DUST_TOPIC);
      if (files && !this.#filesAcked) {
        this.#filesAcked = true;
        this.#connected = true;
        this.#setState("connected");
        // A socket that connected again missed the heights published meanwhile: an update puts the files back in
        // step, as of the server's height.
        this.#gapHeight = undefined;
        if (this.#subscribed) {
          this.#gaps++;
          this.#at.shielded = null;
          if (this.wallet.dust !== undefined) this.#at.dust = null;
        }
        this.#subscribed = true;
        this.#schedule(true);
      }
      if (frame.topics?.includes(UNSHIELDED_TOPIC) === true && this.#unshieldedTopic !== "subscribed") {
        this.#unshieldedTopic = "subscribed";
        this.#topics = [...this.#topics.filter((t) => t !== UNSHIELDED_TOPIC), UNSHIELDED_TOPIC];
        // The routes up to the acknowledgement's height, then the frames: `changes` since the height the rows are
        // synced to, or every output for a wallet that holds none. Frames that arrive meanwhile wait for it.
        this.#unshieldedGap = true;
        void this.wallet.readUnshielded();
      }
      this.onChange();
      return;
    }
    if (frame.type === "error") {
      this.#record({ at, type, bytes: raw.length, height: null, messages: [] }, raw);
      // The refusal of the unshielded topic: the one that follows the first acknowledgement, or one that names it.
      if (this.#unshieldedSent && this.#unshieldedTopic === "none" && (this.#filesAcked || frame.error?.message.includes(UNSHIELDED_TOPIC) === true)) {
        this.#unshieldedTopic = "refused";
        // The routes say whether the module is served at all: where they are, the rows are read about every 10 seconds.
        void this.wallet.readUnshielded();
      }
      this.onChange();
      return;
    }
    if (frame.type !== "height") {
      this.#record({ at, type, bytes: raw.length, height: null, messages: [] }, raw);
      this.onChange();
      return;
    }
    this.#frames++;
    // Messages that waited for work now ended (it saved its report or its files after applying the others) come first:
    // a later height applied before them would leave them out of step.
    if (!this.wallet.busy) this.#drain();
    const wasInStep = this.inStep;
    const records: SocketMessageView[] = [];
    let applied = false;
    let height = 0;
    for (const message of frame.messages) {
      const entries = Object.fromEntries(Object.entries(message.entries).map(([name, bytes]) => [name, bytes.length]));
      const record: SocketMessageView = { topic: message.topic, height: message.height, entries, outcome: "waiting for the wallet" };
      records.push(record);
      height = Math.max(height, message.height);
      // A sync or an update changes the files: a message that arrives meanwhile waits for its end.
      if (this.wallet.busy) this.#waiting.push({ message, record });
      else {
        record.outcome = this.#apply(message);
        applied ||= record.outcome === "applied";
      }
    }
    // The unshielded rows: the frame's own height, with the message of this wallet's address when the block changed
    // something of it. A frame with no such message is a height with no change.
    const half = this.wallet.unshielded;
    let mine: UnshieldedChanges | undefined;
    let mineRecord: SocketMessageView | undefined;
    for (const changes of frame.unshielded ?? []) {
      const own = half !== undefined && changes.address === half.addressText && mine === undefined;
      const record: SocketMessageView = { topic: UNSHIELDED_TOPIC, height: frame.height ?? 0, entries: { created: changes.created.length, spent: changes.spent.length }, outcome: own ? "waiting for the wallet" : "not a topic of this wallet" };
      records.push(record);
      if (own) [mine, mineRecord] = [changes, record];
    }
    if (half !== undefined && this.#unshieldedTopic === "subscribed") {
      if (frame.height !== undefined) this.#unshieldedHeight({ height: frame.height, hash: frame.hash ?? null, message: mine, record: mineRecord });
      else if (mine !== undefined) {
        // A message in a frame that names no height cannot be placed: the routes are read.
        mineRecord!.outcome = "gap";
        this.#gaps++;
        this.#unshieldedGap = true;
        this.#scheduleUnshielded(true);
      }
    }
    this.#record({ at, type, bytes: raw.length, height: records[0]?.height ?? frame.height ?? null, messages: records }, raw);
    if (height > 0) this.wallet.height = Math.max(this.wallet.height ?? 0, height);
    if (applied) this.#saveSoon();
    if (wasInStep && !this.inStep) this.#schedule(true);
    // Something found (by this message or earlier) whose delay has passed at this height is read now.
    else if (this.inStep && height > 0 && !this.wallet.busy) this.#readIfDue(height);
    this.onChange();
  }

  /**
   * Where a message's height stands against the files': applies (the next one), already held, or out of step. A
   * message not applied for either of the last two is of a height the modules published: the update that puts the
   * files back in step reads them as of the latest such.
   */
  #place(module: "shielded" | "dust", height: number): SocketOutcome | undefined {
    const held = this.#at[module];
    if (held === null) {
      this.#missed(height);
      return "out of step";
    }
    if (height <= held) return "already held";
    if (height > held + 1) {
      // A missed height: the files are out of step until an update puts them back, as of the latest missed height.
      this.#gaps++;
      this.#at[module] = null;
      this.#missed(height);
      return "gap";
    }
    return undefined;
  }

  /** A message of `height` not applied while the socket is up: the next update's target, when it is the latest. */
  #missed(height: number): void {
    if (this.#connected) this.#gapHeight = Math.max(this.#gapHeight ?? 0, height);
  }

  #shielded(value: TopicMessage): SocketOutcome {
    const w = this.wallet.shielded;
    const placed = this.#place("shielded", value.height);
    if (placed !== undefined) return placed;
    const commitments = value.entries.commitments ?? NO_BYTES;
    const nullifiers = value.entries.nullifiers ?? NO_BYTES;
    const first = w.commitmentsHeld;
    const firstNullifier = w.nullifiersHeld;
    w.commitments = appended(w.commitments, commitments);
    w.nullifiers = appended(w.nullifiers, nullifiers);
    // The new entries are scanned on the device at once; a match shows as incoming until an update reads it.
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
        if (matches.length === 0) continue;
        coin.spentEntries.push(...matches);
        // A new matching entry puts the question of where it was spent again: the coin shows as spent at once.
        if (coin.spend === "none") delete coin.spend;
      }
    }
    markFoundShielded(w, value.height);
    this.#at.shielded = value.height;
    return "applied";
  }

  #dust(value: TopicMessage): SocketOutcome {
    const w = this.wallet.dust;
    if (w === undefined) return "not a topic of this wallet";
    const placed = this.#place("dust", value.height);
    if (placed !== undefined) return placed;
    // The height's spends, as chunks of the file's format holding them alone; each names its first entry, so entries
    // already held (a read of the file past the files' height) are skipped. Held in memory only: the bytes kept
    // change only by a read of the file.
    // Checked before anything is changed: an entry past the next one held is a gap.
    const chunks = value.spendChunks;
    let next = w.spendsHeld;
    for (const chunk of chunks) {
      const skip = Math.max(0, next - chunk.first);
      if (skip >= chunk.count) continue;
      if (chunk.first + skip !== next) {
        this.#gaps++;
        this.#at.dust = null;
        this.#missed(value.height);
        return "gap";
      }
      next += chunk.count - skip;
    }
    const owner = this.wallet.keys.dustPublicKey!;
    const map = value.entries["first-coins"] ?? NO_BYTES;
    if (map.length > 0 && w.state.scanned === w.mapHeld) {
      const ownerBytes = new Uint8Array(32);
      for (let i = 0, v = owner; i < 32; i++, v >>= 8n) ownerBytes[i] = Number(v & 0xffn);
      for (const match of firstCoinMatches(map, [ownerBytes], w.mapHeld)) w.state.candidates.push({ index: match.index, tries: 0 });
      w.map = appended(w.map, map);
      w.state.scanned = w.mapHeld;
    } else w.map = appended(w.map, map);
    const changes = value.entries["first-coins-changes"] ?? NO_BYTES;
    if (changes.length > 0 && w.state.changesHeld !== undefined) {
      const mine = firstCoinChangesOf(changes, w.state.chains.map((c) => c.index));
      // The chain's generation path is of the record before: it is dropped, and a spend syncs the chain first.
      for (const change of mine) changeRecord(w.state.chains.find((c) => c.index === change.index)!, change.spentTime);
      if (mine.length > 0) w.state.recordsChanged = true;
      w.state.changesHeld += changes.length / FIRST_COIN_CHANGE_BYTES;
    }
    if (chunks.length > 0) w.spends = withChunks(w.spends, w.spendsHeld, chunks);
    // A new candidate, a chain whose last coin a new spend names, a changed Night record: incoming, read after the delay.
    markFoundDust(this.wallet.platform.ledger, this.wallet.keys, w, value.height);
    this.#at.dust = value.height;
    return "applied";
  }
}

export { toHex };

/** A module's answer that the server does not serve it: `404` (no module route, or a file route of no module). */
function notServed(e: unknown): boolean {
  return e instanceof ServerError && e.status === 404;
}
