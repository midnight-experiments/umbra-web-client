/**
 * The page, in three tabs:
 *
 * - **Wallet**: at first a choice, a new wallet or an existing one restored from its mnemonic; then the Dust total,
 *   one row a shielded token (its coins on a click) and one row an unshielded token (its outputs on a click). The
 *   wallet's addresses are in the Receive sheet.
 * - **Details**: the last sync phase by phase (requests, PIR calls, bytes, time), every request the server received,
 *   the tables' and the held data's sizes, a measurement of the scan, the ledger parameters, the earlier syncs.
 * - **Config**: the server, the network and its genesis, the start date, the padding of the calls, the scan, what is
 *   kept in the browser, the following of new heights.
 *
 * The wallet itself runs in a Web Worker (`../worker.ts`). The page holds no key: a mnemonic typed here goes to the
 * worker and its field is emptied; a new wallet's words are shown once, until dismissed.
 */

import "@fontsource/outfit/latin-300.css";
import "@fontsource/outfit/latin-400.css";
import "@fontsource/outfit/latin-500.css";
import "@fontsource/outfit/latin-600.css";

import { bech32m } from "@scure/base";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

import type { PhaseCost } from "../net/meter.js";
import { defaultAddress, PUBLIC_NODE, PUBLIC_SERVER } from "../net/public.js";
import type { Padding } from "../pir/reader.js";
import { addressBookEntries } from "../send/address-book.js";
import { amountTyped, parseUnits } from "../send/amount.js";
import { keptText, outcomeText } from "../send/outcome.js";
import { MATERIAL_FILES, materialUrl } from "../prove/material.js";
import type { TransferReview, TransferStep } from "../send/transfer.js";
import { type ChainView, type CoinView, estimateProofs, type LastProof, type OutputView, type ProvingView, type SendPlan, type SentTransfer, type SyncReport, type WalletOptions } from "../wallet.js";
import type { Reply, Request, State } from "../worker.js";
import { IndexedDbStorage } from "../storage/indexeddb.js";
import { deleteUnder } from "../storage/storage.js";
import { syncProgress } from "./progress.js";

/** The shielded test tokens of Preprod the page names; any other token type is shown by its first bytes, in base units. */
const TOKENS: Record<string, { symbol: string; decimals: number }> = {
  "087d1d5d35316e7e25a1b069ac302742547d784f46410deb4d20266fd3ea9f1f": { symbol: "twETH", decimals: 18 },
  a5c902be8fff1a0c3f10a926b24c3eaa8a93215535915b5af47d2c6a59febab5: { symbol: "twUSDC", decimals: 6 },
  ccfdc19774aea0e419bc53a6e65e0d13792e858dde64c7383ca4586aebb96975: { symbol: "pssUSD", decimals: 6 },
};

/** The unshielded tokens the page names: Night, the ledger's native token, whose type is 32 zero bytes. */
const UNSHIELDED_TOKENS: Record<string, { symbol: string; decimals: number }> = {
  [`${"0".repeat(64)}`]: { symbol: "NIGHT", decimals: 6 },
};

/** The networks the page knows: the address prefix, and the genesis a manifest must name (empty: the server's is taken). */
const NETWORKS: Record<string, { label: string; genesis: string }> = {
  preprod: { label: "Preprod", genesis: "df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b" },
  preview: { label: "Preview", genesis: "" },
  mainnet: { label: "Mainnet", genesis: "" },
  undeployed: { label: "Undeployed (local)", genesis: "" },
};

type ScannerChoice = "auto" | "cpu" | "webgpu";

/** What the Config tab holds. Nothing of it is secret; it is kept in the browser's local storage. */
interface Config {
  server: string;
  network: string;
  genesis: string;
  startDate: string;
  padding: Padding;
  scanner: ScannerChoice;
  persist: boolean;
  follow: boolean;
  /** Blocks to wait before reading what the scan found (the manifest, the masks, the calls); 0: at once. */
  delay: number;
  /**
   * Where a transfer is proved: `page`, the prover inside this page (the default), or `server`, the proof server at
   * `prover`. `material` is where the page's prover downloads its proving material from, and `threads` its pool's
   * size (0: as many as the page allows).
   */
  proving: "page" | "server";
  prover: string;
  material: string;
  threads: number;
  /** The node a transfer is submitted to. */
  node: string;
}

// The addresses the dev server was started with (`vite.config.ts`), empty when it was given none.
declare const __UMBRA_SERVER__: string;
declare const __PROOF_SERVER__: string;
declare const __MIDNIGHT_NODE__: string;
/** This page's own paths to the three, which the dev server forwards: for a server that does not answer a page on another origin. */
const PROXY = {
  server: `${location.origin}/umbra`,
  prover: `${location.origin}/prover`,
  material: `${location.origin}/srs`,
  node: `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/midnight-node`,
};

const CONFIG_KEY = "umbra-wallet-config";
const defaultConfig = (): Config => ({
  server: defaultAddress(__UMBRA_SERVER__, PROXY.server, PUBLIC_SERVER),
  network: "preprod",
  genesis: NETWORKS.preprod!.genesis,
  startDate: "",
  padding: "pow2",
  scanner: "auto",
  persist: true,
  follow: true,
  // 0: what the scan finds is read at once.
  delay: 0,
  // A transfer is proved in this page. A proof server is a second choice: there is no public one, so its default is
  // the page's own path to the user's.
  proving: "page",
  prover: defaultAddress(__PROOF_SERVER__, PROXY.prover),
  // The public source of the proving material answers no page on another origin: this page's own path to it.
  material: PROXY.material,
  threads: 0,
  node: defaultAddress(__MIDNIGHT_NODE__, PROXY.node, PUBLIC_NODE),
});

function loadConfig(): Config {
  try {
    const stored = JSON.parse(localStorage.getItem(CONFIG_KEY) ?? "{}") as Partial<Config>;
    return { ...defaultConfig(), ...stored };
  } catch {
    return defaultConfig();
  }
}

function saveConfig(): void {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(ui.config));
  } catch {
    // A browser that refuses local storage keeps the configuration for this session only.
  }
}

/**
 * The wallet's worker and the scan's threads: started when the page loads, and again after a Logout, which ends them
 * (their requests, their socket to the topics, their scan and any further write to storage stop at once).
 */
let worker: Worker;
let scanners: Worker[] = [];
/** Settled once the worker's modules are loaded and it takes requests. */
let ready: Promise<void>;
/** Rises at each Logout: a request of an earlier session changes nothing on the screens when it ends. */
let session = 0;
let nextId = 1;
/** A request's answer: the wallet's state, and for some requests a value of their own. */
type Answer = Omit<Extract<Reply, { id: number }>, "id" | "error">;
const waiting = new Map<number, { resolve: (answer: Answer) => void; reject: (error: Error) => void }>();
/** When the last sync ended, for the sync made on coming back to the page. */
let lastSync = 0;

/**
 * A transfer in the Send sheet: the form; the review, worked out from what the wallet holds with no request and no
 * proof; the sending, every step from the build to the submission; its outcome.
 */
interface SendState {
  phase: "form" | "review" | "sending" | "done";
  /** Which opening of the sheet this form belongs to: a sync that ends after another opening changes nothing on it. */
  opening: number;
  /** The form's values, kept across the sheet's redraws. */
  type: string;
  address: string;
  amount: string;
  problem: string;
  /** The sync that opening Send started is running; what it failed with. */
  syncing: boolean;
  syncFailure: string;
  /** Review was pressed during that sync: the form is read once it has ended. */
  waiting: boolean;
  /** The address book's list is shown in place of the form. */
  book: boolean;
  /** The transfer's steps, each with its state, and one note a build after the first. */
  steps: readonly TransferStep[];
  notes: readonly string[];
  /** What the node reported, in order. */
  statuses: string[];
  /** What the form asked for, and what it would spend: the review shows these. */
  request: SendRequest | undefined;
  plan: SendPlan | undefined;
  /** The transfer being sent, once it is built: its fee, and its hash once it is proved. */
  review: TransferReview | undefined;
  /** Cancel was pressed while the transfer was being sent. */
  cancelling: boolean;
  /** How it ended: the record of a transfer that was submitted, or the text of one that was not. */
  result: SentTransfer | undefined;
  failure: string;
}
/** A transfer as the Send form asks for it: `kind` only for an unshielded one, the amount in base units. */
interface SendRequest {
  kind?: "unshielded";
  type: string;
  amount: string;
  to: string;
}
let openings = 0;
const newSend = (): SendState => ({
  phase: "form",
  opening: ++openings,
  type: "",
  address: "",
  amount: "",
  problem: "",
  syncing: false,
  syncFailure: "",
  waiting: false,
  book: false,
  steps: [],
  notes: [],
  statuses: [],
  request: undefined,
  plan: undefined,
  review: undefined,
  cancelling: false,
  result: undefined,
  failure: "",
});

type Tab = "wallet" | "details" | "config";
/** The three addresses of Config, each with a Test button. */
type UrlKey = "server" | "prover" | "material" | "node";
interface UrlTest {
  readonly state: "running" | "ok" | "failed";
  readonly text: string;
}
const TABS: readonly Tab[] = ["wallet", "details", "config"];
/** The browser's own bar takes the screen's colour on a phone. */
const THEME_COLOR: Record<Tab, string> = { wallet: "#0000FE", details: "#FFFFFF", config: "#0A0A0A" };

const ui = {
  tab: "wallet" as Tab,
  state: undefined as State | undefined,
  busy: "",
  phases: [] as readonly PhaseCost[],
  error: "",
  config: loadConfig(),
  /** The rows of the Wallet tab that are open: `dust`, or a token type. */
  open: new Set<string>(),
  /** A new wallet's words, shown until dismissed. */
  newWords: "",
  /** With no wallet open: false shows the choice between a new wallet and a restored one, true the mnemonic's field. */
  restoring: false,
  /** Whether the words typed on Restore show as dots: so each time that screen opens. */
  wordsHidden: true,
  /** The request under way, by its method; empty when none is. */
  running: "" as Request["method"] | "",
  /** Why the last sync failed; empty when it passed. Kept apart from `error`, which the next request clears. */
  syncFailure: "",
  /** The last test of each address in Config. */
  tests: {} as Partial<Record<UrlKey, UrlTest>>,
  notice: "",
  /** The sheet over the screen: the wallet's addresses to receive at, the form of a send, or a list of Details. */
  sheet: "" as "" | "receive" | "send" | "frames" | "syncs",
  /** Whether the status's list, under the header's dot and height, is open. */
  statusOpen: false,
  /** The Send sheet: where a transfer is between its form and the chain. */
  send: newSend(),
};

/** What the worker says on its own, and its answers to the page's requests. */
function onReply(reply: Reply): void {
  if ("event" in reply) {
    if (reply.event === "ready") return;
    if (reply.event === "send-steps") {
      ui.send.steps = reply.steps;
      ui.send.notes = reply.notes;
      // The transfer's figures once it is built: its fee, and its hash once it is proved.
      if (reply.review !== null) ui.send.review = reply.review;
      if (reply.state !== undefined) ui.state = reply.state;
      drawSend();
      return;
    }
    if (reply.event === "proving") {
      if (ui.state !== undefined) ui.state = { ...ui.state, view: { ...ui.state.view, send: { ...ui.state.view.send, proving: reply.proving } } };
      drawProving();
      return;
    }
    if (reply.event === "send-status") {
      ui.send.statuses.push(reply.status);
      drawSend();
      return;
    }
    if (reply.event === "send-checked") {
      ui.state = reply.state;
      drawSend();
      return;
    }
    if (reply.event === "phases") ui.phases = reply.phases;
    else ui.state = reply.state;
    render();
    return;
  }
  const entry = waiting.get(reply.id);
  waiting.delete(reply.id);
  if (reply.error !== undefined) entry?.reject(new Error(reply.error));
  else entry?.resolve(reply);
}

/**
 * Starts the wallet's worker and the scan's threads: workers made by the page, each reached by the wallet's worker
 * over a port of its own.
 */
function startWorkers(): void {
  const started = new Worker(new URL("../worker.ts", import.meta.url), { type: "module" });
  worker = started;
  ready = new Promise<void>((resolve) => {
    started.onmessage = (event: MessageEvent<Reply>) => {
      // A worker a Logout ended says nothing more.
      if (started !== worker) return;
      if ("event" in event.data && event.data.event === "ready") resolve();
      onReply(event.data);
    };
  });
  const threads = Math.max(1, Math.min(8, (navigator.hardwareConcurrency ?? 2) - 1));
  const ports: MessagePort[] = [];
  scanners = [];
  for (let i = 0; i < threads; i++) {
    const channel = new MessageChannel();
    const scanner = new Worker(new URL("../scan/scan-worker.ts", import.meta.url), { type: "module" });
    scanner.postMessage({ port: channel.port2 }, [channel.port2]);
    scanners.push(scanner);
    ports.push(channel.port1);
  }
  void call({ method: "scan-ports", ports }, ports).catch(() => undefined);
}

/** Ends the workers at once, and every request that waited for an answer with them. */
function stopWorkers(): void {
  worker.terminate();
  for (const scanner of scanners) scanner.terminate();
  for (const entry of waiting.values()) entry.reject(new Error("the wallet was logged out"));
  waiting.clear();
}

/** A request to the wallet's worker, and its whole answer. */
async function ask(request: Request, transfer: Transferable[] = []): Promise<Answer> {
  const asked = worker;
  await ready;
  if (asked !== worker) throw new Error("the wallet was logged out");
  const id = nextId++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    asked.postMessage({ id, request }, transfer);
  });
}

/** A request whose answer is the wallet's state. */
async function call(request: Request, transfer: Transferable[] = []): Promise<State | undefined> {
  return (await ask(request, transfer)).state;
}

async function run(what: string, request: Request): Promise<boolean> {
  // A request that needs a wallet is not sent when none is open: a sequence of requests a Logout ended does not go on.
  if (ui.state === undefined && request.method !== "open") return false;
  const mine = session;
  ui.busy = what;
  ui.running = request.method;
  ui.error = "";
  ui.phases = [];
  render(true);
  try {
    const state = await call(request);
    // Under way when a Logout came: it changes nothing on the screens.
    if (mine !== session) return false;
    ui.state = state;
    // A sync's or an update's own report: the topic's updates may have added theirs since.
    const last =
      request.method === "sync"
        ? state?.reports.findLast((r) => r.kind === "first" || r.kind === "incremental")
        : request.method === "update"
          ? state?.reports.findLast((r) => r.kind === "update")
          : state?.reports.at(-1);
    if (request.method === "sync" || request.method === "update") lastSync = Date.now();
    if (last?.error !== undefined && (request.method === "sync" || request.method === "update" || request.method === "history")) ui.error = last.error;
  } catch (error) {
    if (mine !== session) return false;
    ui.error = (error as Error).message;
  } finally {
    if (mine === session) {
      ui.busy = "";
      ui.running = "";
      if (request.method === "sync") ui.syncFailure = ui.error;
      render(true);
    }
  }
  return ui.error === "";
}

/** The wallet's options as the Config tab holds them. */
function walletOptions(config: Config): WalletOptions {
  return {
    network: config.network,
    ...(config.genesis.trim() === "" ? {} : { expectedGenesis: config.genesis.trim() }),
    ...(config.startDate === "" ? {} : { startDate: Math.floor(Date.parse(`${config.startDate}T00:00:00Z`) / 1000) }),
    padding: config.padding,
    maxCalls: 4,
    delayBlocks: config.delay,
    ...(config.proving !== "server" || config.prover.trim() === "" ? {} : { prover: config.prover.trim() }),
    ...(config.threads > 0 ? { threads: config.threads } : {}),
    ...(config.node.trim() === "" ? {} : { node: config.node.trim() }),
  };
}

async function openWallet(secret: string): Promise<void> {
  const c = ui.config;
  // Every section and row is folded again when a wallet is opened.
  ui.open.clear();
  const opened = await run("Deriving the keys…", { method: "open", server: c.server.trim(), secret, persist: c.persist, scanner: c.scanner, options: walletOptions(c) });
  if (!opened || ui.state === undefined) return;
  await run("Syncing…", { method: "sync" });
  if (c.follow) await run("", { method: "follow" });
}

// ── formatting ───────────────────────────────────────────────────────────────────────────────────────────────────

const esc = (text: unknown): string => String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const int = (n: number): string => n.toLocaleString("en-US");

function units(value: string, decimals: number): string {
  if (decimals === 0) return BigInt(value).toLocaleString("en-US");
  const digits = value.padStart(decimals + 1, "0");
  const whole = BigInt(digits.slice(0, -decimals)).toLocaleString("en-US");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return fraction === "" ? whole : `${whole}.${fraction.slice(0, 8)}`;
}

/** A balance in base units with a fixed count of decimals, cut and not rounded: the whole part and the fraction apart. */
function fixedUnits(value: bigint, decimals: number, shown: number): [string, string] {
  const digits = value.toString().padStart(decimals + 1, "0");
  return [BigInt(digits.slice(0, -decimals)).toLocaleString("en-US"), digits.slice(-decimals).slice(0, shown)];
}

/** A balance in base units as a decimal amount, every digit kept and no separators: what a form field takes. */
function exactUnits(value: string, decimals: number): string {
  if (decimals === 0) return value;
  const digits = value.padStart(decimals + 1, "0");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return digits.slice(0, -decimals) + (fraction === "" ? "" : `.${fraction}`);
}

const tokenOf = (type: string): { symbol: string; decimals: number } => TOKENS[type] ?? { symbol: `${type.slice(0, 8)}…`, decimals: 0 };
const unshieldedTokenOf = (type: string): { symbol: string; decimals: number } => UNSHIELDED_TOKENS[type] ?? { symbol: `${type.slice(0, 8)}…`, decimals: 0 };
/** A transfer's token: an unshielded token for an unshielded transfer, a shielded one otherwise. */
const transferToken = (transfer: { readonly kind?: string; readonly type: string }): { symbol: string; decimals: number } => (transfer.kind === "unshielded" ? unshieldedTokenOf(transfer.type) : tokenOf(transfer.type));
/**
 * The Send form's token choice: a shielded token by its type, an unshielded one by `u:` and its type (the two kinds of
 * token type are different sets, and a value of one could be a value of the other).
 */
const UNSHIELDED_CHOICE = "u:";
const choiceOf = (value: string): { readonly kind: "shielded" | "unshielded"; readonly type: string } =>
  value.startsWith(UNSHIELDED_CHOICE) ? { kind: "unshielded", type: value.slice(UNSHIELDED_CHOICE.length) } : { kind: "shielded", type: value };
const choiceToken = (value: string): { symbol: string; decimals: number } => transferToken(choiceOf(value));
const bytes = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} kB` : `${n} B`);
/** Bytes sent and received as one figure in the unit of the larger: `0.42/1.34 MB U/D`. */
function upDown(up: number, down: number): string {
  const most = Math.max(up, down);
  const [unit, per, places] = most >= 1e6 ? (["MB", 1e6, 2] as const) : most >= 1e3 ? (["kB", 1e3, 1] as const) : (["B", 1, 0] as const);
  const figure = (n: number): string => (n === 0 ? "0" : (n / per).toFixed(places));
  return `${figure(up)}/${figure(down)} ${unit} U/D`;
}
const ms = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${n.toFixed(0)} ms`);
const plural = (n: number, one: string, many = `${one}s`): string => `${int(n)} ${n === 1 ? one : many}`;

/** The accordion's toggle: a plus of 1.5px strokes that turns to a cross when its row is open. */
const PLUS = `<span class="plus" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 5v14M5 12h14"/></svg></span>`;
/** The eye of the Restore screen's field: an eye while the words are hidden, a crossed one while they show. */
const eyeIcon = (crossed: boolean): string =>
  `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>${crossed ? `<path d="M4 4l16 16"/>` : ""}</svg>`;
const EYE = eyeIcon(false);
const BOOK = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 6.5C10.2 5.2 7.6 4.6 4 4.8v13c3.6-.2 6.2.4 8 1.7 1.8-1.3 4.4-1.9 8-1.7v-13c-3.6-.2-6.2.4-8 1.7Z"/><path d="M12 6.5v13"/></svg>`;
const EYE_CROSSED = eyeIcon(true);
const badge = (text: string, tone = ""): string => `<span class="badge ${tone}">${esc(text)}</span>`;

/** A table whose rows become cards on a narrow screen: each cell carries its column's name. */
function table(headers: readonly (readonly [string, boolean?])[], rows: readonly (readonly string[])[], rowClasses: readonly string[] = []): string {
  const head = headers.map(([h, num]) => `<th${num ? ' class="num"' : ""}>${esc(h)}</th>`).join("");
  const body = rows
    .map(
      (cells, r) =>
        `<tr class="${rowClasses[r] ?? ""}">${cells
          // A cell that says nothing (0, 0 B, 0 ms) is left out of a row's card on a narrow screen.
          .map((cell, i) => `<td class="${headers[i]?.[1] ? "num" : ""}${i > 0 && /^0( B| ms)?$/.test(cell) ? " zero" : ""}" data-label="${esc(headers[i]?.[0] ?? "")}">${cell}</td>`)
          .join("")}</tr>`,
    )
    .join("");
  return `<div class="table-wrap"><table class="stack"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/**
 * A table shown collapsed: one line a row (its name and its main figure), and the row's other figures on a tap. `key`
 * names the row among the rows that are open.
 */
interface FoldedRow {
  readonly key: string;
  /** The row's name, as HTML. */
  readonly title: string;
  /** Its main figure, at the line's end. */
  readonly value: string;
  /** A line in small type under the figure, as HTML. */
  readonly under?: string;
  /** Its other figures: a name and a value each. One that says nothing (0, 0 B, 0 ms) is left out. */
  readonly cells: readonly (readonly [string, string])[];
  readonly note?: string;
}

function foldedTable(rows: readonly FoldedRow[], total?: { readonly title: string; readonly value: string; readonly under?: string; readonly note: string }): string {
  const lines = rows
    .map((row) => {
      const open = ui.open.has(row.key);
      const cells = row.cells.filter(([, value]) => !/^0( B| ms)?$/.test(value));
      return `<div class="fold">
        <button class="row-button" type="button" data-action="toggle" data-key="${esc(row.key)}" aria-expanded="${open}">
          <span class="fold-title">${row.title}</span><span class="fold-value">${row.value}</span>${PLUS}${row.under === undefined ? "" : `<span class="fold-sub">${row.under}</span>`}
        </button>
        ${
          open
            ? `<div class="detail"><dl class="pairs">${cells.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${value}</dd></div>`).join("")}</dl>${row.note ? `<p class="small dim">${esc(row.note)}</p>` : ""}</div>`
            : ""
        }
      </div>`;
    })
    .join("");
  const sum = total === undefined ? "" : `<div class="fold total"><div class="fold-line"><span class="fold-title">${esc(total.title)}</span><span class="fold-value">${total.value}${total.under === undefined ? "" : `<span class="fold-under">${total.under}</span>`}</span></div><p class="small dim">${esc(total.note)}</p></div>`;
  return `<div class="folds">${lines}${sum}</div>`;
}

/** Lines of a name and a value. */
/** A value of a line of pairs that may be longer than the line: it wraps between words, under its label's line. */
function wrap(html: string): string {
  return `<span class="wrap">${html}</span>`;
}

function pairs(rows: readonly (readonly [string, string])[], totalLast = false): string {
  return `<dl class="pairs">${rows.map(([label, value], i) => `<div class="${totalLast && i === rows.length - 1 ? "total" : ""}"><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
}

/**
 * A sync's phases, collapsed: each line a phase with its ordinal, its time and, under the time, the bytes it sent and
 * received (a phase with no request shows the time alone); its requests, calls and note on a tap.
 */
function phasesTable(phases: readonly PhaseCost[], totals: SyncReport["totals"] | undefined, key: string): string {
  // The phases are a sequence: each carries its ordinal, zero-padded, as the design system numbers its lists.
  const rows = phases.map(
    (p, i): FoldedRow => ({
      key: `${key}:${i}`,
      title: `<span class="ordinal">${String(i + 1).padStart(2, "0")}</span>${esc(p.phase)}`,
      value: ms(p.ms),
      ...(p.bytesUp + p.bytesDown > 0 ? { under: upDown(p.bytesUp, p.bytesDown) } : {}),
      cells: [
        ["Requests", String(p.requests)],
        ["PIR calls", String(p.calls)],
        ["Up", bytes(p.bytesUp)],
        ["Down", bytes(p.bytesDown)],
        ["Of the time, network", ms(p.networkMs)],
      ],
      ...(p.note ? { note: p.note } : {}),
    }),
  );
  return foldedTable(
    rows,
    totals === undefined
      ? undefined
      : {
          title: "Total",
          value: ms(totals.ms),
          // The bytes sent and received in all, under the time.
          under: upDown(totals.bytesUp, totals.bytesDown),
          note: `${plural(totals.requests, "request")}, ${plural(totals.calls, "PIR call")}; ${ms(totals.networkMs)} of the time on the network`,
        },
  );
}

// ── the Wallet tab ───────────────────────────────────────────────────────────────────────────────────────────────

function welcome(): string {
  const c = ui.config;
  const off = ui.busy ? "disabled" : "";
  const status = `${ui.busy ? `<p class="small">${esc(ui.busy)}</p>` : ""}
    ${ui.error ? `<p class="bad">${esc(ui.error)}</p>` : ""}`;
  // The server's line stands at the foot of the screen, under the card.
  const foot = `<p class="dim small welcome-foot">Server ${esc(c.server)} on ${esc(NETWORKS[c.network]?.label ?? c.network)}. Change it in <a href="#" data-action="tab" data-tab="config">Config</a>.</p>`;
  if (!ui.restoring)
    return `<section class="card">
    <h2>Your wallet</h2>
    <div class="actions stack">
      <button class="primary" type="button" data-action="new" ${off}>Create new wallet</button>
      <button type="button" data-action="restore" ${off}>Restore wallet</button>
    </div>
    ${status}
  </section>${foot}`;
  return `<section class="card">
    <h2>Restore wallet</h2>
    <p class="dim small">Type your wallet's words. They stay in this tab's memory: they are never stored or sent.</p>
    <label for="secret">Mnemonic (12 to 24 words)</label>
    <div class="secret-box">
      <textarea id="secret" class="secret${ui.wordsHidden ? "" : " shown"}" rows="3" autocomplete="off" autocapitalize="off" spellcheck="false" ${off}></textarea>
      <button id="words-eye" class="ghost small eye" type="button" data-action="words-eye" aria-label="${ui.wordsHidden ? "Show the words" : "Hide the words"}" aria-pressed="${!ui.wordsHidden}">${ui.wordsHidden ? EYE : EYE_CROSSED}</button>
    </div>
    <div class="actions">
      <button class="primary" type="button" data-action="open" ${off}>OK</button>
      <button type="button" data-action="choose" ${off}>Back</button>
    </div>
    ${status}
  </section>${foot}`;
}

/**
 * A token's coins, one line each: the amount and whether it is spent. A click opens the coin's other figures: its
 * position, where it was spent, the path held for it, its commitment.
 */
function coinRows(coins: readonly CoinView[], decimals: number): string {
  const lines = coins
    .map((c) => {
      const key = `coin:${c.commitment}`;
      const open = ui.open.has(key);
      const state = c.spent ? badge("spent") : c.sentIn !== undefined ? badge("sent, not seen yet", "warning") : badge("unspent", "success");
      const cells: [string, string][] = [
        ["Position", int(c.position)],
        ...(c.spent ? [["Spent at", c.spentHeight === undefined ? "height not read yet" : `height ${int(c.spentHeight)}`] as [string, string]] : []),
        ["Path", c.spent ? "–" : wrap(c.pathHeight === undefined ? "group not read yet" : `to the root of ${int(c.pathHeight)}${c.groupReadFull ? "" : " (group still filling)"}`)],
        ["Commitment", `<span class="mono break">${esc(c.commitment)}</span>`],
      ];
      return `<div class="fold coin${c.spent ? " spent" : ""}">
        <button class="row-button" type="button" data-action="toggle" data-key="${esc(key)}" aria-expanded="${open}">
          <span class="fold-title amount">${units(c.value, decimals)}</span><span class="fold-value">${state}</span>${PLUS}
        </button>
        ${open ? `<div class="detail">${pairs(cells)}</div>` : ""}
      </div>`;
    })
    .join("");
  return `<div class="folds coins">${lines}</div>`;
}

/**
 * An unshielded token's outputs, one line each: the amount and whether it is spent. A click opens the output's other
 * figures: where it was created and spent, and the intent hash and output number that name it.
 */
function outputRows(outputs: readonly OutputView[], decimals: number): string {
  const lines = outputs
    .map((o) => {
      const key = `output:${o.intentHash}/${o.outputNo}`;
      const open = ui.open.has(key);
      const state = o.spent ? badge("spent") : o.sentIn !== undefined ? badge("sent, not seen yet", "warning") : badge("unspent", "success");
      const cells: [string, string][] = [
        ["Created at", wrap(`height&nbsp;${int(o.height)}, transaction&nbsp;${int(o.txIndex)}`)],
        ...(o.blockTime === null ? [] : [["Block time", wrap(`${esc(o.blockTime.slice(0, 19).replace("T", " "))} UTC`)] as [string, string]]),
        ...(o.spentHeight === undefined ? [] : [["Spent at", wrap(`height&nbsp;${int(o.spentHeight)}, transaction&nbsp;${int(o.spentTransaction ?? 0)}`)] as [string, string]]),
        ["Output", wrap(`number ${int(o.outputNo)} of the intent`)],
        ["Intent hash", `<span class="mono break">${esc(o.intentHash)}</span>`],
      ];
      return `<div class="fold coin${o.spent ? " spent" : ""}">
        <button class="row-button" type="button" data-action="toggle" data-key="${esc(key)}" aria-expanded="${open}">
          <span class="fold-title amount">${units(o.value, decimals)}</span><span class="fold-value">${state}</span>${PLUS}
        </button>
        ${open ? `<div class="detail">${pairs(cells)}</div>` : ""}
      </div>`;
    })
    .join("");
  return `<div class="folds coins">${lines}</div>`;
}

/**
 * The Wallet tab's card of unshielded tokens: one row a token type with its balance (the sum of the outputs with no
 * spent height) and its outputs on a click. In place of the rows it says when the server does not serve them, when the
 * last read failed, or that this wallet has no unshielded key.
 */
function unshieldedCard(s: State): string {
  const u = s.view.unshielded;
  if (u === null) {
    return `<section class="card" id="unshielded">
      <h2>Unshielded tokens</h2>
      <p class="dim small">This wallet has no unshielded key: it was opened from a Zswap seed, which holds shielded keys only.</p>
    </section>`;
  }
  const types = [...new Set(u.outputs.map((o) => o.type))];
  const tokens = types
    .map((type) => {
      const t = unshieldedTokenOf(type);
      const outputs = u.outputs.filter((o) => o.type === type);
      const unspent = outputs.filter((o) => !o.spent);
      const pending = unspent.filter((o) => o.sentIn !== undefined);
      const balance = u.balances.find((b) => b.type === type)?.value ?? "0";
      const key = `${UNSHIELDED_CHOICE}${type}`;
      const open = ui.open.has(key);
      return `<div class="token">
        <button class="row-button" type="button" data-action="toggle" data-key="${esc(key)}" aria-expanded="${open}">
          <span class="row-main"><span class="symbol">${esc(t.symbol)}</span><span class="small dim">${plural(unspent.length, "output")}${outputs.length > unspent.length ? `, ${int(outputs.length - unspent.length)} spent` : ""}${
            pending.length > 0 ? `, ${int(pending.length)} sent and not seen yet` : ""
          }</span></span>
          <span class="amount-big">${units(balance, t.decimals)}</span>${PLUS}
        </button>
        ${open ? `<div class="detail">${outputRows(outputs, t.decimals)}<p class="dim small mono break">Token type ${esc(type)}</p></div>` : ""}
      </div>`;
    })
    .join("");
  const state =
    u.served === false
      ? `<p class="small" id="unshielded-not-served">This server does not serve unshielded tokens (its module <span class="mono">mod-unshielded</span> answers not found). The shielded tokens and the Dust are not affected.${u.outputs.length > 0 ? " The outputs below are what an earlier read held." : ""}</p>`
      : u.problem !== null
        ? `<p class="bad small break" id="unshielded-problem">The unshielded outputs could not be read: ${esc(u.problem)}${u.height === null ? "" : `. The outputs below are of height ${int(u.height)}`}.</p>`
        : u.height === null
          ? `<p class="dim small">Not read yet: a sync reads them.</p>`
          : "";
  const none = u.height !== null && types.length === 0 && u.served !== false ? `<p class="dim small">No unshielded output of this wallet's address at height ${int(u.height)}.</p>` : "";
  const topic = u.served === true && u.topic === "refused" ? `<p class="dim small">The server refused the topic of new outputs: they are read again about every 10 seconds, and at each sync.</p>` : "";
  return `<section class="card" id="unshielded">
    <h2>Unshielded tokens</h2>
    ${state}${none}${types.length === 0 ? "" : `<div class="tokens">${tokens}</div>`}${topic}
  </section>`;
}

function chainRows(chains: readonly ChainView[]): string {
  return table(
    [["First coin", true], ["Night", true], ["Night state"], ["Coin now at", true], ["Fees paid", true], ["Check"], ["Worth, DUST", true]],
    chains.map((c) => [
      int(c.index),
      units(c.nightValue, 6),
      c.nightSpentTime === null ? badge("unspent", "success") : badge(`spent ${new Date(Number(c.nightSpentTime) * 1000).toISOString().slice(0, 10)}`),
      int(c.position),
      String(c.steps),
      badge(c.status, c.status === "checked" ? "success" : "warning"),
      units(c.value, 15),
    ]),
  );
}

/** Bytes as kilobytes of 1,000 with one decimal, rounded to the nearest tenth: 482,650 is "482.7". */
const kilobytes = (n: number): string => {
  const tenths = Math.floor((n + 50) / 100);
  return `${int(Math.floor(tenths / 10))}.${tenths % 10}`;
};

/**
 * The sync's status, in the header's top right on every tab: a dot and the height the wallet's files are at. A click
 * (or Enter on it) opens a list of eight rows, a name and its value each, then a problem's message when there is one
 * and three buttons: Incremental Sync, Full Sync and Details. A click outside it, Escape, or one of its buttons closes
 * it.
 */
function syncStatus(s: State): string {
  const v = s.view;
  const running = ui.busy !== "";
  const follow = v.following;
  const height = follow?.shieldedHeight ?? v.shielded.height;
  // The last sync that passed, full or incremental: when it ended, how long it took, what it sent and received.
  const last = [s.lastFull, s.lastIncremental].filter((r): r is SyncReport => r !== null && r.error === undefined).sort((x, y) => x.startedAt.localeCompare(y.startedAt)).at(-1);
  const update = s.lastUpdate;
  const coins = v.shielded.pending;
  const dust = v.dust?.pending ?? 0;
  const rows: readonly (readonly [string, string, string])[] = [
    ["last-sync", "Last sync", ui.running === "sync" ? esc(syncProgress(ui.phases, v.dust !== null).step) : last === undefined ? "Not synced yet" : `${clock(endedAt(last))}, ${ms(last.wallMs)}`],
    ["up", "KB up", last === undefined ? "–" : kilobytes(last.totals.bytesUp)],
    ["down", "KB down", last === undefined ? "–" : kilobytes(last.totals.bytesDown)],
    ["socket", "WebSocket enabled", follow === null ? "No" : follow.connected ? "Yes, connected" : "Yes, connecting"],
    [
      "files",
      "Files",
      follow === null
        ? v.socket?.state === "stopped"
          ? "As the last sync left them"
          : "Read by syncs only"
        : follow.connected
          ? follow.inStep
            ? "In step with the WebSocket"
            : "Being put in step"
          : "Tails read every 10&nbsp;s",
    ],
    ["height", "Files' last height", height === null ? "–" : int(height)],
    ["incoming", "Incoming", coins + dust === 0 ? "None" : [coins > 0 ? plural(coins, "coin") : "", dust > 0 ? plural(dust, "Dust coin") : ""].filter((t) => t !== "").join(", ")],
    [
      "update",
      "Last update",
      update === null
        ? "None yet"
        : `${clock(endedAt(update))}, ${update.error !== undefined ? "failed" : `${plural(update.totals.requests, "request")}${update.totals.calls > 0 ? ` (${plural(update.totals.calls, "call")})` : ""}, ${kilobytes(update.totals.bytesDown)}&nbsp;KB down`}`,
    ],
  ];
  // The dot: filled while new heights arrive, hollow when they do not, beating during a sync, and the problem's colour.
  const dot = ui.error ? "danger" : running ? "busy" : follow?.connected && follow.inStep ? "live" : follow !== null ? "waiting" : "off";
  const about = ui.error ? "a problem" : running ? "syncing" : follow?.connected ? (follow.inStep ? "following new heights" : "putting the files in step") : follow !== null ? "not connected, reading the files' tails" : "not following";
  return `<span class="sync-dot ${dot}"></span><span class="sync-height">${height === null ? "–" : int(height)}</span><span class="sr-only">, ${about}</span>
    <div class="sync-pop" role="group" aria-label="The sync's status">
      <dl class="status-rows">${rows.map(([id, name, value]) => `<div id="status-${id}"><dt>${name}</dt><dd>${value}</dd></div>`).join("")}</dl>
      ${ui.error ? `<div class="bad small break" id="status-problem">${esc(ui.error)}</div>` : ""}
      <div class="actions stack">
        <button class="primary small" type="button" data-action="sync" ${running ? "disabled" : ""}>Incremental Sync</button>
        <button class="small" type="button" data-action="full-sync" ${running ? "disabled" : ""}>Full Sync</button>
        <p class="small dim">Deletes what is synced in this browser, keeps the key, and reads everything again</p>
        <button class="small" type="button" data-action="tab" data-tab="details">Details</button>
      </div>
    </div>`;
}

/** What the header's status drew last: it is drawn again only when it changes, so an open list keeps its place. */
let statusDrawn = "";
function drawSyncStatus(): void {
  const el = document.getElementById("sync-status");
  if (el === null) return;
  const html = ui.state === undefined ? "" : syncStatus(ui.state);
  el.hidden = ui.state === undefined;
  if (ui.state === undefined) ui.statusOpen = false;
  el.classList.toggle("open", ui.statusOpen);
  el.setAttribute("aria-expanded", String(ui.statusOpen));
  if (html === statusDrawn) return;
  statusDrawn = html;
  el.innerHTML = html;
}

/** Opens or closes the status's list. */
function setStatusOpen(open: boolean): void {
  if (ui.statusOpen === open) return;
  ui.statusOpen = open;
  drawSyncStatus();
}

/**
 * The banner at the top of the Wallet tab while the wallet knows of incoming coins: the scan of a height's entries (a
 * topic's message, or the files' tails) found an output of this wallet's, or a call left one unread. Its record, the
 * amount with it, comes with a PIR call: an update reads it once the delay set in Config has passed (at once by
 * default), and Sync now reads it at once. The banner counts the blocks left of that delay (`WalletView.readIn`).
 */
function pendingBanner(s: State): string {
  const v = s.view;
  const coins = v.shielded.pending;
  const dust = v.dust?.pending ?? 0;
  if (coins + dust === 0) return "";
  const what = [coins > 0 ? plural(coins, "incoming coin") : "", dust > 0 ? plural(dust, "incoming Dust coin") : ""].filter((t) => t !== "").join(" and ");
  // When its amount comes: the blocks left of the delay, counted down as heights arrive.
  const its = coins + dust === 1 ? "its amount" : "their amounts";
  const left = v.readIn;
  const when = left === null ? `Sync now reads ${its}.` : left === 0 ? `the next update reads ${its} privately, or Sync now.` : `an update reads ${its} privately in ${plural(left, "block")}, or Sync now at once.`;
  const running = ui.busy !== "";
  return `<section class="card warn banner" id="pending-banner">
    <div class="banner-text"><strong>${what}</strong>
      <span class="small">Seen on the chain by this device's scan; ${when}</span></div>
    <button class="primary small" type="button" data-action="sync" ${running ? "disabled" : ""}>${running ? "Syncing…" : "Sync now"}</button>
  </section>`;
}

/** The first sync while it runs: a bar of its phases ended, the phases under way in words, and where it reads from. */
function firstSyncProgress(s: State): string {
  const p = syncProgress(ui.phases, s.view.dust !== null);
  const percent = Math.round((100 * p.done) / p.total);
  const step = Math.min(p.done + 1, p.total);
  return `<section class="card first-sync" id="first-sync">
    <h2>Syncing</h2>
    <div class="progress" role="progressbar" aria-label="The first sync" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-valuetext="${percent} percent: ${esc(p.step)}, step ${step} of ${p.total}"><span style="width: ${percent}%"></span></div>
    <p id="first-sync-step">${esc(p.step)}</p>
    <p class="small dim">Step ${step} of ${p.total}. The balances show when the sync ends.</p>
    <p class="small dim one-line">From ${esc(s.view.server)}</p>
  </section>`;
}

/** The first sync that failed: its reason, and a button that syncs again. */
function firstSyncFailed(s: State): string {
  return `<section class="card first-sync" id="first-sync">
    <h2>The first sync failed</h2>
    <p class="bad small break">${esc(ui.syncFailure)}</p>
    <p class="small dim">Nothing of it was kept. The wallet syncs from ${esc(s.view.server)}.</p>
    <div class="actions"><button class="primary" type="button" data-action="sync">Try again</button></div>
  </section>`;
}

function walletTab(): string {
  const s = ui.state;
  if (s === undefined) return welcome();
  const v = s.view;

  const words =
    ui.newWords === ""
      ? ""
      : `<section class="card warn">
        <h2>Your new wallet's 24 words</h2>
        <p class="small">Write them down now. They are kept nowhere: without them this wallet cannot be opened again.</p>
        <div class="words mono">${esc(ui.newWords)}</div>
        <div class="actions"><button type="button" data-action="copy" data-copy="${esc(ui.newWords)}">Copy</button>
        <button class="primary" type="button" data-action="hide-words">I saved them</button></div>
      </section>`;

  const dust =
    v.dust === null
      ? `<section class="hero" id="no-dust">
        <span class="overline">Dust</span>
        <p class="small">This wallet has no Dust key: it was opened from a Zswap seed, which holds shielded keys only. Its Dust is not read, and it cannot pay a fee.</p>
      </section>`
      : v.served.dust === false
        ? `<section class="hero" id="dust-unavailable">
        <span class="overline">Dust</span>
        <span class="big">Unavailable</span>
        <p class="small dim">This server does not serve <span class="mono">mod-dust</span>: no Dust is read, and no fee can be paid.</p>
      </section>`
        : `<section class="hero">
        <button class="row-button" type="button" data-action="toggle" data-key="dust" aria-expanded="${ui.open.has("dust")}">
          <span class="row-main"><span class="overline">Dust</span><span class="big"><span id="dust-figure">${dustFigure(s)}</span> <span class="unit">DUST</span></span></span>
          <span class="row-side small">${plural(v.dust.chains.length, "chain")}${PLUS}</span>
        </button>
        <p class="small dim fee-note" id="dust-note">${dustNote(s)}</p>
        ${
          ui.open.has("dust")
            ? `<div class="detail">${v.dust.chains.length === 0 ? `<p class="dim small">No Dust chain found. Dust comes from Night registered for it.</p>` : chainRows(v.dust.chains)}
          <p class="dim small">Valued at ${esc(v.dust.at.slice(11, 19))} UTC; synced to height ${v.dust.height === null ? "–" : int(v.dust.height)}, era from ${v.dust.eraFirstHeight === null ? "–" : int(v.dust.eraFirstHeight)}.</p></div>`
            : ""
        }
      </section>`;

  // One row a token: its unspent balance, and its coins on a click.
  const types = [...new Set(v.shielded.coins.map((c) => c.type))];
  const unreadSpends = v.shielded.coins.some((c) => c.spent && c.spentHeight === undefined);
  const tokens = types
    .map((type) => {
      const t = tokenOf(type);
      const coins = v.shielded.coins.filter((c) => c.type === type);
      const unspent = coins.filter((c) => !c.spent);
      const balance = unspent.reduce((sum, c) => sum + BigInt(c.value), 0n).toString();
      const open = ui.open.has(type);
      return `<div class="token">
        <button class="row-button" type="button" data-action="toggle" data-key="${esc(type)}" aria-expanded="${open}">
          <span class="row-main"><span class="symbol">${esc(t.symbol)}</span><span class="small dim">${plural(unspent.length, "coin")}${coins.length > unspent.length ? `, ${int(coins.length - unspent.length)} spent` : ""}</span></span>
          <span class="amount-big">${units(balance, t.decimals)}</span>${PLUS}
        </button>
        ${open ? `<div class="detail">${coinRows(coins, t.decimals)}<p class="dim small mono break">Token type ${esc(type)}</p></div>` : ""}
      </div>`;
    })
    .join("");

  // A wallet with nothing synced yet shows its first sync, or why it failed, in place of balances of nothing. One whose
  // server does not serve the shielded module shows its other parts.
  if (v.shielded.height === null && v.served.shielded !== false && (ui.running === "sync" || (ui.busy === "" && ui.syncFailure !== ""))) {
    return `${words}${ui.running === "sync" ? firstSyncProgress(s) : firstSyncFailed(s)}${ui.notice ? `<section class="card"><p class="good small">${esc(ui.notice)}</p></section>` : ""}`;
  }

  // A problem or a notice shows on the screen itself; the sync's status is in the header.
  const messages = ui.error || ui.notice ? `<section class="card">${ui.error ? `<p class="bad small">${esc(ui.error)}</p>` : ""}${ui.notice ? `<p class="good small">${esc(ui.notice)}</p>` : ""}</section>` : "";
  return `${pendingBanner(s)}${words}${dust}${messages}
  <section class="card" id="shielded-card">
    <h2>Shielded tokens</h2>
    ${v.served.shielded === false ? `<p class="big">Unavailable</p><p class="small dim">This server does not serve <span class="mono">mod-shielded</span>.</p>` : types.length === 0 ? `<p class="dim small">No shielded coin found${v.shielded.height === null ? " yet" : ""}.</p>` : `<div class="tokens">${tokens}</div>`}
    ${unreadSpends ? `<div class="actions"><button type="button" data-action="history" ${ui.busy ? "disabled" : ""} title="Reads the nullifier table: it shows the server that this wallet holds a spent coin">Read where coins were spent</button></div>` : ""}
  </section>${unshieldedCard(s)}`;
}

// ── the Details tab ──────────────────────────────────────────────────────────────────────────────────────────────

function reportSummary(r: SyncReport): string {
  return (
    `Scan on ${esc(r.scanner)}.` +
    (r.shielded === undefined ? "" : ` Shielded height ${int(r.shielded.height)}: ${int(r.shielded.entries)} outputs, ${int(r.shielded.newEntries)} new; ${plural(r.shielded.settled, "coin")} settled.`) +
    (r.dust === undefined
      ? ""
      : ` Dust height ${int(r.dust.height)}: ${int(r.dust.firstCoins)} first coins, ${int(r.dust.spends)} spends, ${int(r.dust.leaves)} leaves; ${plural(r.dust.newChains, "new chain")}, ${int(r.dust.moved)} moved.`)
  );
}

/** What a report is of: a sync, the read of where coins were spent, or an update (one that made calls read privately). */
const reportKind = (r: SyncReport): string =>
  r.phases.some((p) => p.phase.startsWith("history")) ? "read of where coins were spent" : r.kind === "update" ? (r.totals.calls > 0 ? "update, read privately" : "update") : `${r.kind} sync`;

/** A report among the reports: its kind and when it started. */
const reportId = (r: SyncReport): string => `${r.kind}:${r.startedAt}`;
/** A time of day, UTC, from an ISO date. */
const clock = (at: string): string => `${esc(at.slice(11, 19))} UTC`;
/** When a report ended: its start and its own time. */
const endedAt = (r: SyncReport): string => new Date(Date.parse(r.startedAt) + r.wallMs).toISOString();

function requestsTable(r: SyncReport): string {
  return table(
    [["Phase"], ["Request"], ["Status", true], ["Up", true], ["Down", true], ["Time", true]],
    r.requests.map((q) => [`<span class="small">${esc(q.phase)}</span>`, `<span class="mono break">${esc(q.method)} /${esc(q.path)}</span>`, String(q.status), bytes(q.bytesUp), bytes(q.bytesDown), ms(q.ms)]),
  );
}

/**
 * A section of Details: its header alone, with a line under its name, until a click opens it. It stays as it was left
 * while the wallet is open, also across the other screens; every section is folded again when a wallet is opened.
 */
function section(key: string, title: string, under: string, body: () => string): string {
  const open = ui.open.has(`section:${key}`);
  return `<section class="card section" id="section-${esc(key)}">
    <h2><button class="row-button" type="button" data-action="toggle" data-key="section:${esc(key)}" aria-expanded="${open}">
      <span class="row-main"><span>${title}</span>${under === "" ? "" : `<span class="section-under">${under}</span>`}</span>${PLUS}
    </button></h2>
    ${open ? `<div class="section-body">${body()}</div>` : ""}
  </section>`;
}

/** A line that opens on a click, inside a section: the requests a sync sent. */
function foldLine(key: string, title: string, body: () => string): string {
  const open = ui.open.has(key);
  return `<div class="folds"><div class="fold">
    <button class="row-button" type="button" data-action="toggle" data-key="${esc(key)}" aria-expanded="${open}"><span class="fold-title">${title}</span><span class="fold-value"></span>${PLUS}</button>
    ${open ? `<div class="detail">${body()}</div>` : ""}
  </div></div>`;
}

/** A report's phases with their totals, its log and the requests the server received. */
function reportBody(r: SyncReport, key: string): string {
  return `${phasesTable(r.phases, r.totals, `phase:${key}`)}
    ${r.log.length === 0 ? "" : `<p class="small">${r.log.map(esc).join("<br>")}</p>`}
    ${foldLine(`requests:${key}`, `The ${plural(r.requests.length, "request")} the server received`, () => requestsTable(r))}`;
}

/**
 * "Last full sync" (the wallet's first, or the first after its data was deleted) or "Last incremental sync": always
 * there, the last of its kind however many syncs and updates came after it. While a sync runs, its phases show in the
 * section of its kind.
 */
function syncSection(s: State, full: boolean): string {
  const r = full ? s.lastFull : s.lastIncremental;
  const key = full ? "last-full" : "last-incremental";
  const live = ui.running === "sync" && ui.phases.length > 0 && full === !s.synced;
  const under = [r === null ? "None yet" : clock(r.startedAt), r?.error === undefined ? "" : `<span class="bad">failed: ${esc(r.error)}</span>`, live ? "Syncing…" : ""].filter((t) => t !== "").join(" · ");
  return section(
    key,
    `${full ? "Last full sync" : "Last incremental sync"}${r === null ? "" : `, ${ms(r.wallMs)}`}`,
    under,
    () => `${live ? `<h3 class="overline">Syncing…</h3>${phasesTable(ui.phases, undefined, "phase:live")}` : ""}
      ${
        r === null
          ? live
            ? ""
            : `<p class="dim small">None yet</p>`
          : `<p class="small dim">${reportSummary(r)}</p>${reportBody(r, key)}
      <p class="small dim">${plural(r.totals.requests, "request")}: ${bytes(r.totals.bytesUp)} up, ${bytes(r.totals.bytesDown)} down, of which ${plural(r.totals.calls, "PIR call")}. The files and masks are the same for every wallet, read by ranges that follow from the manifests alone. Each call carries encrypted requests the server cannot read, the wallet's own padded with dummies (${esc(s.view.padding)}): the server sees how many requests each table got, never which rows.</p>`
      }`,
  );
}

/** "Last update": the last update between syncs, in memory only. */
function updateSection(s: State): string {
  const r = s.lastUpdate;
  const under = r === null ? "None yet" : `${esc(reportKind(r))}, ${clock(r.startedAt)}${r.error === undefined ? "" : ` · <span class="bad">failed: ${esc(r.error)}</span>`}`;
  return section("last-update", `Last update${r === null ? "" : `, ${ms(r.wallMs)}`}`, under, () =>
    r === null
      ? `<p class="dim small">None yet</p>`
      : `<p class="small dim">${
          r.totals.calls > 0
            ? "Every file's new bytes as of one height, the scan, then the private read of what it found once the delay passed, at that height: what a sync sends."
            : "Every file's new bytes as of one height (a topic message's, else the server's), and the scan: nothing found to read privately, no manifest, no mask, no call."
        }</p>
      ${reportBody(r, "update")}
      <p class="small dim">${plural(r.totals.requests, "request")}: ${bytes(r.totals.bytesUp)} up, ${bytes(r.totals.bytesDown)} down, of which ${plural(r.totals.calls, "PIR call")}. An update runs on a return after a minute away, after a height the WebSocket missed, about every 10 seconds while it is down, and after a topic message that held something of this wallet's.</p>`,
  );
}

/** How many earlier reports Details lists; the rest are in the sheet its button opens. */
const EARLIER_SHOWN = 4;

/** The reports that are not at the top of Details, newest first: syncs, updates and reads of where coins were spent. */
function earlierReports(s: State): SyncReport[] {
  const top = new Set([s.lastFull, s.lastIncremental, s.lastUpdate].filter((r): r is SyncReport => r !== null).map(reportId));
  return s.reports.filter((r) => !top.has(reportId(r))).reverse();
}

/** An earlier report, one line: its kind and time over what it took and sent; its summary and phases on a click. */
function earlierRow(r: SyncReport): string {
  const key = `report:${reportId(r)}`;
  const open = ui.open.has(key);
  return `<div class="fold">
    <button class="row-button" type="button" data-action="toggle" data-key="${esc(key)}" aria-expanded="${open}">
      <span class="fold-title">${esc(reportKind(r))}, ${clock(r.startedAt)}</span><span class="fold-value">${ms(r.wallMs)}</span>${PLUS}
      <span class="fold-sub">${plural(r.totals.calls, "call")}, ${bytes(r.totals.bytesUp)} up, ${bytes(r.totals.bytesDown)} down${r.error === undefined ? "" : ` · <span class="bad">failed</span>`}</span>
    </button>
    ${open ? `<div class="detail"><p class="small dim">${reportSummary(r)}${r.error === undefined ? "" : ` <span class="bad">${esc(r.error)}</span>`}</p>${phasesTable(r.phases, r.totals, `phase:${reportId(r)}`)}</div>` : ""}
  </div>`;
}

/** The sheet with every earlier report, drawn again as syncs end. */
function syncsSheet(s: State): string {
  const all = earlierReports(s);
  return `<h2>Earlier syncs</h2>
    <p class="small dim">${plural(all.length, "earlier sync")}, newest first. The wallet keeps its last 60 reports, and its last full sync apart from them.</p>
    <div class="folds">${all.map(earlierRow).join("")}</div>`;
}

/** How many frames the WebSocket's card lists; the rest are in the sheet its button opens. */
const FRAMES_SHOWN = 4;

/** The frames the socket's log holds, newest first, one folded row each: its entries' sizes and what became of it. */
function frameRows(k: NonNullable<State["view"]["socket"]>): FoldedRow[] {
  return [...k.log].reverse().map((f): FoldedRow => {
    const outcomes = [...new Set(f.messages.map((m) => m.outcome))];
    return {
      key: `frame:${f.at}`,
      title: `<span class="ordinal">${esc(f.at.slice(11, 19))}</span>${f.height === null ? esc(f.type) : `height ${int(f.height)}`}`,
      value: bytes(f.bytes),
      ...(outcomes.length === 0 ? {} : { under: esc(outcomes.join(", ")) }),
      cells: f.messages.flatMap((m): [string, string][] => {
        const topic = m.topic.replace(/^mod-/, "").replace(/\.generations$/, "");
        // The unshielded topic's entries are rows, not bytes of a file.
        const rows = m.topic === "mod-unshielded.changes";
        return [[`${topic}: result`, esc(m.outcome)], ...Object.entries(m.entries).map(([name, size]): [string, string] => [`${topic}: ${name}`, size === 0 ? (rows ? "none" : "empty") : rows ? plural(size, "row") : bytes(size)])];
      }),
      ...(f.messages.length === 0
        ? {
            note:
              f.type === "subscribed"
                ? "The server took the subscription. A height that follows the files' applies; files out of step are put in step by one manifest."
                : f.type === "unreadable"
                  ? "A frame that breaks the topic's schema: nothing of it was applied, and an update at the server's height puts the files back in step."
                  : "A frame with no topic message.",
          }
        : {}),
    };
  });
}

/** The sheet with every frame the log holds, drawn again as frames arrive. */
function framesSheet(s: State): string {
  const k = s.view.socket;
  const rows = k === null ? [] : frameRows(k);
  return `<h2>WebSocket frames</h2>
    <p class="small dim">${rows.length === 0 ? "No frame received yet." : `The last ${plural(rows.length, "frame")}, newest first. The log keeps 50.`}</p>
    ${foldedTable(rows)}`;
}

/**
 * The WebSocket to the server's topics: its state, what it brought (the last frames, and the last one as received),
 * and its two buttons. Stopped, the wallet hears of no new height until Resync, which syncs what is missing by byte
 * ranges and opens the socket again.
 */
function socketSection(s: State): string {
  const k = s.view.socket;
  const off = ui.busy !== "" ? "disabled" : "";
  const state = k?.state ?? "stopped";
  const label = k === null ? "Not open" : state === "connected" ? "Connected" : state === "connecting" ? "Connecting…" : "Stopped";
  const tone = k === null ? "" : state === "connected" ? "success" : state === "connecting" ? "warning" : "";
  const button =
    state === "stopped"
      ? `<button class="primary" type="button" data-action="socket-resync" ${off}>Resync</button>`
      : `<button type="button" data-action="socket-stop" ${off}>Stop WebSocket</button>`;
  const note =
    k === null
      ? "Not open: no new height reaches the wallet on its own. Resync reads what is missing from the files by byte ranges, then opens the WebSocket."
      : state === "stopped"
        ? "Stopped: no new height reaches the wallet. Resync reads what is missing from the files by byte ranges, then opens the WebSocket again."
        : "In step, each new height's public entries arrive here, are appended to the files held and scanned; a height with nothing of the wallet's sends nothing, one with something of its own is read by an update after the delay. A missed height (a gap, a reconnect) runs an update: the files' missing bytes, the scan, a manifest to put them back in step, and the masks and calls only if the scan found something. While the socket is down, an update about every 10 seconds.";
  return section("socket", "WebSocket", `<span class="badge dot ${tone}">${label}</span>`, () => {
    if (k === null) return `<p class="small dim">${note}</p><div class="actions">${button}</div>`;
    const frames = frameRows(k);
    return `${pairs([
      ["Address", `<span class="mono break">${esc(k.url)}</span>`],
      ["Topics", k.topics.length === 0 ? "–" : k.topics.map(esc).join("<br>")],
      [`${label} since`, clock(k.since)],
      ["Heights received", int(k.frames)],
      ["Received in all", bytes(k.bytes)],
      ["Files at height", `shielded ${k.shieldedHeight === null ? "–" : int(k.shieldedHeight)}, Dust ${k.dustHeight === null ? "–" : int(k.dustHeight)}`],
      ["Files", k.inStep ? "in step: the next height applies" : "out of step: read by their tails, or put in step by a manifest"],
      ["Gaps", int(k.gaps)],
      // Two counts: the updates run while the socket was down, and those run with it up to put the files back in step.
      ["Updates while down, to get in step", `${int(k.tailReads)}, ${int(k.steps)}`],
      ["Delay before reading what the scan finds", plural(k.delayBlocks, "block")],
    ])}
    <p class="small dim">${note}</p>
    <div class="actions">${button}</div>
    ${frames.length === 0 ? `<p class="small dim">No frame received yet.</p>` : `<h3 class="overline">The last ${plural(Math.min(frames.length, FRAMES_SHOWN), "frame")}, newest first</h3>${foldedTable(frames.slice(0, FRAMES_SHOWN))}`}
    ${frames.length > FRAMES_SHOWN ? `<div class="actions"><button type="button" data-action="sheet" data-sheet="frames">See all ${int(frames.length)} frames</button></div>` : ""}
    ${k.lastFrame === "" ? "" : `<details><summary>The last frame as received</summary><pre class="mono break small frame-raw">${esc(k.lastFrame)}</pre></details>`}`;
  });
}

/** A sent transfer's state, as its badge says it. */
const TRANSFER_STATE: Readonly<Record<SentTransfer["status"], readonly [string, string]>> = {
  finalized: ["finalized", "success"],
  "in block": ["in block", "success"],
  submitted: ["submitted", "warning"],
  refused: ["refused", ""],
  unknown: ["no answer", "warning"],
};

/** What the syncs since a transfer found of its coins; empty for one that marked no coin. */
function settledText(r: SentTransfer): string {
  const what = r.kind === "unshielded" ? "outputs" : "coins";
  if (r.settled === "spent") return `A sync saw its ${what} spent.`;
  if (r.settled === "expired") return `Not seen spent before the chain stopped taking it: its ${what} are free again.`;
  return r.status === "refused" || (r.status === "unknown" && r.inBlock === undefined) ? "" : `Its ${what} show as sent until a sync sees them spent.`;
}

/** "Transfers sent", there whether or not one was: each with the node's verdict, the coins it spends and what the syncs since found. */
function transfersSection(s: State): string {
  const sent = s.view.send.sent;
  return section("transfers", "Transfers sent", sent.length === 0 ? "None yet" : plural(sent.length, "transfer"), () =>
    sent.length === 0
      ? `<p class="small dim" id="transfers-none">None yet: a transfer sent from the Send sheet is kept here, with the node's verdict.</p>`
      : `<div class="folds">${[...sent]
          .reverse()
          .map((r, i) => {
            const t = transferToken(r);
            const key = `sent:${sent.length - 1 - i}`;
            const open = ui.open.has(key);
            const [state, tone] = TRANSFER_STATE[r.status];
            const height = r.finalized ?? r.inBlock;
            const rows: [string, string][] = [
              ["To", `<span class="mono break">${esc(shortAddress(r.to))}</span>`],
              ["Fee", `${units(r.fee, 15)} DUST`],
              ["Height", height === undefined ? "none" : `${int(height.height)}${r.toInBlockMs === undefined ? "" : `, in a block after ${ms(r.toInBlockMs)}`}${r.toFinalizedMs === undefined ? "" : `, final after ${ms(r.toFinalizedMs)}`}`],
              r.kind === "unshielded"
                ? ["Outputs it spends", `${(r.outputs ?? []).map((o) => `<span class="mono break">${esc(o.slice(0, 16))}…/${esc(o.split("/")[1] ?? "")}</span>`).join(", ")}${r.change === undefined || r.change === null ? "" : `; change ${units(r.change, t.decimals)}`}`]
                : ["Coins it spends", r.positions === undefined ? "not kept" : `${r.positions.map(int).join(", ")}${r.change === undefined || r.change === null ? "" : `; change ${units(r.change, t.decimals)}`}`],
              ["Sent", `${esc(r.at.slice(0, 19).replace("T", " "))} UTC`],
              ["Transaction hash", `<span class="mono break">${esc(r.hash)}</span>`],
            ];
            const settled = settledText(r);
            return `<div class="fold">
              <button class="row-button" type="button" data-action="toggle" data-key="${esc(key)}" aria-expanded="${open}">
                <span class="fold-title"><span class="ordinal">${esc(r.at.slice(11, 19))}</span>${units(r.amount, t.decimals)} ${esc(t.symbol)}</span><span class="fold-value">${badge(state, tone)}</span>${PLUS}
              </button>
              ${open ? `<div class="detail">${pairs(rows)}${settled === "" ? "" : `<p class="small">${settled}</p>`}${r.error === undefined ? "" : `<p class="small bad break">${esc(r.error)}</p>`}</div>` : ""}
            </div>`;
          })
          .join("")}</div>
        <p class="small dim">A transfer is built from what the last sync holds, with no request to the private-sync server: the coins' paths (or, for an unshielded transfer, the outputs' rows and a signature of the unshielded key), and a Dust coin's two paths for the fee. Its proofs are made by the prover in this page, or at the proof server when Config sets one; the node receives the finished transaction.</p>`,
  );
}

/** "Unshielded outputs": what the wallet holds of `mod-unshielded`, how it was read last, and the topic's state. */
function unshieldedSection(s: State): string {
  const u = s.view.unshielded;
  const under = u === null ? "No unshielded key" : u.served === false ? "Not served by this server" : u.height === null ? "Not read yet" : `${plural(u.outputs.length, "output")} at height ${int(u.height)}`;
  return section("unshielded", "Unshielded outputs", under, () => {
    if (u === null) return `<p class="small dim">This wallet was opened from a Zswap seed: it has no unshielded address.</p>`;
    const last = u.lastRead;
    return `${pairs([
      ["Address asked by", `<span class="mono break">0x${esc(u.address)}</span>`],
      ["Served by this server", u.served === null ? "not known yet" : u.served ? "yes" : "no: its routes answer not found"],
      ["Synced to height", u.height === null ? "–" : int(u.height)],
      ["Outputs held", `${int(u.outputs.length)}, ${int(u.outputs.filter((o) => !o.spent).length)} unspent`],
      ["Last read", last === null ? "none in this session" : `${clock(last.at)}: ${last.kind === "outputs" ? "every output, then the changes since" : "the changes since the synced height"}, ${plural(last.rows, "row")} in ${plural(last.pages, "page")}`],
      ["Topic", u.topic === "subscribed" ? (u.inStep ? "subscribed, in step" : "subscribed, being put in step") : u.topic === "refused" ? "refused by the server" : "not subscribed"],
    ])}
    ${u.problem === null ? "" : `<p class="bad small break">${esc(u.problem)}</p>`}
    <p class="small dim">The server is asked for the outputs of this address in the clear: an unshielded address and its outputs are public on chain. Nothing of the shielded tokens or the Dust is in these requests.</p>`;
  });
}

const TEST_TONE: Readonly<Record<ProvingView["tests"][number]["state"], string>> = { waiting: "", running: "accent", done: "success", failed: "warning", stopped: "" };

/** The Prover section's content: the material, the threads, the last proofs, and the test transactions. */
function proverBody(s: State): string {
  const p = s.view.send.proving;
  const ready = p.unavailable === null && p.material.files === p.material.of;
  const sending = ui.send.phase === "sending";
  const tests =
    p.tests.length === 0
      ? ""
      : table(
          [["Transaction"], ["State"], ["Time", true], ["Threads", true], ["Memory", true], ["Hash"]],
          p.tests.map((test) => [
            esc(test.label),
            `${badge(test.state, TEST_TONE[test.state])}${test.error === "" ? "" : `<br /><span class="small bad break">${esc(test.error)}</span>`}`,
            test.state === "done" || test.state === "failed" || test.state === "stopped" ? ms(test.ms) : "–",
            String(test.threads),
            test.memoryBytes > 0 ? mebibytes(test.memoryBytes) : "–",
            test.hash === null ? "–" : `<span class="mono break">${esc(test.hash)}</span>`,
          ]),
        );
  return `<p class="small dim">The ledger's own prover runs in this page, compiled to WebAssembly with a pool of threads: a transfer's proofs are made here, and the coins' secret keys do not leave the page. It needs the proving material, ${p.material.of} public files (${megabytes(p.material.total)}), downloaded once and checked against the hashes the ledger expects, then checked again each time a transaction is proved.</p>
    ${p.kind === "server" ? `<p class="small">Config sets a proof server, <span class="mono break">${esc(p.server ?? "")}</span>: a transfer is proved there, from the coins' secret keys, and not here. The test transactions below still run in this page.</p>` : ""}
    ${p.unavailable === null ? "" : `<p class="bad small">This page cannot prove: ${esc(p.unavailable)}.</p>`}
    ${materialBlock(p, true)}
    ${pairs([
      ["Threads", `${p.threads} of at most ${p.maxThreads}`],
      ["The prover's memory after its last proof", p.memoryBytes > 0 ? mebibytes(p.memoryBytes) : "none made in this session"],
    ])}
    <p class="small" id="prover-last">Last proofs made here: ${p.last === null ? "none yet" : `${lastProofText(p.last)}; ${esc(p.last.at.slice(0, 19).replace("T", " "))} UTC`}.</p>
    <div class="actions">
      <button type="button" data-action="prove-tests" ${!ready || p.testing || sending ? "disabled" : ""}>${p.testing ? "Proving…" : "Prove the test transactions"}</button>
      ${p.testing ? `<button type="button" data-action="stop-prover">Cancel this proof</button>` : ""}
    </div>
    ${tests}
    <p class="small dim">Two transactions of made-up keys: a Zswap transfer of 3 proofs and a Dust spend of 1. Nothing of this wallet is in them, and nothing is sent. Cancel ends the proof under way with its prover; the next proof starts a new one.</p>`;
}

function proverSection(s: State): string {
  const p = s.view.send.proving;
  const under = p.kind === "server" ? "A proof server is set" : p.unavailable !== null ? "Not available in this page" : p.material.files === p.material.of ? "In this page" : "Needs its proving material";
  return section("prover", "Prover", under, () => `<div id="prover-body">${proverBody(s)}</div>`);
}

function detailsTab(): string {
  const s = ui.state;
  if (s === undefined) return `<section class="card"><p class="dim">Open a wallet first: the details of each sync show here.</p></section>`;
  const v = s.view;
  const running = ui.busy !== "";
  const p = v.parameters;

  const sizes = section("sizes", "Sizes", "", () => `${
      v.tables.length === 0
        ? `<p class="dim small">Known after the first sync.</p>`
        : foldedTable(
            v.tables.map(
              (t): FoldedRow => ({
                key: `size:${t.module}/${t.name}`,
                title: `<span class="ordinal">${esc(t.module.replace("mod-", ""))}</span>${esc(t.name)}`,
                value: t.records === null ? "–" : `${int(t.records)} records`,
                cells: [
                  ["Rows × columns", `${t.tables > 1 ? `${t.tables} × ` : ""}${int(t.rows)} × ${int(t.cols)}`],
                  ["One request", bytes(t.requestBytes)],
                  ["One answer", bytes(t.answerBytes)],
                  ["A full call of 32, up", bytes(t.requestBytes * Math.ceil(32 / t.tables) * t.tables)],
                ],
              }),
            ),
          )
    }
    <h3>Held in this ${ui.config.persist ? "browser" : "session"}</h3>
    ${pairs([...v.held.map((h): [string, string] => [esc(h.what), bytes(h.bytes)]), ["Total", bytes(v.held.reduce((n, h) => n + h.bytes, 0))]], true)}`);

  const scan = section("scan", "The scan on this device", "", () => `<p class="small dim">Times the test of the commitments file held, repeated to 75,000, 250,000 and 1,000,000 entries, with this wallet's key. Nothing is sent. The CPU's threads are timed up to 100,000 entries. Last scan: ${esc(s.scanner)}.</p>
    <div class="actions"><button type="button" data-action="measure" ${running ? "disabled" : ""}>Measure the scan</button></div>
    ${
      s.scanMeasurements.length === 0
        ? ""
        : table(
            [["Scanner"], ["Entries", true], ["Time", true], ["Per entry", true], ["Matches", true]],
            s.scanMeasurements.map((m) => [esc(m.scanner), int(m.entries), ms(m.ms), `${m.microsecondsPerEntry.toFixed(2)} µs`, String(m.matches)]),
          )
    }`);

  const parameters = section("parameters", "Ledger parameters of the last sync", "", () =>
    p === null
      ? `<p class="dim small">Read with a sync's private read.</p>`
      : table(
          [["Parameter"], ["Value"]],
          [
            ["Height", esc(p.height)],
            ["A shielded path's root stays accepted", `${esc(p.shieldedRootTtl)} s`],
            ["globalTtl", `${esc(p.globalTtl)} s`],
            ["Dust", `<span class="mono break">${esc(JSON.stringify(p.dust))}</span>`],
            ["Fee prices", `<span class="mono break">${esc(JSON.stringify(p.feePrices))}</span>`],
          ],
        ),
  );

  const all = earlierReports(s);
  const earlier = section("earlier", "Earlier syncs", all.length === 0 ? "None yet" : `${int(all.length)} kept`, () =>
    all.length === 0
      ? `<p class="dim small">None yet: syncs, updates and reads of where coins were spent that are not at the top of this screen.</p>`
      : `<div class="folds">${all.slice(0, EARLIER_SHOWN).map(earlierRow).join("")}</div>
        ${all.length > EARLIER_SHOWN ? `<div class="actions"><button type="button" data-action="sheet" data-sheet="syncs">See all ${plural(all.length, "sync")}</button></div>` : ""}`,
  );

  return syncSection(s, true) + syncSection(s, false) + updateSection(s) + socketSection(s) + unshieldedSection(s) + transfersSection(s) + proverSection(s) + sizes + scan + parameters + earlier;
}

// ── the Config tab ───────────────────────────────────────────────────────────────────────────────────────────────

const PADDING_TEXT: readonly (readonly [Padding, string])[] = [
  ["full", "Always 32 requests. The server learns nothing from sizes"],
  ["pad8", "8 when 8 or fewer rows are read, 32 otherwise"],
  ["pad4", "4, 16 or 32"],
  ["pow2", "The next power of two, at least 1. The server cannot tell 0 rows from 1"],
  ["none", "No padding, and no call with nothing to read. The server learns the exact counts"],
];

// ── the tests of Config's addresses ──────────────────────────────────────────────────────────────────────────────

const TEST_TIMEOUT_MS = 8000;
const elsewhere = (url: string): boolean => {
  try {
    return new URL(url, location.href).host !== location.host;
  } catch {
    return false;
  }
};

/** The body of a `GET`, as text. A browser gives no reason for a request it could not make or was not allowed to read. */
async function getText(url: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
  } catch (error) {
    if ((error as Error).name === "TimeoutError") throw new Error(`no answer in ${TEST_TIMEOUT_MS / 1000} s`);
    throw new Error(`unreachable, or the browser was not allowed to read the answer${elsewhere(url) ? " (a server on another origin must allow this page: for UmbraDB, its apiCorsOrigins setting)" : ""}`);
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

/** A GET's status and text, for an answer whose status says something (a `404` of a module not served). */
async function getStatus(url: string): Promise<{ readonly status: number; readonly text: string }> {
  let response: Response;
  try {
    response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
  } catch (error) {
    if ((error as Error).name === "TimeoutError") throw new Error(`no answer in ${TEST_TIMEOUT_MS / 1000} s`);
    throw new Error(`unreachable, or the browser was not allowed to read the answer${elsewhere(url) ? " (a server on another origin must allow this page: for UmbraDB, its apiCorsOrigins setting)" : ""}`);
  }
  return { status: response.status, text: await response.text() };
}

/** A WebSocket opened for one exchange: `run` sends and reads, and ends it with `done` or `fail`. Closed in every case. */
function withSocket<T>(url: string, run: (socket: WebSocket, done: (value: T) => void, fail: (error: Error) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      reject(new Error("not a WebSocket address (ws:// or wss://)"));
      return;
    }
    let opened = false;
    let ended = false;
    const end = (settle: () => void): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      settle();
      socket.close();
    };
    const timer = setTimeout(() => end(() => reject(new Error(`${opened ? "connected, but no answer" : "no answer"} in ${TEST_TIMEOUT_MS / 1000} s`))), TEST_TIMEOUT_MS);
    socket.addEventListener("open", () => {
      opened = true;
    });
    socket.addEventListener("error", () => end(() => reject(new Error(opened ? "the connection failed" : "unreachable, or refused by the browser"))));
    socket.addEventListener("close", () => end(() => reject(new Error("the connection closed before an answer"))));
    run(
      socket,
      (value) => end(() => resolve(value)),
      (error) => end(() => reject(error)),
    );
  });
}

const sameGenesis = (found: string, expected: string): string => {
  if (expected === "") return `genesis ${found.slice(0, 12)}…`;
  if (found !== expected) throw new Error(`its genesis ${found.slice(0, 12)}… is not the one expected (${expected.slice(0, 12)}…)`);
  return "genesis as expected";
};

/**
 * The UmbraDB server: the ledger parameters, which of the wallet's modules it serves (`404`: not served), and a
 * subscription to a topic of one it serves. It fails only when it answers no module of the wallet's.
 */
async function testServer(base: string, genesis: string): Promise<string> {
  const root = base.trim().replace(/\/+$/, "");
  const json = <T>(text: string, what: string): T => {
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`${what}: the address answers, but not as an UmbraDB server`);
    }
  };
  const parameters = json<{ height?: string }>(await getText(`${root}/core-ledger-parameters/v1/parameters`), "the ledger parameters");
  const parts = parameters.height === undefined ? [] : [`height ${int(Number(parameters.height))}`];
  /** A module's answer: undefined when it is not served (`404`); any other failure is the test's. */
  const module = async <T>(path: string, what: string, served: (status: number) => boolean = (status) => status === 200): Promise<T | null | undefined> => {
    const status = await getStatus(`${root}/${path}`);
    if (status.status === 404) return undefined;
    if (!served(status.status)) throw new Error(`${what}: HTTP ${status.status}`);
    return status.status === 200 ? json<T>(status.text, what) : null;
  };
  const shielded = await module<{ genesis?: string }>("mod-shielded/manifest", "mod-shielded");
  if (shielded) parts.push(sameGenesis(shielded.genesis ?? "", genesis), "mod-shielded answers");
  else parts.push("no mod-shielded (shielded tokens unavailable)");
  const dust = await module("mod-dust/manifest", "mod-dust");
  parts.push(dust === undefined ? "no mod-dust (Dust unavailable)" : "mod-dust answers");
  // A request with no address: the module refuses it `400`, which says it is served.
  const unshielded = await module("mod-unshielded/v1/outputs", "mod-unshielded", (status) => status === 400 || status === 200);
  parts.push(unshielded === undefined ? "no mod-unshielded" : "mod-unshielded answers");
  if (shielded === undefined && dust === undefined && unshielded === undefined) throw new Error(`${parts.join("; ")}: it serves none of the wallet's modules`);
  // The WebSocket: a topic of a module it serves, or, with only mod-unshielded, the socket's opening (its topic takes
  // the wallet's address, which this test does not have).
  const topic = shielded !== undefined ? "mod-shielded.generations" : dust !== undefined ? "mod-dust.generations" : undefined;
  const url = new URL(root, location.href).href.replace(/^http/, "ws");
  try {
    await withSocket<void>(url, (socket, done, fail) => {
      socket.addEventListener("open", () => {
        if (topic === undefined) done();
        else socket.send(JSON.stringify({ type: "subscribe", topics: [topic] }));
      });
      socket.addEventListener("message", (event) => {
        try {
          if ((JSON.parse(String(event.data)) as { type?: string }).type === "subscribed") done();
        } catch {
          fail(new Error("answered, but not as the topics"));
        }
      });
    });
  } catch (error) {
    throw new Error(`${parts.join("; ")}; but the topics' WebSocket at ${url}: ${(error as Error).message}`);
  }
  parts.push(topic === undefined ? "the topics' WebSocket opens" : "the topics' WebSocket subscribes");
  return parts.join("; ");
}

/** The proof server: its version and whether it takes jobs. Nothing is proved. */
async function testProver(base: string): Promise<string> {
  const root = base.trim().replace(/\/+$/, "");
  const version = (await getText(`${root}/version`)).trim();
  if (!/^\d+\.\d+/.test(version) || version.length > 40) throw new Error("the address answers, but not as a proof server");
  let ready: { status?: string; jobsProcessing?: number; jobsPending?: number; jobCapacity?: number };
  try {
    ready = JSON.parse(await getText(`${root}/ready`)) as typeof ready;
  } catch (error) {
    throw new Error(`version ${version}, but not ready: ${(error as Error).message}`);
  }
  return `version ${version}; ${ready.status === "ok" ? "ready" : `status ${String(ready.status)}`}, ${int((ready.jobsProcessing ?? 0) + (ready.jobsPending ?? 0))} of ${int(ready.jobCapacity ?? 0)} jobs in use`;
}

/** The proving material's source: its smallest file read, and its hash compared with the one the ledger expects. */
async function testMaterial(base: string): Promise<string> {
  const file = MATERIAL_FILES.reduce((a, b) => (b.bytes < a.bytes ? b : a));
  const response = await fetch(materialUrl(base, file.path), { signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
  if (response.status !== 200) throw new Error(`${file.path} answered ${response.status}`);
  const read = new Uint8Array(await response.arrayBuffer());
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", read)), (b) => b.toString(16).padStart(2, "0")).join("");
  if (read.length !== file.bytes || hash !== file.sha256) throw new Error(`${file.path} is not the file the ledger expects (${int(read.length)} bytes, hash ${hash.slice(0, 16)}…)`);
  return `its smallest file, ${file.path} (${int(file.bytes)} bytes), has the hash the ledger expects`;
}

/** The node: its chain's name, its genesis against the one expected, and its finalized height. Nothing is submitted. */
function testNode(address: string, genesis: string): Promise<string> {
  return withSocket<string>(address.trim(), (socket, done, fail) => {
    const call = (id: number, method: string, params: readonly unknown[] = []): void => socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    const answers = new Map<number, unknown>();
    socket.addEventListener("open", () => {
      call(1, "system_chain");
      call(2, "chain_getBlockHash", [0]);
      call(3, "chain_getFinalizedHead");
    });
    socket.addEventListener("message", (event) => {
      let m: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        m = JSON.parse(String(event.data)) as typeof m;
      } catch {
        fail(new Error("the address answers, but not as a node"));
        return;
      }
      if (m.id === undefined) return;
      if (m.error !== undefined) {
        fail(new Error(`the node refused a call: ${m.error.message ?? "no reason given"}`));
        return;
      }
      answers.set(m.id, m.result);
      if (m.id === 3) call(4, "chain_getHeader", [m.result]);
      if (![1, 2, 4].every((id) => answers.has(id))) return;
      try {
        const height = Number.parseInt((answers.get(4) as { number: string }).number, 16);
        done(`${String(answers.get(1))}; ${sameGenesis(String(answers.get(2)).replace(/^0x/, ""), genesis)}; finalized height ${int(height)}`);
      } catch (error) {
        fail(error as Error);
      }
    });
  });
}

/** One address's result, written in place: the Config form is not drawn again, so what is typed in it stays. */
function drawTest(which: UrlKey): void {
  const t = ui.tests[which];
  const line = document.getElementById(`test-${which}`);
  if (line !== null) {
    line.className = `small test-result ${t === undefined ? "" : t.state === "ok" ? "good" : t.state === "failed" ? "bad" : "dim"}`;
    line.textContent = t?.text ?? "";
  }
  const button = document.querySelector<HTMLButtonElement>(`[data-action="test-url"][data-which="${which}"]`);
  if (button !== null) button.disabled = t?.state === "running";
}

/** Tests the address as typed, saved or not. */
async function testUrl(which: UrlKey): Promise<void> {
  const typed = (id: string): string => (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
  const genesis = typed("c-genesis").trim();
  ui.tests[which] = { state: "running", text: "Testing…" };
  drawTest(which);
  const started = performance.now();
  try {
    const found =
      which === "server"
        ? await testServer(typed("c-server"), genesis)
        : which === "prover"
          ? await testProver(typed("c-prover"))
          : which === "material"
            ? await testMaterial(typed("c-material"))
            : await testNode(typed("c-node"), genesis);
    ui.tests[which] = { state: "ok", text: `Works (${ms(performance.now() - started)}): ${found}.` };
  } catch (error) {
    // A direct address that fails may still be reached through this page's own path, which the dev server forwards.
    const direct = typed(`c-${which}`).trim().replace(/\/+$/, "") !== PROXY[which];
    ui.tests[which] = { state: "failed", text: `Failed: ${(error as Error).message}.${direct ? ` This page's own path to it is ${PROXY[which]}.` : ""}` };
  }
  drawTest(which);
}

/** The most threads the page's prover takes here: the processors the browser reports, 8 at most. */
const MAX_PROVER_THREADS = Math.max(1, Math.min(8, navigator.hardwareConcurrency ?? 2));

function configTab(): string {
  const c = ui.config;
  const open = ui.state !== undefined;
  const lastProof = ui.state?.view.send.proving.last;
  const option = (value: string, text: string, chosen: string): string => `<option value="${esc(value)}" ${value === chosen ? "selected" : ""}>${esc(text)}</option>`;
  const tested = (which: UrlKey): string => {
    const t = ui.tests[which];
    return `<p class="small test-result ${t === undefined ? "" : t.state === "ok" ? "good" : t.state === "failed" ? "bad" : "dim"}" id="test-${which}">${esc(t?.text ?? "")}</p>`;
  };
  const testButton = (which: UrlKey): string => `<button class="small" type="button" data-action="test-url" data-which="${which}" ${ui.tests[which]?.state === "running" ? "disabled" : ""}>Test</button>`;
  return `<section class="card" id="config-form">
    <h2>Addresses</h2>
    <div class="fields">
      <div class="field wide"><label for="c-server">UmbraDB server (base URL)</label>
        <div class="with-button"><input id="c-server" data-config="server" value="${esc(c.server)}" spellcheck="false" />${testButton("server")}</div>${tested("server")}
        <p class="hint">The private-sync server the wallet syncs from; by default the public Preprod server, <span class="mono break">${esc(PUBLIC_SERVER)}</span>. A server on another origin answers this page only when its <span class="mono">apiCorsOrigins</span> setting allows <span class="mono break">${esc(location.origin)}</span>; the public one allows <span class="mono break">http://127.0.0.1:10572</span> and <span class="mono break">http://localhost:10572</span>. For a server that does not allow it, <span class="mono break">${esc(PROXY.server)}</span> is this page's own path, which the dev server forwards to the server it was started with, or to the public one.</p></div>
      <div class="field wide"><label for="c-proving">Prover</label><select id="c-proving" data-config="proving">${option("page", "In this page (WebAssembly)", c.proving)}${option("server", "External proof server", c.proving)}</select>
        <p class="hint" data-proving="page" ${c.proving === "page" ? "" : "hidden"}>A transfer's proofs are made in this page, and the coins' secret keys do not leave it. ${
          lastProof === undefined || lastProof === null ? "A transfer takes about a minute to prove on a laptop." : `The last proofs made here: ${lastProofText(lastProof)}.`
        }</p>
        <p class="hint" data-proving="server" ${c.proving === "server" ? "" : "hidden"}>A transfer's proofs are made at the proof server below, which is given the coins' secret keys: it must be your own. It proves in a few seconds.</p></div>
      <div class="field wide" data-proving="server" ${c.proving === "server" ? "" : "hidden"}><label for="c-prover">Proof server (base URL)</label>
        <div class="with-button"><input id="c-prover" data-config="prover" value="${esc(c.prover)}" spellcheck="false" />${testButton("prover")}</div>${tested("prover")}
        <p class="hint"><span class="mono break">${esc(PROXY.prover)}</span> is this page's own path, which the dev server forwards to the proof server it was started with.</p></div>
      <div class="field wide" data-proving="page" ${c.proving === "page" ? "" : "hidden"}><label for="c-material">Proving material (base URL)</label>
        <div class="with-button"><input id="c-material" data-config="material" value="${esc(c.material)}" spellcheck="false" />${testButton("material")}</div>${tested("material")}
        <p class="hint">Where the page's prover downloads its proving material from, once: ${MATERIAL_FILES.length} public files (29.95 MB), each checked against the hash the ledger expects. The public source, <span class="mono break">https://srs.midnight.network/</span>, answers no page on another origin: <span class="mono break">${esc(PROXY.material)}</span> is this page's own path, which the dev server forwards to it.</p></div>
      <div class="field" data-proving="page" ${c.proving === "page" ? "" : "hidden"}><label for="c-threads">Threads of the page's prover</label><input id="c-threads" type="number" min="1" max="${MAX_PROVER_THREADS}" data-config="threads" value="${c.threads > 0 ? Math.min(c.threads, MAX_PROVER_THREADS) : MAX_PROVER_THREADS}" />
        <p class="hint">By default ${MAX_PROVER_THREADS}, the most this page takes. Proving gains little past 2.</p></div>
      <div class="field wide"><label for="c-node">Midnight Node RPC</label>
        <div class="with-button"><input id="c-node" data-config="node" value="${esc(c.node)}" spellcheck="false" />${testButton("node")}</div>${tested("node")}
        <p class="hint">Where a transfer is submitted, after the node's verdict and a second reading of the root it states. Empty: no node, and nothing can be sent. By default the public Preprod node, <span class="mono break">${esc(PUBLIC_NODE)}</span>. <span class="mono break">${esc(PROXY.node)}</span> is this page's own path, which the dev server forwards to the node it was started with, or to the public one.</p></div>
    </div>
    <h2>Network</h2>
    <div class="fields">
      <div class="field"><label for="c-network">Network</label><select id="c-network" data-config="network">${Object.entries(NETWORKS)
        .map(([k, n]) => option(k, n.label, c.network))
        .join("")}</select></div>
      <div class="field wide"><label for="c-genesis">Genesis expected (empty takes the server's)</label><input id="c-genesis" class="mono" data-config="genesis" value="${esc(c.genesis)}" spellcheck="false" /></div>
    </div>
    <h2>Sync</h2>
    <div class="fields">
      <div class="field"><label for="c-start">Wallet's start date (empty reads every file from its start)</label><input id="c-start" type="date" data-config="startDate" value="${esc(c.startDate)}" /></div>
      <div class="field"><label for="c-scanner">Scan of the commitments file</label><select id="c-scanner" data-config="scanner">
        ${option("auto", "WebGPU, or the CPU's threads without it", c.scanner)}${option("webgpu", "WebGPU only", c.scanner)}${option("cpu", "The CPU's threads only", c.scanner)}</select></div>
      <div class="field wide"><label for="c-padding">Padding of the PIR calls</label><select id="c-padding" data-config="padding">${PADDING_TEXT.map(([value, text]) => option(value, text, c.padding)).join("")}</select>
        <p class="hint">A call's requests to a table are the wallet's rows, then dummies up to this count. The server sees the count, never which rows. Fewer dummies upload less and show more of how many rows the wallet reads.</p></div>
      <div class="field wide"><label class="switch-row"><input class="switch" type="checkbox" data-config="persist" ${c.persist ? "checked" : ""} /><span>Keep what is synced in this browser (never the key), so the next sync reads only what is new</span></label></div>
      <div class="field wide"><label class="switch-row"><input class="switch" type="checkbox" data-config="follow" ${c.follow ? "checked" : ""} /><span>Follow new heights</span></label></div>
      <div class="field"><label for="c-delay">Blocks to wait before reading what the scan found</label><input id="c-delay" type="number" min="0" max="1000" data-config="delay" value="${c.delay}" />
        <p class="hint">0, the default: at once. Whatever the scan finds of this wallet's (in a new height on the WebSocket, or in the files' missing bytes after a return, a missed height or a dropped socket) shows as incoming; this many blocks later the wallet reads it: the manifest, the masks that changed and the PIR calls of that module. A height with nothing of the wallet's sends nothing. Sync now, opening the wallet and opening Send read everything at once.</p></div>
    </div>
    <div class="actions stack">
      <button class="primary" type="button" data-action="apply" ${ui.busy ? "disabled" : ""}>${open ? "Save Changes and Sync" : "Save Changes"}</button>
      <button type="button" data-action="defaults" ${ui.busy ? "disabled" : ""}>Restore Default Settings</button>
    </div>
    <p class="small config-status ${ui.error ? "bad" : ui.busy ? "" : "good"}" id="config-status">${esc(ui.busy || ui.error || ui.notice)}</p>
  </section>
  ${
    open
      ? `<section class="card">
    <h2>This wallet</h2>
    <p class="dim small">Wallet ${esc(ui.state!.view.walletId)} on ${esc(ui.state!.view.server)}; genesis <span class="mono break">${esc(ui.state!.view.genesis ?? "not read yet")}</span>.</p>
    <div class="actions stack">
      <button class="danger" type="button" id="logout" data-action="logout" ${ui.send.phase === "sending" ? "disabled" : ""}>Logout</button>
    </div>
    <p class="dim small">Logout stops what the wallet is doing (a sync, an update), with no server waited for, closes this wallet and deletes from this browser its key and everything synced for it, from every server; the first screen returns, and the settings above stay. Opening the wallet again takes its words, and its first sync reads everything again.${ui.send.phase === "sending" ? " Not while a transfer is being submitted: it is followed to the node's answer first." : ""}</p>
  </section>`
      : ""
  }`;
}

/** Asks before a Logout; what runs is named, since the Logout stops it. */
function confirmLogout(): void {
  const dialog = document.getElementById("confirm") as HTMLDialogElement;
  const running = ui.busy.replace(/[….]+$/, "");
  dialog.innerHTML = `<h2 id="confirm-title">Log out of this wallet?</h2>
    <p class="small">${running === "" ? "" : `${esc(running)} stops now, with no server waited for. `}Its key and everything synced for it are deleted from this browser. To open it again you need its words (or its Zswap seed): without them, this wallet cannot be opened.</p>
    <div class="actions">
      <button class="danger" type="button" data-action="logout-confirm">Logout</button>
      <button type="button" data-action="logout-cancel" autofocus>Cancel</button>
    </div>`;
  if (!dialog.open) dialog.showModal();
}

/** Deletes everything stored for a wallet in this browser, from every server it was synced from. */
async function deleteStoredWallet(walletId: string): Promise<void> {
  // A browser with no IndexedDB stored nothing of it.
  if (typeof indexedDB === "undefined") return;
  const storage = await IndexedDbStorage.open();
  try {
    await deleteUnder(storage, `wallet/${walletId}/`);
  } finally {
    storage.close();
  }
}

/**
 * Logout, whatever runs: the wallet's worker is ended (its requests, its socket, its scan, and any further write stop
 * at once, with no server waited for), the first screen returns, and everything stored for the wallet is deleted from
 * this browser's store, whatever "Keep what is synced" says now: an earlier session may have stored. The deletion runs
 * after any write the ended worker had already started. A new worker takes the next wallet. Config's settings stay.
 */
async function logout(): Promise<void> {
  const walletId = ui.state?.view.walletId;
  if (walletId === undefined) return;
  session++;
  stopWorkers();
  ui.state = undefined;
  ui.busy = "";
  ui.running = "";
  ui.phases = [];
  ui.error = "";
  ui.notice = "";
  ui.syncFailure = "";
  ui.newWords = "";
  ui.restoring = false;
  ui.wordsHidden = true;
  ui.open.clear();
  ui.send = newSend();
  lastSync = 0;
  startWorkers();
  switchTab("wallet", false);
  render(true);
  try {
    await deleteStoredWallet(walletId);
  } catch (error) {
    ui.error = `The wallet is closed, but what it stored in this browser could not be deleted: ${(error as Error).message}`;
    render(true);
  }
}

// ── the sheets the bar opens ────────────────────────────────────────────────────────────────────────────────────

/** Whether `text` is a shielded address of `network`: bech32m, the network's prefix, two 32-byte keys. */
function shieldedAddressProblem(text: string, network: string): string | undefined {
  const prefix = network === "mainnet" ? "mn_shield-addr" : `mn_shield-addr_${network}`;
  try {
    const decoded = bech32m.decode(text.trim() as `${string}1${string}`, false);
    if (decoded.prefix !== prefix) return `The address is not a shielded address of ${NETWORKS[network]?.label ?? network} (it starts with ${decoded.prefix}).`;
    if (bech32m.fromWords(decoded.words).length !== 64) return "The address does not hold a shielded address's two keys.";
    return undefined;
  } catch {
    return "The address is not a Midnight address.";
  }
}

/** Whether `text` is an unshielded address of `network`: bech32m, the network's prefix, 32 bytes. */
function unshieldedAddressProblem(text: string, network: string): string | undefined {
  const prefix = network === "mainnet" ? "mn_addr" : `mn_addr_${network}`;
  try {
    const decoded = bech32m.decode(text.trim() as `${string}1${string}`, false);
    if (decoded.prefix !== prefix) return `The address is not an unshielded address of ${NETWORKS[network]?.label ?? network} (it starts with ${decoded.prefix}).`;
    if (bech32m.fromWords(decoded.words).length !== 32) return "The address does not hold an unshielded address's 32 bytes.";
    return undefined;
  } catch {
    return "The address is not a Midnight address.";
  }
}

function receiveSheet(s: State): string {
  const a = s.view.addresses;
  const block = (name: string, what: string, address: string | null): string =>
    address === null
      ? ""
      : `<div class="receive">
          <div class="overline">${esc(name)}</div>
          <p class="small dim">${esc(what)}</p>
          <div class="mono break address-text">${esc(address)}</div>
          <div class="actions"><button class="small" type="button" data-action="copy" data-copy="${esc(address)}">Copy</button></div>
        </div>`;
  return `<h2>Receive</h2>
    <p class="small dim">Each kind of asset has an address of its own. Give the sender the one for what is sent.</p>
    ${block("Shielded", "Shielded tokens. What arrives shows here after the next sync.", a.shielded)}
    ${block(
      "Unshielded",
      s.view.unshielded?.served === false ? "Night and other unshielded tokens. This server does not serve them: what arrives here is not shown." : "Night and other unshielded tokens. What arrives shows on the Wallet screen as its block is committed.",
      a.unshielded,
    )}
    ${block("Dust", "The address Night is registered to, for the Dust it generates. Dust itself is not sent from wallet to wallet.", a.dust)}`;
}

/**
 * A fee on the Dust line: the figure drops by the fee and gains it back at the paying chain's own rate.
 *
 * It is played, not read: the ledger dates a Dust spend at the block time of the wallet's last sync, so the coin has
 * been gaining since before the transfer was sent, and one at its cap is usually full again by the time the
 * transaction is in a block. The page plays the same drop and the same rate from the moment the Send sheet closes.
 */
interface Dip {
  readonly fee: bigint;
  /** Specks a second. */
  readonly perSecond: bigint;
  /** The Dust balance when the dip began. */
  readonly base: bigint;
  readonly started: number;
}
let dip: Dip | undefined;
let dipTimer: ReturnType<typeof setInterval> | undefined;

/** The last transfer of this wallet that reached a block. */
const lastPaid = (s: State): SentTransfer | undefined => s.view.send.sent.findLast((t) => t.status === "finalized" || t.status === "in block");

/** What the chain that paid `transfer`'s fee gains in a second; a transfer with no chain recorded takes the most valuable one, the one a fee is taken from. */
function feeRate(s: State, transfer: { readonly feeChain?: number }): bigint {
  const chains = s.view.dust?.chains ?? [];
  const chain = chains.find((c) => c.index === transfer.feeChain) ?? [...chains].sort((a, b) => (BigInt(a.value) > BigInt(b.value) ? -1 : 1))[0];
  return BigInt(chain?.perSecond ?? "0");
}

/** What of the dip's fee is still to be gained back, in specks. */
const dipLeft = (d: Dip, now: number): bigint => d.fee - (d.perSecond * BigInt(Math.max(0, Math.round(now - d.started)))) / 1000n;
const seconds = (fee: bigint, perSecond: bigint): string => {
  const n = Number((fee * 10n) / perSecond) / 10;
  return n >= 120 ? `${Math.round(n / 60)} min` : `${n >= 10 ? Math.round(n) : n.toFixed(1)} s`;
};

/** The Dust balance as the line shows it: the view's, less what a dip being played has still to gain back. */
function dustFigure(s: State): string {
  const balance = BigInt(s.view.dust?.balance ?? "0");
  if (dip === undefined) return units(balance.toString(), 15);
  const shown = balance < dip.base - dipLeft(dip, Date.now()) ? balance : dip.base - dipLeft(dip, Date.now());
  const [whole, fraction] = fixedUnits(shown < 0n ? 0n : shown, 15, 4);
  return `${whole}<span class="decimals">.${fraction}</span>`;
}

/** The line under the Dust balance while a fee is being played; empty the rest of the time. */
function dustNote(_s: State): string {
  if (dip === undefined) return "";
  return `Fee of ${units(dip.fee.toString(), 15)} DUST paid · gained back in ${seconds(dipLeft(dip, Date.now()), dip.perSecond)}`;
}

function drawDust(): void {
  if (ui.state === undefined) return;
  const figure = document.getElementById("dust-figure");
  const note = document.getElementById("dust-note");
  if (figure !== null) figure.innerHTML = dustFigure(ui.state);
  if (note !== null) note.innerHTML = dustNote(ui.state);
}

/** Plays a fee on the Dust line: `fee` specks leave the balance and come back at `perSecond`. */
function playDip(fee: bigint, perSecond: bigint): void {
  const s = ui.state;
  if (s === undefined || s.view.dust === null || fee <= 0n || perSecond <= 0n) return;
  dip = { fee, perSecond, base: BigInt(s.view.dust.balance), started: Date.now() };
  if (dipTimer !== undefined) clearInterval(dipTimer);
  dipTimer = setInterval(() => {
    if (dip !== undefined && dipLeft(dip, Date.now()) <= 0n) dip = undefined;
    if (dip === undefined) {
      clearInterval(dipTimer);
      dipTimer = undefined;
    }
    drawDust();
  }, 50);
  drawDust();
}

/** The coins of `type` a transfer can spend now: unspent, not in a transfer already sent, with a path to the last sync's root. */
function spendableCoins(s: State, type: string): CoinView[] {
  const height = s.view.shielded.height;
  return s.view.shielded.coins.filter((c) => c.type === type && !c.spent && c.sentIn === undefined && c.pathHeight !== undefined && c.pathHeight === height);
}

const sum = (coins: readonly { readonly value: string }[]): bigint => coins.reduce((n, c) => n + BigInt(c.value), 0n);

/** The outputs of `type` an unshielded transfer can spend now: unspent, and not in a transfer already sent. */
function spendableOutputs(s: State, type: string): OutputView[] {
  return (s.view.unshielded?.outputs ?? []).filter((o) => o.type === type && !o.spent && o.sentIn === undefined);
}

/** What the wallet can send now of a token choice of the Send form, in base units. */
function availableOf(s: State, choice: string): bigint {
  const { kind, type } = choiceOf(choice);
  return kind === "unshielded" ? sum(spendableOutputs(s, type)) : sum(spendableCoins(s, type));
}

/** The Send form's token choices: the shielded tokens with an unspent coin, then the unshielded ones with an unspent output. */
function sendChoices(s: State): string[] {
  const shielded = [...new Set(s.view.shielded.coins.filter((c) => !c.spent).map((c) => c.type))];
  const unshielded = [...new Set((s.view.unshielded?.outputs ?? []).filter((o) => !o.spent).map((o) => `${UNSHIELDED_CHOICE}${o.type}`))];
  return [...shielded, ...unshielded];
}
const shortAddress = (address: string): string => (address.length > 40 ? `${address.slice(0, 26)}…${address.slice(-8)}` : address);
const STEP_TONE: Readonly<Record<TransferStep["state"], string>> = { waiting: "", running: "accent", done: "success", failed: "warning", cancelled: "" };
/** A transfer's steps as an open list: one row a step, its time once it ended, its state and its note. */
const stepLines = (steps: readonly TransferStep[]): string =>
  `<ol class="steps">${steps
    .map(
      (step) =>
        `<li class="${step.state}"><span class="step-name">${esc(step.step)}</span><span class="step-ms">${step.state === "done" || step.state === "failed" ? `${ms(step.ms)} ` : ""}${badge(step.state, STEP_TONE[step.state])}</span>${
          step.note === "" ? "" : `<span class="step-note small dim">${esc(step.note)}</span>`
        }</li>`,
    )
    .join("")}</ol>`;
/** One line a build after the first: why the transfer was built again. */
const sendNotes = (notes: readonly string[]): string => notes.map((note) => `<p class="small send-note">${esc(note)}</p>`).join("");

/** What the Send form says of the sync its opening started: that it runs, or what it failed with. */
function sendSyncNote(): string {
  if (ui.send.syncing) return `<p class="small dim sync-note"><span class="spin" aria-hidden="true"></span>Syncing: a transfer is built from what this sync reads, and Review waits for it.</p>`;
  if (ui.send.syncFailure === "") return "";
  return `<p class="bad small">The sync on opening Send failed: ${esc(ui.send.syncFailure)}. Review uses what the last sync read, and syncs again first when that is more than 3 minutes old.</p>`;
}

/** The address book's list, shown in place of the form: a choice puts its address in the field To. */
function addressBookList(s: State): string {
  const entries = addressBookEntries(s.view.addresses.shielded, s.view.network);
  return `<h2>Address book</h2>
    <ul class="book">${entries
      .map((entry, i) => `<li><button type="button" class="book-row" data-action="address-pick" data-index="${i}"><span class="book-name">${esc(entry.name)}</span><span class="mono small dim">${esc(shortAddress(entry.address))}</span></button></li>`)
      .join("")}</ul>
    <p class="small dim">Named addresses that come with the wallet. A choice puts its whole address in the field To; none can be added or changed here.</p>
    <div class="actions"><button type="button" data-action="address-book-close">Close</button></div>`;
}

const megabytes = (n: number): string => `${(n / 1e6).toFixed(2)} MB`;
const mebibytes = (n: number): string => `${Math.round(n / 2 ** 20)} MiB`;

/** Whether a transfer can be proved now: at the proof server set, or in this page with its proving material held. */
const canProve = (p: ProvingView): boolean => p.kind === "server" || (p.unavailable === null && p.material.files === p.material.of);

/** The proving material as held, its download and its buttons: in Details' Prover section and on Send's review. */
function materialBlock(p: ProvingView, withDelete: boolean): string {
  const m = p.material;
  const complete = m.files === m.of;
  const d = m.downloading;
  const percent = d === null ? 0 : Math.round((100 * d.done) / d.total);
  return `${pairs([
    ["Proving material", complete ? `${m.of} of ${m.of} files, ${megabytes(m.bytes)}` : `${m.files} of ${m.of} files held`],
    ...(m.source === null ? [] : [["Downloaded from", `<span class="mono break">${esc(m.source)}</span>`] as const]),
  ])}
    ${
      d === null
        ? ""
        : `<div class="progress" role="progressbar" aria-label="The proving material's download" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span style="width: ${percent}%"></span></div>
      <p class="small dim" id="material-progress">Downloading from <span class="mono break">${esc(d.source)}</span>: ${megabytes(d.done)} of ${megabytes(d.total)}</p>`
    }
    ${m.problem === "" ? "" : `<p class="bad small break" id="material-problem">${esc(m.problem)}</p>`}
    <div class="actions">
      <button type="button" data-action="material-download" ${complete || d !== null ? "disabled" : ""}>${complete ? "Downloaded" : d !== null ? "Downloading…" : "Download the proving material"}</button>
      ${withDelete ? `<button type="button" data-action="material-delete" ${m.files === 0 || d !== null || p.testing || ui.send.phase === "sending" ? "disabled" : ""}>Delete</button>` : ""}
    </div>`;
}

const CIRCUIT_NAME: Readonly<Record<string, string>> = { "midnight/zswap/spend": "a Zswap spend", "midnight/zswap/output": "a Zswap output", "midnight/dust/spend": "a Dust spend" };
/** The last proof of each circuit made in this page, as text: "a Zswap spend 24.09 s, …, with 8 threads". */
const lastProofText = (last: LastProof): string =>
  `${Object.entries(last.circuits)
    .map(([circuit, time]) => `${CIRCUIT_NAME[circuit] ?? esc(circuit)} ${ms(time)}`)
    .join(", ")}, with ${plural(last.threads, "thread")}`;

/** What Send's review says of the proofs: where they are made, and how long the last ones made here took. */
function provingNote(p: ProvingView, byCircuit: SendPlan["proofs"]): string {
  const proofs = Object.values(byCircuit).reduce((n, count) => n + count, 0);
  if (p.kind === "server")
    return `<p class="small">Sending proves ${plural(proofs, "proof")} at the proof server <span class="mono break">${esc(p.server ?? "")}</span>, which is given the coins' secret keys: it must be your own.</p>`;
  if (p.unavailable !== null) return `<p class="bad small">This page cannot prove: ${esc(p.unavailable)}.</p>`;
  if (p.material.files !== p.material.of)
    return `<p class="small">The prover needs its proving material before a transfer can be proved: ${p.material.of} public files (${megabytes(p.material.total)}), downloaded once from <span class="mono break">${esc(ui.config.material)}</span> and checked. ${p.material.files} of ${p.material.of} are held.</p>
      ${materialBlock(p, false)}`;
  const time = estimateProofs(p.last, byCircuit);
  const estimate =
    time === undefined || p.last === null
      ? "not measured in this browser yet (about a minute on a laptop). Details, Prover, proves the test transactions and times them."
      : `about ${ms(time)}, from the last proofs made here (${lastProofText(p.last)}).`;
  return `<p class="small">Sending proves ${plural(proofs, "proof")} in this page: ${estimate} The coins' secret keys do not leave it.</p>`;
}

function sendSheet(s: State): string {
  const v = s.view;
  const send = ui.send;

  if (send.phase === "review" && send.plan !== undefined) {
    const plan = send.plan;
    const t = transferToken(plan);
    const p = v.send.proving;
    const noNode = v.send.node === null;
    const plain = plan.kind === "unshielded";
    return `<h2>Review</h2>
      <div class="send-figure"><span class="value">${units(plan.amount, t.decimals)}</span><span class="unit">${esc(t.symbol)}</span></div>
      ${pairs(
        plain
          ? [
              ["To", `<span class="mono break">${esc(shortAddress(plan.to))}</span>`],
              ["Outputs spent", `${plural(plan.outputs.length, "output")} of ${units(sum(plan.outputs).toString(), t.decimals)}`],
              ["Change back to this wallet", plan.change === null ? "none" : units(plan.change, t.decimals)],
              ["Outputs synced to", plan.rootHeight === null ? "known after a sync" : `height ${int(plan.rootHeight)}`],
              ["Signed with", "this wallet's unshielded key"],
            ]
          : [
              ["To", `<span class="mono break">${esc(shortAddress(plan.to))}</span>`],
              ["Coins spent", `${plural(plan.inputs.length, "coin")} of ${units(sum(plan.inputs).toString(), t.decimals)}`],
              ["Change back to this wallet", plan.change === null ? "none" : units(plan.change, t.decimals)],
              ["Root stated", plan.rootHeight === null ? "known after a sync" : `of height ${int(plan.rootHeight)}`],
            ],
      )}
      <h3>The ${plain ? "outputs" : "coins"} it would spend</h3>
      ${pairs(
        plain
          ? plan.outputs.map((o): [string, string] => [`Output ${int(o.outputNo)} of <span class="mono">${esc(o.intentHash.slice(0, 12))}…</span>`, `${units(o.value, t.decimals)} ${esc(t.symbol)}`])
          : plan.inputs.map((i): [string, string] => [`Coin at position ${int(i.position)}`, `${units(i.value, t.decimals)} ${esc(t.symbol)}`]),
      )}
      <h3>${p.kind === "server" ? "At the proof server" : "In this page"}</h3>
      <div id="send-proving">${provingNote(p, plan.proofs)}</div>
      ${noNode ? `<p class="bad small">No node is set: a transfer is submitted to the node set in Config.</p>` : ""}
      <div class="actions">
        <button class="primary" type="button" id="send-confirm" data-action="send-confirm" ${noNode || !canProve(p) ? "disabled" : ""}>Send now</button>
        <button type="button" data-action="send-back">Back to the form</button>
      </div>
      <p class="small dim">Send now builds the transfer, proves it ${p.kind === "server" ? "at the proof server" : "in this page"} and submits it to ${noNode ? "the node" : `<span class="mono break">${esc(v.send.node!)}</span>`}. Once the node takes it, it cannot be undone. The fee shows once the transfer is built.</p>`;
  }

  if (send.phase === "sending" && send.request !== undefined) {
    const r = send.review;
    const t = transferToken(send.request);
    // Until the node is handed the transaction (the step Submit) the transfer can still be stopped.
    const submitting = send.steps.some((step) => step.step === "Submit");
    return `<h2>Sending</h2>
      <div class="send-figure"><span class="value">${units(send.request.amount, t.decimals)}</span><span class="unit">${esc(t.symbol)}</span></div>
      ${sendNotes(send.notes)}
      <h3>Steps</h3>
      ${stepLines(send.steps.length === 0 ? [{ step: "Starting", state: "running", ms: 0, note: "" }] : send.steps)}
      ${pairs([
        ["To", `<span class="mono break">${esc(shortAddress(send.request.to))}</span>`],
        ...(r === undefined ? [] : [["Fee", `${units(r.fee, 15)} DUST`] as const]),
        ...(r === undefined || r.hash === null ? [] : [["Transaction hash", `<span class="mono break">${esc(r.hash)}</span>`] as const]),
      ])}
      ${
        send.cancelling
          ? `<p class="small dim" id="send-cancelling">Cancelling: the transfer stops before its next step, and a proof under way in this page is ended. Nothing is submitted.</p>`
          : submitting
            ? ""
            : `<div class="actions"><button type="button" data-action="send-cancel">Cancel</button></div>`
      }
      <p class="small dim">The sheet stays open while the transfer runs.</p>`;
  }

  if (send.phase === "done" && send.result !== undefined) {
    const r = send.result;
    const t = transferToken(r);
    const ok = r.status === "finalized" || r.status === "in block";
    const title = r.status === "finalized" ? "Sent" : r.status === "in block" ? "In a block" : r.status === "refused" ? "Not sent" : "Not confirmed";
    return `<h2>${title}</h2>
      ${ok ? `<div class="send-figure"><span class="value">${units(r.amount, t.decimals)}</span><span class="unit">${esc(t.symbol)}</span></div>` : ""}
      <p class="small ${ok || (r.status === "submitted" && r.error === undefined) ? "" : "bad"}" id="send-outcome">${esc(outcomeText(r))}</p>
      ${sendNotes(send.notes)}
      <h3>Steps</h3>
      ${stepLines(send.steps)}
      ${pairs([
        ["To", `<span class="mono break">${esc(shortAddress(r.to))}</span>`],
        ["Fee", `${units(r.fee, 15)} DUST${ok && feeRate(s, r) > 0n ? `, gained back in ${seconds(BigInt(r.fee), feeRate(s, r))}` : ""}`],
        ...(r.finalized !== undefined ? [["Finalized in block", int(r.finalized.height)] as const] : r.inBlock !== undefined ? [["In block", int(r.inBlock.height)] as const] : []),
        ...(r.toFinalizedMs !== undefined ? [["Time to finality", ms(r.toFinalizedMs)] as const] : []),
        ...(r.status === "submitted" || r.status === "unknown" ? [["Good until", new Date(r.goodUntil).toLocaleTimeString()] as const] : []),
        ["Transaction hash", `<span class="mono break">${esc(r.hash)}</span>`],
      ])}
      <p class="small dim" id="send-kept">${esc(keptText(r))}</p>
      <div class="actions"><button class="primary" type="button" data-action="sheet-close">Done</button><button type="button" data-action="send-again">Back to the form</button></div>`;
  }

  // A transfer that ended before its submission: what happened, and the steps it went through.
  if (send.phase === "done") {
    const cancelled = send.failure.startsWith("Cancelled");
    return `<h2>${cancelled ? "Cancelled" : "Not sent"}</h2>
      <p class="small ${cancelled ? "" : "bad"} break" id="send-outcome">${esc(send.failure)}</p>
      ${sendNotes(send.notes)}
      ${send.steps.length === 0 ? "" : `<h3>Steps</h3>${stepLines(send.steps)}`}
      <div class="actions"><button class="primary" type="button" data-action="send-back">Back to the form</button><button type="button" data-action="sheet-close">Close</button></div>`;
  }

  if (send.book) return addressBookList(s);
  const types = sendChoices(s);
  if (types.length === 0) return `<h2>Send</h2><div id="send-sync">${sendSyncNote()}</div><p class="dim">This wallet holds no shielded or unshielded token to send.</p>`;
  const chosen = types.includes(send.type) ? send.type : types[0]!;
  // The address book holds shielded addresses: it is offered for a shielded token only.
  const plain = choiceOf(chosen).kind === "unshielded";
  const book = plain ? [] : addressBookEntries(v.addresses.shielded, v.network);
  const prefix = `${plain ? "mn_addr" : "mn_shield-addr"}${v.network === "mainnet" ? "" : `_${v.network}`}`;
  return `<h2>Send</h2>
    <div id="send-sync">${sendSyncNote()}</div>
    <label for="send-token">Token</label>
    <select id="send-token">${tokenOptions(s, types, chosen)}</select>
    <label for="send-address" id="send-address-label">To (${plain ? "an unshielded" : "a shielded"} address)</label>
    <div class="address-row"><textarea id="send-address" class="mono" rows="3" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${esc(prefix)}1…">${esc(send.address)}</textarea>${
      book.length === 0 ? "" : `<button class="small" type="button" data-action="address-book" aria-label="Address book" title="Address book">${BOOK}</button>`
    }</div>
    <label for="send-amount">Amount</label>
    <div class="amount-row"><input id="send-amount" inputmode="decimal" autocomplete="off" placeholder="0" value="${esc(send.amount)}" /><button class="small" type="button" data-action="send-max">Max</button></div>
    <div class="actions"><button class="primary" type="button" id="send-review" data-action="send" ${send.waiting ? "disabled" : ""}>${send.waiting ? "Review, after the sync…" : "Review"}</button></div>
    <p class="small dim">Review shows what the transfer would spend, from what the wallet holds. Nothing is built, proved or sent before Send now.</p>
    ${send.problem === "" ? "" : `<p class="bad small" id="send-problem">${esc(send.problem)}</p>`}`;
}

/** The Send form's tokens, each with what the wallet can send of it now. */
function tokenOptions(s: State, types: readonly string[], chosen: string): string {
  return types
    .map((type) => {
      const t = choiceToken(type);
      return `<option value="${esc(type)}" ${type === chosen ? "selected" : ""}>${esc(t.symbol)}${choiceOf(type).kind === "unshielded" ? " (unshielded)" : ""}: ${units(availableOf(s, type).toString(), t.decimals)} available</option>`;
    })
    .join("");
}

/** Keeps what is typed in the Send form, where it is on screen, across a redraw of the sheet. */
function keepSendForm(): void {
  const token = document.getElementById("send-token") as HTMLSelectElement | null;
  if (token === null || ui.sheet !== "send") return;
  ui.send.type = token.value;
  ui.send.address = (document.getElementById("send-address") as HTMLTextAreaElement).value;
  ui.send.amount = (document.getElementById("send-amount") as HTMLInputElement).value;
}

/**
 * Draws what the opening sync changes on the Send form, leaving its fields as they are (what is typed, the caret):
 * the line that says the sync runs or failed, the Review button, and what each token has available.
 */
function drawSendSync(): void {
  const s = ui.state;
  const body = document.querySelector<HTMLElement>("#sheet .panel-body");
  if (body === null || ui.sheet !== "send" || s === undefined || ui.send.phase !== "form" || ui.send.book) return;
  const token = body.querySelector<HTMLSelectElement>("#send-token");
  const types = sendChoices(s);
  // The form came or went with the sync's coins: nothing is typed in the one drawn, so it is drawn whole.
  if ((token === null) !== (types.length === 0)) {
    drawSend();
    return;
  }
  const note = body.querySelector("#send-sync");
  if (note !== null) note.innerHTML = sendSyncNote();
  if (token !== null) token.innerHTML = tokenOptions(s, types, types.includes(token.value) ? token.value : types[0]!);
  const review = body.querySelector<HTMLButtonElement>("#send-review");
  if (review !== null) {
    review.disabled = ui.send.waiting;
    review.textContent = ui.send.waiting ? "Review, after the sync…" : "Review";
  }
  const problem = body.querySelector("#send-problem");
  if (problem !== null && ui.send.problem === "") problem.remove();
}

/**
 * Opening Send starts a sync, not while another request runs: a transfer is priced and proved from what it reads. The
 * form says so while it runs, and says what it failed with. A transfer being prepared goes on as it was.
 */
function openSend(): void {
  if (ui.send.phase !== "form" || ui.busy !== "" || ui.state === undefined) return;
  const opening = ui.send.opening;
  ui.send.syncing = true;
  ui.send.syncFailure = "";
  drawSendSync();
  void run("Syncing…", { method: "sync" }).then(() => {
    if (ui.send.opening !== opening) return;
    ui.send.syncing = false;
    ui.send.syncFailure = ui.error;
    const waiting = ui.send.waiting;
    ui.send.waiting = false;
    drawSendSync();
    // Review was pressed during the sync: the form is read now, against what that sync read.
    if (waiting && ui.sheet === "send" && ui.send.phase === "form" && !ui.send.book) void reviewSend();
  });
}

/** Reads the Send form and says what is wrong with it, or returns the transfer it asks for (the amount in base units). */
function readSendForm(s: State): SendRequest | string {
  const v = s.view;
  const send = ui.send;
  send.type = (document.getElementById("send-token") as HTMLSelectElement).value;
  send.address = (document.getElementById("send-address") as HTMLTextAreaElement).value;
  send.amount = (document.getElementById("send-amount") as HTMLInputElement).value;
  const { kind, type } = choiceOf(send.type);
  const plain = kind === "unshielded";
  const t = choiceToken(send.type);
  const addressProblem = send.address.trim() === "" ? "Give the address to send to." : plain ? unshieldedAddressProblem(send.address, v.network) : shieldedAddressProblem(send.address, v.network);
  if (addressProblem !== undefined) return addressProblem;
  if (send.address.trim() === (plain ? v.addresses.unshielded : v.addresses.shielded)) return "That is this wallet's own address.";
  const amount = parseUnits(send.amount, t.decimals);
  if (amount === undefined || amount <= 0n) return `Give an amount of ${t.symbol}${t.decimals > 0 ? `, with at most ${t.decimals} decimals` : ", a whole number of base units"}.`;
  const available = availableOf(s, send.type);
  const balance = BigInt((plain ? v.unshielded?.balances : v.shielded.balances)?.find((b) => b.type === type)?.value ?? "0");
  if (amount > available) return `The wallet can send ${units(available.toString(), t.decimals)} ${t.symbol} now${available < balance ? (plain ? " (the rest is in a transfer sent and not seen yet)" : " (the rest waits for a sync)") : ""}.`;
  if (v.dust === null) return "This wallet has no Dust key: it cannot pay a fee.";
  if (v.served.dust === false) return "Dust is unavailable on this server (it does not serve mod-dust): the fee cannot be paid.";
  if (!plain && v.served.shielded === false) return "Shielded tokens are unavailable on this server (it does not serve mod-shielded).";
  if (plain && v.unshielded?.served === false) return "This server does not serve unshielded tokens: the wallet cannot tell which outputs are unspent.";
  return { ...(plain ? { kind: "unshielded" as const } : {}), type, amount: amount.toString(), to: send.address.trim() };
}

/** Draws the Send sheet's content again, where it is open. */
function drawSend(): void {
  const body = document.querySelector<HTMLElement>("#sheet .panel-body");
  if (body === null || ui.sheet !== "send" || ui.state === undefined) return;
  if (ui.send.phase === "form" && !ui.send.book) keepSendForm();
  body.innerHTML = sendSheet(ui.state);
  // The sheet stays open while a transfer is being sent: a second one cannot start, and its outcome is not missed.
  const close = document.querySelector<HTMLButtonElement>("#sheet .close");
  if (close !== null) close.disabled = ui.send.phase === "sending";
}

/**
 * Review: the worker works out, from what the wallet holds, the coins the transfer would spend and its change. No
 * request is made and nothing is proved: the sheet shows these, and what the proofs will take.
 */
async function reviewSend(): Promise<void> {
  const s = ui.state;
  if (s === undefined || ui.send.phase !== "form") return;
  // During the sync its opening started, the form is read only once that sync has ended: the amounts it is compared
  // with are that sync's.
  if (ui.send.syncing) {
    ui.send.waiting = true;
    ui.send.problem = "";
    drawSendSync();
    return;
  }
  const request = readSendForm(s);
  if (typeof request === "string") {
    ui.send.problem = request;
    drawSend();
    return;
  }
  const mine = session;
  try {
    const { plan } = await ask({ method: "plan-send", ...request });
    if (mine !== session) return;
    ui.send = { ...ui.send, phase: "review", problem: "", request, plan, steps: [], notes: [], statuses: [], review: undefined, cancelling: false, result: undefined, failure: "" };
  } catch (error) {
    if (mine !== session) return;
    ui.send.problem = (error as Error).message;
  }
  drawSend();
}

/**
 * Send now: one request runs the whole transfer (the sync when the last one is old, the build, the root against the
 * node, the proofs, the check, the node's verdict, the submission), and the sheet lists its steps as they change. The
 * sheet stays open until it ends, and then says what came of it; a transfer that was submitted is followed by a few
 * syncs, until the wallet sees its coins spent.
 */
async function confirmSend(): Promise<void> {
  const s = ui.state;
  const request = ui.send.request;
  if (ui.send.phase !== "review" || s === undefined || request === undefined || s.view.send.node === null || !canProve(s.view.send.proving)) return;
  ui.send = { ...ui.send, phase: "sending", steps: [], notes: [], statuses: [], review: undefined, cancelling: false, result: undefined, failure: "" };
  drawSend();
  // Config's Logout is not offered while a transfer is being sent.
  render();
  const mine = session;
  try {
    const state = await call({ method: "send", ...request });
    if (mine !== session) return;
    ui.state = state;
    ui.send.result = ui.state?.view.send.sent.at(-1);
  } catch (error) {
    if (mine !== session) return;
    ui.send.result = undefined;
    ui.send.failure = (error as Error).message;
    // What a sync before the build read stays read.
    ui.state = (await call({ method: "view" }).catch(() => undefined)) ?? ui.state;
    if (mine !== session) return;
  }
  ui.send.phase = "done";
  ui.send.cancelling = false;
  drawSend();
  render(true);
  const hash = ui.send.result?.hash;
  if (hash === undefined || ui.send.result?.status === "refused") return;
  // The server publishes a height once it is final: a few syncs, until the spent coins show as spent.
  for (let attempt = 0; attempt < 4; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 2000 : 6000));
    if (ui.busy !== "") continue;
    await run("Syncing…", { method: "sync" });
    if (!ui.state?.view.shielded.coins.some((c) => c.sentIn === hash) && !ui.state?.view.unshielded?.outputs.some((o) => o.sentIn === hash)) break;
  }
}

/**
 * Draws what a change of the page's prover touches, where it is on screen: Details' Prover section, and on Send's
 * review the line on the proofs and the Send now button.
 */
function drawProving(): void {
  const s = ui.state;
  if (s === undefined) return;
  const p = s.view.send.proving;
  const body = document.getElementById("prover-body");
  if (body !== null) body.innerHTML = proverBody(s);
  if (ui.sheet === "send" && ui.send.phase === "review" && ui.send.plan !== undefined) {
    const note = document.getElementById("send-proving");
    if (note !== null) note.innerHTML = provingNote(p, ui.send.plan.proofs);
    const confirm = document.querySelector<HTMLButtonElement>("#send-confirm");
    if (confirm !== null) confirm.disabled = s.view.send.node === null || !canProve(p);
  }
}

const SHEET_NAME = { receive: "Receive", send: "Send", frames: "WebSocket frames", syncs: "Earlier syncs", "": "" } as const;

/**
 * Draws the bar's two entries that open a sheet (Receive and Send, there only while a wallet is open) and, when one is
 * open, its sheet. The sheet is drawn once when it opens, so what is typed in it stays.
 */
function renderBar(redrawSheet = false): void {
  const sheet = document.getElementById("sheet")!;
  const s = ui.state;
  for (const id of ["bar-receive", "bar-send"]) document.getElementById(id)!.hidden = s === undefined;
  if (s === undefined) {
    ui.sheet = "";
    sheet.hidden = true;
    sheet.innerHTML = "";
    return;
  }
  if (ui.sheet === "") return;
  if (redrawSheet || sheet.hidden) {
    sheet.hidden = false;
    sheet.classList.remove("closing");
    sheet.innerHTML = `<div class="scrim" data-action="sheet-close"></div>
      <section class="panel" role="dialog" aria-modal="true" aria-label="${SHEET_NAME[ui.sheet]}">
        <button class="close ghost small" type="button" data-action="sheet-close" aria-label="Close" ${ui.sheet === "send" && ui.send.phase === "sending" ? "disabled" : ""}>${PLUS}</button>
        <div class="panel-body">${ui.sheet === "receive" ? receiveSheet(s) : ui.sheet === "send" ? sendSheet(s) : ui.sheet === "syncs" ? syncsSheet(s) : framesSheet(s)}</div>
      </section>`;
  } else if (ui.sheet === "frames" || ui.sheet === "syncs") {
    // These sheets follow the wallet: the body alone is drawn again, so the sheet does not slide in twice.
    const body = sheet.querySelector(".panel-body");
    if (body !== null) body.innerHTML = ui.sheet === "frames" ? framesSheet(s) : syncsSheet(s);
  }
}

function closeSheet(): void {
  const sheet = document.getElementById("sheet")!;
  if (ui.sheet === "") return;
  // The Send sheet stays open while a transfer is being sent: its Close button, the scrim, Escape and a change of
  // screen leave it.
  if (ui.sheet === "send" && ui.send.phase === "sending") return;
  ui.sheet = "";
  // A transfer that reached a block: its fee is played on the Dust line once the sheet is out of the way.
  const paid = ui.send.phase === "done" && (ui.send.result?.status === "finalized" || ui.send.result?.status === "in block") ? ui.send.result : undefined;
  if (paid !== undefined && ui.state !== undefined) {
    const rate = feeRate(ui.state, paid);
    setTimeout(() => playDip(BigInt(paid.fee), rate), 350);
  }
  // The form starts afresh at the next opening: a review made no request, so nothing is left to stop.
  ui.send = newSend();
  sheet.classList.add("closing");
  setTimeout(() => {
    if (ui.sheet !== "") return;
    sheet.hidden = true;
    sheet.innerHTML = "";
    sheet.classList.remove("closing");
  }, 220);
}

// ── rendering and actions ────────────────────────────────────────────────────────────────────────────────────────

/** Draws the current tab. The Config tab's form is left as it is while it is on screen, unless `force` is set. */
function render(force = false): void {
  const app = document.getElementById("app")!;
  renderBar();
  drawSyncStatus();
  markTab(ui.tab);
  // Each tab has its context of the design system: the Wallet on blue, the Details on white, the Config on black.
  const frame = document.getElementById("frame")!;
  frame.classList.toggle("theme-blue", ui.tab === "wallet");
  frame.classList.toggle("theme-light", ui.tab === "details");
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLOR[ui.tab]);
  const network = document.getElementById("network");
  if (network !== null) network.textContent = NETWORKS[ui.state?.view.network ?? ui.config.network]?.label ?? ui.config.network;
  document.title = ui.busy ? `${ui.busy} · wallet` : ui.error ? "error · wallet" : ui.state?.synced ? "synced · wallet" : "UmbraDB PIR Wallet";
  if (ui.tab === "config" && !force && document.getElementById("config-form") !== null) return;
  // The words typed and an open list of requests survive a redraw.
  const secret = (document.getElementById("secret") as HTMLTextAreaElement | null)?.value;
  const openDetails = [...app.querySelectorAll("details")].map((d) => d.open);
  const scroll = app.scrollTop;
  app.innerHTML = ui.tab === "wallet" ? walletTab() : ui.tab === "details" ? detailsTab() : configTab();
  const field = document.getElementById("secret") as HTMLTextAreaElement | null;
  if (secret !== undefined && field !== null) field.value = secret;
  [...app.querySelectorAll("details")].forEach((d, i) => {
    if (openDetails[i] === true) d.open = true;
  });
  app.scrollTop = scroll;
}

/** Marks `tab` as the screen shown, in the bar. Receive and Send open a sheet over it and are never marked. */
function markTab(tab: Tab): void {
  for (const t of TABS) {
    const entry = document.getElementById(`tab-${t}`)!;
    entry.classList.toggle("active", t === tab);
    if (t === tab) entry.setAttribute("aria-current", "page");
    else entry.removeAttribute("aria-current");
  }
}

/** The tab changes started so far: each takes the next number, and none is used twice. */
let switches = 0;
/** The number of the tab change in progress, 0 when none is. */
let switching = 0;

/**
 * Shows another tab: the screen in view fades out toward the side the next one is not on, the frame's colours cross
 * over to the next tab's context, and the next screen settles in from its side. Without motion when the reader asked
 * for less of it, or when `animate` is false.
 */
function switchTab(tab: Tab, animate = true): void {
  closeSheet();
  if (tab === ui.tab && switching === 0) return;
  const app = document.getElementById("app")!;
  const frame = document.getElementById("frame")!;
  const toward = TABS.indexOf(tab) >= TABS.indexOf(ui.tab) ? 1 : -1;
  // What is typed in Config is kept when leaving the tab, and applied only by its Save button.
  if (ui.tab === "config") readConfigForm();
  const show = (): void => {
    ui.tab = tab;
    app.classList.remove("leaving");
    render(true);
    app.scrollTop = 0;
  };
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!animate || reduced) {
    switching = 0;
    app.classList.remove("leaving", "entering");
    show();
    return;
  }
  // A number of its own: a timer or a listener left by an earlier change can never pass for this one.
  const mine = ++switches;
  switching = mine;
  frame.style.setProperty("--toward", String(toward));
  // The colours start crossing over at once: the tab's context is the frame's class, set here ahead of the screen.
  frame.classList.toggle("theme-blue", tab === "wallet");
  frame.classList.toggle("theme-light", tab === "details");
  markTab(tab);
  app.classList.remove("entering");
  app.classList.add("leaving");
  setTimeout(() => {
    if (mine !== switching) return;
    show();
    app.classList.add("entering");
    const settle = (): void => {
      app.removeEventListener("animationend", ended);
      clearTimeout(timer);
      if (mine !== switching) return;
      app.classList.remove("entering");
      switching = 0;
    };
    // The screen's own animation: one of a part inside it ends on its own time and says nothing of the screen.
    const ended = (event: AnimationEvent): void => {
      if (event.target === app) settle();
    };
    app.addEventListener("animationend", ended);
    // A page that draws no frame (a tab in the background) ends no animation: the class is taken off all the same.
    const timer = setTimeout(settle, 600);
  }, 150);
}

function readConfigForm(): void {
  for (const el of document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-config]")) {
    const key = el.dataset.config as keyof Config;
    if (el instanceof HTMLInputElement && el.type === "checkbox") (ui.config[key] as boolean) = el.checked;
    else if (key === "delay") ui.config.delay = Math.max(0, Math.round(Number(el.value)) || 0);
    else if (key === "threads") {
      // The most the page takes is kept as "the default", so it follows the machine the page runs on.
      const threads = Math.round(Number(el.value)) || 0;
      ui.config.threads = threads <= 0 || threads >= MAX_PROVER_THREADS ? 0 : threads;
    }
    else (ui.config[key] as string) = el.value;
  }
}

async function applyConfig(): Promise<void> {
  readConfigForm();
  saveConfig();
  ui.notice = "";
  if (ui.state === undefined) {
    ui.notice = "Saved.";
    render(true);
    return;
  }
  const c = ui.config;
  const moved = await run("Applying the configuration…", { method: "configure", server: c.server.trim(), persist: c.persist, scanner: c.scanner, options: walletOptions(c) });
  if (!moved) return;
  if (!(await run("Syncing…", { method: "sync" }))) return;
  await run("", c.follow ? { method: "follow" } : { method: "unfollow" });
  ui.notice = "Saved and synced.";
  render(true);
}

async function act(action: string, target: HTMLElement): Promise<void> {
  ui.notice = "";
  switch (action) {
    case "tab":
      switchTab(target.dataset.tab as Tab);
      return;
    case "sheet":
      // The Send sheet stays as it is while a transfer is being sent.
      if (ui.sheet === "send" && ui.send.phase === "sending") return;
      ui.sheet = target.dataset.sheet === "send" ? "send" : target.dataset.sheet === "frames" ? "frames" : target.dataset.sheet === "syncs" ? "syncs" : "receive";
      renderBar(true);
      if (ui.sheet === "send") openSend();
      return;
    case "sheet-close":
      closeSheet();
      return;
    case "send-max": {
      const type = (document.getElementById("send-token") as HTMLSelectElement).value;
      const available = ui.state === undefined ? 0n : availableOf(ui.state, type);
      (document.getElementById("send-amount") as HTMLInputElement).value = exactUnits(available.toString(), choiceToken(type).decimals);
      return;
    }
    case "send":
      await reviewSend();
      return;
    case "send-confirm":
      await confirmSend();
      return;
    case "send-cancel":
      // The transfer stops before its next step, and a proof under way in this page ends: the request's own end
      // then says that it was cancelled.
      if (ui.send.phase !== "sending") return;
      ui.send.cancelling = true;
      drawSend();
      await call({ method: "cancel-send" }).catch(() => undefined);
      return;
    case "send-back":
      // From the review, or from a transfer that was not submitted: the form, with what was typed.
      if (ui.send.phase === "sending") return;
      ui.send = { ...newSend(), type: ui.send.type, address: ui.send.address, amount: ui.send.amount };
      drawSend();
      return;
    case "material-download": {
      const mine = session;
      // The download's own failure is in the material's status; this catches a worker that could not be asked.
      const state = await call({ method: "material-download", source: ui.config.material.trim() }).catch(() => undefined);
      if (mine === session && state !== undefined) ui.state = state;
      drawProving();
      return;
    }
    case "material-delete": {
      const mine = session;
      const state = await call({ method: "material-delete" }).catch(() => undefined);
      if (mine === session && state !== undefined) ui.state = state;
      drawProving();
      return;
    }
    case "prove-tests": {
      const mine = session;
      try {
        const state = await call({ method: "prove-tests" });
        if (mine === session && state !== undefined) ui.state = state;
      } catch (error) {
        if (mine === session) ui.error = (error as Error).message;
      }
      drawProving();
      return;
    }
    case "stop-prover":
      await call({ method: "stop-prover" }).catch(() => undefined);
      return;
    case "send-again":
      ui.send = newSend();
      drawSend();
      return;
    case "address-book":
      keepSendForm();
      ui.send.book = true;
      drawSend();
      return;
    case "address-book-close":
      ui.send.book = false;
      drawSend();
      return;
    case "address-pick": {
      const entry = ui.state === undefined ? undefined : addressBookEntries(ui.state.view.addresses.shielded, ui.state.view.network)[Number(target.dataset.index)];
      if (entry !== undefined) ui.send.address = entry.address;
      ui.send.book = false;
      drawSend();
      return;
    }
    case "open": {
      const field = document.getElementById("secret") as HTMLTextAreaElement;
      const secret = field.value;
      // The field is emptied as soon as the worker is handed the words.
      field.value = "";
      if (secret.trim() === "") {
        ui.error = "Type your wallet's words.";
        render(true);
        return;
      }
      await openWallet(secret);
      return;
    }
    case "words-eye": {
      // In place, with no redraw: what is typed and the caret stay.
      ui.wordsHidden = !ui.wordsHidden;
      const field = document.getElementById("secret");
      field?.classList.toggle("shown", !ui.wordsHidden);
      target.setAttribute("aria-label", ui.wordsHidden ? "Show the words" : "Hide the words");
      target.setAttribute("aria-pressed", String(!ui.wordsHidden));
      target.innerHTML = ui.wordsHidden ? EYE : EYE_CROSSED;
      field?.focus();
      return;
    }
    case "restore":
    case "choose":
      // The choice and the mnemonic's field are two screens of the same card; a problem shown on one is not carried over.
      ui.restoring = action === "restore";
      // The words show as dots each time the field's screen opens.
      ui.wordsHidden = true;
      ui.error = "";
      render(true);
      if (ui.restoring) document.getElementById("secret")?.focus();
      return;
    case "new": {
      const words = generateMnemonic(wordlist, 256);
      ui.newWords = words;
      await openWallet(words);
      if (ui.state === undefined) ui.newWords = "";
      render(true);
      return;
    }
    case "hide-words":
      ui.newWords = "";
      render(true);
      return;
    case "toggle": {
      const key = target.dataset.key ?? "";
      if (ui.open.has(key)) ui.open.delete(key);
      else ui.open.add(key);
      render(true);
      return;
    }
    case "copy":
      await navigator.clipboard?.writeText(target.dataset.copy ?? "");
      target.textContent = "Copied";
      return;
    case "sync":
      await run("Syncing…", { method: "sync" });
      return;
    case "full-sync": {
      if (ui.state === undefined) return;
      // Everything synced for this wallet is deleted, from every server it was synced from; the key stays and the
      // wallet stays open. If it followed new heights before, it follows again, whatever the sync's outcome.
      const followed = ui.state.view.following !== null;
      ui.syncFailure = "";
      if (!(await run("Deleting what was synced…", { method: "forget", everywhere: true }))) return;
      await run("Syncing…", { method: "sync" });
      if (followed) await run("", { method: "follow" });
      return;
    }
    case "history":
      await run("Reading where coins were spent…", { method: "history" });
      return;
    case "test-url":
      await testUrl(target.dataset.which as UrlKey);
      return;
    case "socket-stop":
      await run("", { method: "unfollow" });
      return;
    case "socket-resync":
      // What is missing first, by ranges from the counts held; the socket opens only after a sync that passed.
      if (await run("Syncing…", { method: "sync" })) await run("", { method: "follow" });
      return;
    case "measure":
      await run("Measuring the scan…", { method: "measure-scan" });
      return;
    case "apply":
      await applyConfig();
      return;
    case "defaults":
      ui.config = defaultConfig();
      saveConfig();
      ui.notice = "Default settings restored; an open wallet takes them at Save Changes and Sync.";
      render(true);
      return;
    case "logout":
      confirmLogout();
      return;
    case "logout-cancel":
      (document.getElementById("confirm") as HTMLDialogElement).close();
      return;
    case "logout-confirm":
      (document.getElementById("confirm") as HTMLDialogElement).close();
      await logout();
      return;
  }
}

document.addEventListener("click", (event) => {
  const el = event.target as HTMLElement;
  const target = el.closest<HTMLElement>("[data-action]");
  // The status's list: a click on the dot or the height opens or closes it; one inside the list leaves it open; one
  // of its buttons, or a click anywhere else, closes it.
  const status = document.getElementById("sync-status");
  if (status?.contains(el) === true && target === null) {
    if (el.closest(".sync-pop") === null) setStatusOpen(!ui.statusOpen);
  } else setStatusOpen(false);
  if (target === null) return;
  event.preventDefault();
  void act(target.dataset.action ?? "", target);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    setStatusOpen(false);
    closeSheet();
  }
  // The status is a button for the keyboard: Enter or Space on it opens or closes its list.
  if ((event.key === "Enter" || event.key === " ") && event.target === document.getElementById("sync-status")) {
    event.preventDefault();
    setStatusOpen(!ui.statusOpen);
  }
});

// A comma typed or pasted in Send's amount is written as a dot at once, the caret where it was.
document.addEventListener("input", (event) => {
  const field = event.target;
  if (!(field instanceof HTMLInputElement) || field.id !== "send-amount" || !field.value.includes(",")) return;
  const caret = field.selectionStart;
  field.value = amountTyped(field.value);
  if (caret !== null) field.setSelectionRange(caret, caret);
});

// A network picked in Config brings its genesis with it.
document.addEventListener("change", (event) => {
  const el = event.target as HTMLElement;

  if (el instanceof HTMLSelectElement && el.dataset.config === "network") {
    const genesis = document.getElementById("c-genesis") as HTMLInputElement | null;
    if (genesis !== null) genesis.value = NETWORKS[el.value]?.genesis ?? "";
  }
  // A token of the other kind picked in Send takes an address of that kind: the form is drawn again, with what is typed.
  if (el instanceof HTMLSelectElement && el.id === "send-token" && ui.send.phase === "form") drawSend();
  // The prover picked in Config shows its own fields: the proof server's address, or the material's source and the threads.
  if (el instanceof HTMLSelectElement && el.dataset.config === "proving") {
    for (const field of document.querySelectorAll<HTMLElement>("#config-form [data-proving]")) field.hidden = field.dataset.proving !== el.value;
  }
});

// The Dust balance grows with time: the view is asked again while a wallet is open and idle.
setInterval(() => {
  if (ui.state === undefined || ui.busy !== "" || document.hidden || ui.tab !== "wallet") return;
  const mine = session;
  void call({ method: "view" })
    .then((state) => {
      if (mine === session && state !== undefined && ui.busy === "" && ui.tab === "wallet") {
        ui.state = state;
        render();
      }
    })
    .catch(() => undefined);
}, 5000);

// Coming back to the page after a minute or more: an update, as for a height the topic missed, whether or not the
// wallet follows the topic: the files' missing bytes, the scan, then the manifest, the masks and the calls only for
// what the scan found (after the delay). Not after Stop WebSocket: the wallet then reads only when asked.
let hiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  const away = hiddenAt === 0 ? 0 : Date.now() - hiddenAt;
  hiddenAt = 0;
  if (ui.state === undefined || ui.busy !== "" || ui.state.view.socket?.state === "stopped") return;
  // A minute or more out of view, and no sync or update asked for in the last minute.
  if (away < 60_000 || Date.now() - lastSync < 60_000) return;
  lastSync = Date.now();
  void run("Updating…", { method: "update" });
});

startWorkers();
render(true);

// For automated runs: the page's state, without any key (the worker never returns one).
(window as unknown as { __wallet: unknown }).__wallet = {
  state: () => ui.state,
  busy: () => ui.busy,
  error: () => ui.error,
  /** Opens a wallet from a secret handed in memory by a test and syncs it. */
  open: async (server: string, secret: string, options: Record<string, unknown> = {}, persist = false, scanner: ScannerChoice = "auto") => {
    ui.config = { ...ui.config, server, persist, scanner, follow: false };
    const opened = await run("Deriving the keys…", { method: "open", server, secret, persist, scanner, options: { ...walletOptions(ui.config), ...options } });
    if (opened && ui.state !== undefined) await run("Syncing…", { method: "sync" });
    return ui.error === "" ? "ok" : ui.error;
  },
  sync: async () => ((await run("Syncing…", { method: "sync" })) ? "ok" : ui.error),
  measureScan: async () => ((await run("Measuring the scan…", { method: "measure-scan" })) ? "ok" : ui.error),
  /** Plays a fee of `fee` specks on the Dust line, as after a transfer; returns what the line shows at once. */
  dip: (fee: string) => {
    if (ui.state !== undefined) playDip(BigInt(fee), feeRate(ui.state, {}));
    return { figure: document.getElementById("dust-figure")?.textContent ?? "", note: document.getElementById("dust-note")?.textContent ?? "" };
  },
  dustLine: () => ({ figure: document.getElementById("dust-figure")?.textContent ?? "", note: document.getElementById("dust-note")?.textContent ?? "", playing: dip !== undefined }),
  /** Opens a sheet (`receive`, `send`) or closes it (`""`). */
  sheet: (which: "" | "receive" | "send") => {
    if (which === "") closeSheet();
    else {
      ui.sheet = which;
      renderBar(true);
    }
  },
  /** Where the Send sheet is, and what it shows of a prepared or sent transfer: public values only. */
  send: () => ({
    phase: ui.send.phase,
    problem: ui.send.problem,
    syncing: ui.send.syncing,
    syncFailure: ui.send.syncFailure,
    waiting: ui.send.waiting,
    steps: ui.send.steps,
    notes: ui.send.notes,
    statuses: ui.send.statuses,
    result: ui.send.result ?? null,
    failure: ui.send.failure,
    plan: ui.send.plan ?? null,
    review: ui.send.review ?? null,
    prepared: ui.state?.view.send.prepared ?? null,
  }),
  /** The page's prover: its material, its threads, its last proofs and its test transactions. */
  proving: () => ui.state?.view.send.proving ?? null,
  /** Downloads what is missing of the proving material from Config's source, or from `source`. */
  downloadMaterial: async (source?: string) => {
    ui.state = (await call({ method: "material-download", source: source ?? ui.config.material.trim() })) ?? ui.state;
    drawProving();
    return ui.state?.view.send.proving.material ?? null;
  },
  deleteMaterial: async () => {
    ui.state = (await call({ method: "material-delete" })) ?? ui.state;
    drawProving();
  },
  /** Proves the two test transactions in the page; returns them proved, as hex, for a verifier outside the page. */
  proveTests: async () => {
    ui.state = (await call({ method: "prove-tests" })) ?? ui.state;
    drawProving();
    const { proved } = await ask({ method: "test-proofs" });
    const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return { tests: ui.state?.view.send.proving.tests ?? [], proved: Object.fromEntries(Object.entries(proved ?? {}).map(([name, bytes]) => [name, hex(bytes)])) };
  },
  stopProver: async () => {
    await call({ method: "stop-prover" });
  },
  /**
   * A transfer built, proved and checked, the node's verdict asked, and nothing submitted: its checks run on, and
   * `send().prepared` holds the review once they end (`checks` is then `passed` or `failed`).
   */
  dryRun: async (type: string, amount: string, to: string) => {
    ui.state = (await call({ method: "prepare-send", type, amount, to })) ?? ui.state;
    return ui.state?.view.send.prepared ?? null;
  },
  cancelDryRun: async () => {
    ui.state = (await call({ method: "cancel-send" })) ?? ui.state;
  },
  /** Shows a tab and, when asked, opens every row of the Wallet tab: for a picture of the page. */
  show: (tab: Tab, openRows = false) => {
    // Every row of the Wallet tab, and in Details one phase and one table, as examples of an open row.
    // Every section of Details too, with one phase and one table as examples of an open row.
    const sections = ["last-full", "last-incremental", "last-update", "socket", "transfers", "prover", "sizes", "scan", "parameters", "earlier"].map((key) => `section:${key}`);
    ui.open = openRows && ui.state !== undefined ? new Set(["dust", ...ui.state.view.shielded.coins.map((c) => c.type), ...sections, "phase:last-incremental:4", "size:mod-dust/paths"]) : new Set();
    switchTab(tab, false);
    render(true);
  },
};
