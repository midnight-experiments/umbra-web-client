/**
 * The page, in three tabs:
 *
 * - **Wallet**: at first only a mnemonic to open, or a new wallet; then the Dust total, one row a shielded token (its
 *   coins on a click), and the wallet's addresses.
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
import type { Padding } from "../pir/reader.js";
import type { ChainView, CoinView, SyncReport, WalletOptions } from "../wallet.js";
import type { Reply, Request, State } from "../worker.js";

/** The shielded test tokens of Preprod the page names; any other token type is shown by its first bytes, in base units. */
const TOKENS: Record<string, { symbol: string; decimals: number }> = {
  "087d1d5d35316e7e25a1b069ac302742547d784f46410deb4d20266fd3ea9f1f": { symbol: "twETH", decimals: 18 },
  a5c902be8fff1a0c3f10a926b24c3eaa8a93215535915b5af47d2c6a59febab5: { symbol: "twUSDC", decimals: 6 },
  ccfdc19774aea0e419bc53a6e65e0d13792e858dde64c7383ca4586aebb96975: { symbol: "pssUSD", decimals: 6 },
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
  every: number;
}

const CONFIG_KEY = "umbra-wallet-config";
const defaultConfig = (): Config => ({
  server: `${location.origin}/umbra`,
  network: "preprod",
  genesis: NETWORKS.preprod!.genesis,
  startDate: "",
  padding: "pow2",
  scanner: "auto",
  persist: true,
  follow: false,
  every: 10,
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

const worker = new Worker(new URL("../worker.ts", import.meta.url), { type: "module" });
let nextId = 1;
const waiting = new Map<number, { resolve: (state: State | undefined) => void; reject: (error: Error) => void }>();
/** When the last sync ended, for the sync made on coming back to the page. */
let lastSync = 0;

type Tab = "wallet" | "details" | "config";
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
  notice: "",
  /** The sheet over the screen: the wallet's addresses to receive at, or the form of a send. */
  sheet: "" as "" | "receive" | "send",
  /** What the Send sheet's last press of its button found. */
  sendReview: "",
};

let workerReady: () => void = () => undefined;
const ready = new Promise<void>((resolve) => {
  workerReady = resolve;
});

worker.onmessage = (event: MessageEvent<Reply>) => {
  const reply = event.data;
  if ("event" in reply) {
    if (reply.event === "ready") {
      workerReady();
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
  else entry?.resolve(reply.state);
};

async function call(request: Request, transfer: Transferable[] = []): Promise<State | undefined> {
  await ready;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    worker.postMessage({ id, request }, transfer);
  });
}

// The scan's threads: workers made by the page, each reached by the wallet's worker over a port of its own.
{
  const threads = Math.max(1, Math.min(8, (navigator.hardwareConcurrency ?? 2) - 1));
  const ports: MessagePort[] = [];
  for (let i = 0; i < threads; i++) {
    const channel = new MessageChannel();
    const scanner = new Worker(new URL("../scan/scan-worker.ts", import.meta.url), { type: "module" });
    scanner.postMessage({ port: channel.port2 }, [channel.port2]);
    ports.push(channel.port1);
  }
  void call({ method: "scan-ports", ports }, ports);
}

async function run(what: string, request: Request): Promise<boolean> {
  ui.busy = what;
  ui.error = "";
  ui.phases = [];
  render(true);
  try {
    const state = await call(request);
    ui.state = state;
    const last = state?.reports.at(-1);
    if (request.method === "sync") lastSync = Date.now();
    if (last?.error !== undefined && (request.method === "sync" || request.method === "history")) ui.error = last.error;
  } catch (error) {
    ui.error = (error as Error).message;
  } finally {
    ui.busy = "";
    render(true);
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
  };
}

async function openWallet(secret: string): Promise<void> {
  const c = ui.config;
  const opened = await run("Deriving the keys…", { method: "open", server: c.server.trim(), secret, persist: c.persist, scanner: c.scanner, options: walletOptions(c) });
  if (!opened || ui.state === undefined) return;
  await run("Syncing…", { method: "sync" });
  if (c.follow) await run("", { method: "follow", everyHeights: c.every });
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

/** A balance in base units as a decimal amount, every digit kept and no separators: what a form field takes. */
function exactUnits(value: string, decimals: number): string {
  if (decimals === 0) return value;
  const digits = value.padStart(decimals + 1, "0");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return digits.slice(0, -decimals) + (fraction === "" ? "" : `.${fraction}`);
}

const tokenOf = (type: string): { symbol: string; decimals: number } => TOKENS[type] ?? { symbol: `${type.slice(0, 8)}…`, decimals: 0 };
const bytes = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} kB` : `${n} B`);
const ms = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${n.toFixed(0)} ms`);
const plural = (n: number, one: string, many = `${one}s`): string => `${int(n)} ${n === 1 ? one : many}`;

/** The accordion's toggle: a plus of 1.5px strokes that turns to a cross when its row is open. */
const PLUS = `<span class="plus" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 5v14M5 12h14"/></svg></span>`;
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
          <span class="fold-title">${row.title}</span><span class="fold-value">${row.value}</span>${PLUS}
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
function pairs(rows: readonly (readonly [string, string])[], totalLast = false): string {
  return `<dl class="pairs">${rows.map(([label, value], i) => `<div class="${totalLast && i === rows.length - 1 ? "total" : ""}"><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
}

/** A sync's phases, collapsed: each line a phase with its ordinal and its time; its requests, bytes and note on a tap. */
function phasesTable(phases: readonly PhaseCost[], totals: SyncReport["totals"] | undefined, key: string): string {
  // The phases are a sequence: each carries its ordinal, zero-padded, as the design system numbers its lists.
  const rows = phases.map(
    (p, i): FoldedRow => ({
      key: `${key}:${i}`,
      title: `<span class="ordinal">${String(i + 1).padStart(2, "0")}</span>${esc(p.phase)}`,
      value: ms(p.ms),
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
          under: `${bytes(totals.bytesUp)} up<br>${bytes(totals.bytesDown)} down`,
          note: `${plural(totals.requests, "request")}, ${plural(totals.calls, "PIR call")}; ${ms(totals.networkMs)} of the time on the network`,
        },
  );
}

// ── the Wallet tab ───────────────────────────────────────────────────────────────────────────────────────────────

function welcome(): string {
  const c = ui.config;
  return `<section class="card">
    <h2>Open your wallet</h2>
    <p class="dim small">Type your wallet's words. The page finds your shielded tokens and your Dust without telling the server which records are yours. The words stay in this tab's memory: they are never stored or sent.</p>
    <label for="secret">Mnemonic (12 to 24 words)</label>
    <textarea id="secret" class="secret" rows="3" autocomplete="off" autocapitalize="off" spellcheck="false" ${ui.busy ? "disabled" : ""}></textarea>
    <div class="actions">
      <button class="primary" type="button" data-action="open" ${ui.busy ? "disabled" : ""}>Open wallet</button>
      <button type="button" data-action="new" ${ui.busy ? "disabled" : ""}>New wallet</button>
    </div>
    <p class="dim small">No wallet yet? <strong>New wallet</strong> makes 24 random words here and shows them once.</p>
    ${ui.busy ? `<p class="small">${esc(ui.busy)}</p>` : ""}
    ${ui.error ? `<p class="bad">${esc(ui.error)}</p>` : ""}
    <p class="dim small">Server ${esc(c.server)} on ${esc(NETWORKS[c.network]?.label ?? c.network)}. Change it in <a href="#" data-action="tab" data-tab="config">Config</a>.</p>
  </section>`;
}

function coinRows(coins: readonly CoinView[], decimals: number): string {
  return table(
    [["Position", true], ["Amount", true], ["State"], ["Path"], ["Commitment"]],
    coins.map((c) => [
      int(c.position),
      `<span class="amount">${units(c.value, decimals)}</span>`,
      c.spent ? badge(c.spentHeight === undefined ? "spent" : `spent at ${int(c.spentHeight)}`) : badge("unspent", "success"),
      c.spent ? "–" : c.pathHeight === undefined ? "group not read yet" : `to the root of ${int(c.pathHeight)}${c.groupReadFull ? "" : " (group still filling)"}`,
      `<span class="mono">${esc(c.commitment.slice(0, 16))}…</span>`,
    ]),
    coins.map((c) => (c.spent ? "spent" : "")),
  );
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

function syncStrip(s: State): string {
  const v = s.view;
  // The last sync proper: a read of where coins were spent is a report too, and not a sync.
  const last = s.reports.findLast((r) => r.shielded !== undefined);
  const running = ui.busy !== "";
  const phase = ui.phases.at(-1);
  const status = running
    ? `${esc(ui.busy)}${phase === undefined ? "" : ` <span class="dim">${esc(phase.phase)}${phase.note ? ` · ${esc(phase.note.slice(0, 60))}` : ""}</span>`}`
    : v.shielded.height === null
      ? "Not synced yet"
      : `Synced to height ${int(v.shielded.height)}${last === undefined ? "" : ` <span class="dim">· last sync ${ms(last.totals.ms)}, ${bytes(last.totals.bytesUp)} up, ${bytes(last.totals.bytesDown)} down</span>`}`;
  const follow = v.following;
  return `<section class="card strip">
    <div class="strip-text"><div>${status}</div>
      ${follow === null ? "" : `<div><span class="badge dot ${follow.connected ? "success" : ""}">${follow.connected ? `Following new heights, files at ${follow.shieldedHeight === null ? "–" : int(follow.shieldedHeight)}` : "Following: not connected"}</span></div>`}
      ${ui.error ? `<div class="bad small">${esc(ui.error)}</div>` : ""}
      ${ui.notice ? `<div class="good small">${esc(ui.notice)}</div>` : ""}
    </div>
    <div class="actions"><button class="primary" type="button" data-action="sync" ${running ? "disabled" : ""}>Sync now</button>
    <button type="button" data-action="tab" data-tab="details">Details →</button></div>
  </section>`;
}

function walletTab(): string {
  const s = ui.state;
  if (s === undefined) return welcome();
  const v = s.view;
  const pending = v.shielded.pending + (v.dust?.pending ?? 0);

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
      ? ""
      : `<section class="hero">
        <button class="row-button" type="button" data-action="toggle" data-key="dust" aria-expanded="${ui.open.has("dust")}">
          <span class="row-main"><span class="overline">Dust</span><span class="big">${units(v.dust.balance, 15)} <span class="unit">DUST</span></span></span>
          <span class="row-side small">${plural(v.dust.chains.length, "chain")}${PLUS}</span>
        </button>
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

  return `${words}${dust}${syncStrip(s)}
  <section class="card">
    <h2>Shielded tokens</h2>
    ${types.length === 0 ? `<p class="dim small">No shielded coin found${v.shielded.height === null ? " yet" : ""}.</p>` : `<div class="tokens">${tokens}</div>`}
    ${pending > 0 ? `<p class="dim small">${plural(pending, "candidate")} waiting for the next sync's call.</p>` : ""}
    ${unreadSpends ? `<div class="actions"><button type="button" data-action="history" ${ui.busy ? "disabled" : ""} title="Reads the nullifier table: it shows the server that this wallet holds a spent coin">Read where coins were spent</button></div>` : ""}
  </section>
  <section class="card addresses">
    <h2>Your addresses</h2>
    <label>Shielded</label>
    <div class="address"><div class="mono break">${esc(v.addresses.shielded)}</div><button class="small" type="button" data-action="copy" data-copy="${esc(v.addresses.shielded)}">Copy</button></div>
    ${v.addresses.unshielded === null ? "" : `<label>Unshielded</label><div class="address"><div class="mono break">${esc(v.addresses.unshielded)}</div><button class="small" type="button" data-action="copy" data-copy="${esc(v.addresses.unshielded)}">Copy</button></div>`}
    ${v.addresses.dust === null ? "" : `<label>Dust</label><div class="address"><div class="mono break">${esc(v.addresses.dust)}</div><button class="small" type="button" data-action="copy" data-copy="${esc(v.addresses.dust)}">Copy</button></div>`}
  </section>`;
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

/** What a report is of: a sync, or the read of where coins were spent. */
const reportKind = (r: SyncReport): string => (r.phases.some((p) => p.phase.startsWith("history")) ? "read of where coins were spent" : `${r.kind} sync`);

function requestsTable(r: SyncReport): string {
  return table(
    [["Phase"], ["Request"], ["Status", true], ["Up", true], ["Down", true], ["Time", true]],
    r.requests.map((q) => [`<span class="small">${esc(q.phase)}</span>`, `<span class="mono break">${esc(q.method)} /${esc(q.path)}</span>`, String(q.status), bytes(q.bytesUp), bytes(q.bytesDown), ms(q.ms)]),
  );
}

function detailsTab(): string {
  const s = ui.state;
  if (s === undefined) return `<section class="card"><p class="dim">Open a wallet first: the details of each sync show here.</p></section>`;
  const v = s.view;
  const running = ui.busy !== "";
  const last = s.reports.at(-1);
  const live = running && ui.phases.length > 0;
  const p = v.parameters;

  const lastCard = `<section class="card">
    <h2>${live ? "Syncing…" : last === undefined ? "No sync yet" : `Last ${esc(reportKind(last))}, ${ms(last.totals.ms)}`}${last?.error !== undefined && !live ? ` <span class="bad">failed: ${esc(last.error)}</span>` : ""}</h2>
    ${last === undefined || live ? "" : `<p class="small dim">${esc(last.startedAt)}. ${reportSummary(last)}</p>`}
    ${live ? phasesTable(ui.phases, undefined, "phase:live") : last === undefined ? "" : phasesTable(last.phases, last.totals, `phase:${s.reports.length - 1}`)}
    ${last === undefined || live || last.log.length === 0 ? "" : `<p class="small">${last.log.map(esc).join("<br>")}</p>`}
    ${
      last === undefined || live
        ? ""
        : `<details><summary>The ${plural(last.requests.length, "request")} the server received</summary>${requestsTable(last)}</details>
      <p class="small dim">${plural(last.totals.requests, "request")}: ${bytes(last.totals.bytesUp)} up, ${bytes(last.totals.bytesDown)} down, of which ${plural(last.totals.calls, "PIR call")}. The files and masks are the same for every wallet, read by ranges that follow from the manifests alone. Each call carries encrypted requests the server cannot read, the wallet's own padded with dummies (${esc(v.padding)}): the server sees how many requests each table got, never which rows.</p>`
    }
  </section>`;

  const sizes = `<section class="card">
    <h2>Sizes</h2>
    ${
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
    ${pairs([...v.held.map((h): [string, string] => [esc(h.what), bytes(h.bytes)]), ["Total", bytes(v.held.reduce((n, h) => n + h.bytes, 0))]], true)}
  </section>`;

  const scan = `<section class="card">
    <h2>The scan on this device</h2>
    <p class="small dim">Times the test of the commitments file held, repeated to 75,000, 250,000 and 1,000,000 entries, with this wallet's key. Nothing is sent. The CPU's threads are timed up to 100,000 entries. Last scan: ${esc(s.scanner)}.</p>
    <div class="actions"><button type="button" data-action="measure" ${running ? "disabled" : ""}>Measure the scan</button></div>
    ${
      s.scanMeasurements.length === 0
        ? ""
        : table(
            [["Scanner"], ["Entries", true], ["Time", true], ["Per entry", true], ["Matches", true]],
            s.scanMeasurements.map((m) => [esc(m.scanner), int(m.entries), ms(m.ms), `${m.microsecondsPerEntry.toFixed(2)} µs`, String(m.matches)]),
          )
    }
  </section>`;

  const parameters =
    p === null
      ? ""
      : `<section class="card"><h2>Ledger parameters of the last sync</h2>
      ${table(
        [["Parameter"], ["Value"]],
        [
          ["Height", esc(p.height)],
          ["A shielded path's root stays accepted", `${esc(p.shieldedRootTtl)} s`],
          ["globalTtl", `${esc(p.globalTtl)} s`],
          ["Dust", `<span class="mono break">${esc(JSON.stringify(p.dust))}</span>`],
          ["Fee prices", `<span class="mono break">${esc(JSON.stringify(p.feePrices))}</span>`],
        ],
      )}</section>`;

  const earlier =
    s.reports.length < 2
      ? ""
      : `<section class="card"><h2>Earlier syncs</h2>${[...s.reports]
          .slice(0, -1)
          .reverse()
          .map(
            (r) => `<details><summary>${esc(reportKind(r))}, ${esc(r.startedAt.slice(11, 19))} UTC: ${ms(r.totals.ms)}, ${plural(r.totals.calls, "call")}, ${bytes(r.totals.bytesUp)} up, ${bytes(r.totals.bytesDown)} down${r.error === undefined ? "" : ` <span class="bad">failed</span>`}</summary>
          <p class="small dim">${reportSummary(r)}${r.error === undefined ? "" : ` <span class="bad">${esc(r.error)}</span>`}</p>${phasesTable(r.phases, r.totals, `phase:${s.reports.indexOf(r)}`)}</details>`,
          )
          .join("")}</section>`;

  return lastCard + sizes + scan + parameters + earlier;
}

// ── the Config tab ───────────────────────────────────────────────────────────────────────────────────────────────

const PADDING_TEXT: readonly (readonly [Padding, string])[] = [
  ["full", "Always 32 requests. The server learns nothing from sizes"],
  ["pad8", "8 when 8 or fewer rows are read, 32 otherwise"],
  ["pad4", "4, 16 or 32"],
  ["pow2", "The next power of two, at least 1. The server cannot tell 0 rows from 1"],
  ["none", "No padding, and no call with nothing to read. The server learns the exact counts"],
];

function configTab(): string {
  const c = ui.config;
  const open = ui.state !== undefined;
  const option = (value: string, text: string, chosen: string): string => `<option value="${esc(value)}" ${value === chosen ? "selected" : ""}>${esc(text)}</option>`;
  return `<section class="card" id="config-form">
    <h2>Server and network</h2>
    <div class="fields">
      <div class="field wide"><label for="c-server">Server (base URL)</label><input id="c-server" data-config="server" value="${esc(c.server)}" spellcheck="false" />
        <p class="hint">A page cannot call an UmbraDB server on another origin (the server sends no CORS headers): <span class="mono break">${esc(location.origin)}/umbra</span> is this page's own proxy to the server.</p></div>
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
      <div class="field wide"><label class="switch-row"><input class="switch" type="checkbox" data-config="follow" ${c.follow ? "checked" : ""} /><span>Follow new heights, with a sync every <input class="inline" type="number" min="1" max="1000" data-config="every" value="${c.every}" /> heights</span></label></div>
    </div>
    <div class="actions">
      <button class="primary" type="button" data-action="apply" ${ui.busy ? "disabled" : ""}>${open ? "Save and sync" : "Save"}</button>
      <button type="button" data-action="defaults" ${ui.busy ? "disabled" : ""}>Defaults</button>
      <span class="small ${ui.error ? "bad" : "good"}">${esc(ui.busy || ui.error || ui.notice)}</span>
    </div>
  </section>
  ${
    open
      ? `<section class="card">
    <h2>This wallet</h2>
    <p class="dim small">Wallet ${esc(ui.state!.view.walletId)} on ${esc(ui.state!.view.server)}; genesis <span class="mono break">${esc(ui.state!.view.genesis ?? "not read yet")}</span>.</p>
    <div class="actions">
      <button class="danger" type="button" data-action="remove" ${ui.busy ? "disabled" : ""}>Remove key</button>
      <button class="danger" type="button" data-action="forget" ${ui.busy ? "disabled" : ""}>Forget synced data</button>
    </div>
    <p class="dim small"><strong>Remove key</strong> closes the wallet and forgets its keys; what was synced stays in this browser for the next time the words are typed. <strong>Forget synced data</strong> drops that too: the next sync reads everything again.</p>
  </section>`
      : ""
  }`;
}

// ── the bar at the foot, and its sheets ─────────────────────────────────────────────────────────────────────────

/** A decimal amount as a token's base units; undefined for text that is no amount of that many decimals. */
function parseUnits(text: string, decimals: number): bigint | undefined {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text.trim().replace(/,/g, ""));
  if (match === null) return undefined;
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) return undefined;
  return BigInt(match[1]! + fraction.padEnd(decimals, "0"));
}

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
    ${block("Unshielded", "Night and other unshielded tokens. This wallet does not read them yet: what arrives here is not shown.", a.unshielded)}
    ${block("Dust", "The address Night is registered to, for the Dust it generates. Dust itself is not sent from wallet to wallet.", a.dust)}`;
}

function sendSheet(s: State): string {
  const v = s.view;
  const types = [...new Set(v.shielded.coins.filter((c) => !c.spent).map((c) => c.type))];
  if (types.length === 0) return `<h2>Send</h2><p class="dim">This wallet holds no shielded token to send.</p>`;
  const balanceOf = (type: string): string => v.shielded.balances.find((b) => b.type === type)?.value ?? "0";
  return `<h2>Send</h2>
    <label for="send-token">Token</label>
    <select id="send-token">${types
      .map((type) => {
        const t = tokenOf(type);
        return `<option value="${esc(type)}">${esc(t.symbol)}: ${units(balanceOf(type), t.decimals)} available</option>`;
      })
      .join("")}</select>
    <label for="send-address">To (a shielded address)</label>
    <textarea id="send-address" class="mono" rows="3" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="mn_shield-addr_${esc(v.network)}1…"></textarea>
    <label for="send-amount">Amount</label>
    <div class="amount-row"><input id="send-amount" inputmode="decimal" autocomplete="off" placeholder="0" /><button class="small" type="button" data-action="send-max">Max</button></div>
    <div class="actions"><button class="primary" type="button" data-action="send">Send</button></div>
    <div id="send-review">${ui.sendReview}</div>`;
}

/**
 * What a press of Send finds. Nothing is sent: this proof of concept builds no transaction. It checks the form and
 * says what a send of that amount would use of what the wallet synced: the coins, their paths, the Dust for the fee.
 */
function reviewSend(s: State): string {
  const v = s.view;
  const type = (document.getElementById("send-token") as HTMLSelectElement).value;
  const address = (document.getElementById("send-address") as HTMLTextAreaElement).value;
  const amountText = (document.getElementById("send-amount") as HTMLInputElement).value;
  const t = tokenOf(type);
  const problem = (text: string): string => `<p class="bad small">${esc(text)}</p>`;
  const addressProblem = address.trim() === "" ? "Give the address to send to." : shieldedAddressProblem(address, v.network);
  if (addressProblem !== undefined) return problem(addressProblem);
  if (address.trim() === v.addresses.shielded) return problem("That is this wallet's own address.");
  const amount = parseUnits(amountText, t.decimals);
  if (amount === undefined || amount <= 0n) return problem(`Give an amount of ${t.symbol}${t.decimals > 0 ? `, with at most ${t.decimals} decimals` : ", a whole number of base units"}.`);
  const coins = v.shielded.coins.filter((c) => !c.spent && c.type === type).sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : -1));
  const balance = coins.reduce((sum, c) => sum + BigInt(c.value), 0n);
  if (amount > balance) return problem(`The wallet holds ${units(balance.toString(), t.decimals)} ${t.symbol}.`);
  // The largest coins first, until they cover the amount; what is over comes back as change.
  const used: CoinView[] = [];
  let sum = 0n;
  for (const coin of coins) {
    if (sum >= amount) break;
    used.push(coin);
    sum += BigInt(coin.value);
  }
  const withPath = used.filter((c) => c.pathHeight !== undefined);
  const fee = [...(v.dust?.chains ?? [])].filter((c) => c.commitmentPathHeight !== undefined && c.generationPathHeight !== undefined).sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : -1))[0];
  return `<div class="notice">
      <div class="overline">Not sent</div>
      <p class="small">This proof of concept builds no transaction: it has no prover and no node to submit to. The form is right, and the wallet holds what a send of ${units(amount.toString(), t.decimals)} ${esc(t.symbol)} needs:</p>
      ${pairs([
        ["Coins it would spend", `${plural(used.length, "coin")} of ${units(sum.toString(), t.decimals)}`],
        ["Change back to this wallet", units((sum - amount).toString(), t.decimals)],
        ["Their paths", withPath.length === used.length ? `to the root of ${int(Math.min(...withPath.map((c) => c.pathHeight!)))}` : `${withPath.length} of ${used.length} read: sync again`],
        ["Dust for the fee", fee === undefined ? "no chain with both paths" : `${units(fee.value, 15)} DUST, paths at ${int(fee.commitmentPathHeight!)}`],
      ])}
    </div>`;
}

/** Draws the bar and, when one is open, its sheet. The sheet is drawn once when it opens, so what is typed in it stays. */
function renderBar(redrawSheet = false): void {
  const bar = document.getElementById("bar")!;
  const sheet = document.getElementById("sheet")!;
  const s = ui.state;
  bar.hidden = s === undefined;
  if (s === undefined) {
    ui.sheet = "";
    sheet.hidden = true;
    sheet.innerHTML = "";
    return;
  }
  if (bar.childElementCount === 0) {
    bar.innerHTML = `<button type="button" data-action="sheet" data-sheet="receive">Receive</button><button class="primary" type="button" data-action="sheet" data-sheet="send">Send</button>`;
  }
  if (ui.sheet === "") return;
  if (redrawSheet || sheet.hidden) {
    sheet.hidden = false;
    sheet.classList.remove("closing");
    sheet.innerHTML = `<div class="scrim" data-action="sheet-close"></div>
      <section class="panel" role="dialog" aria-modal="true" aria-label="${ui.sheet === "receive" ? "Receive" : "Send"}">
        <button class="close ghost small" type="button" data-action="sheet-close" aria-label="Close">${PLUS}</button>
        ${ui.sheet === "receive" ? receiveSheet(s) : sendSheet(s)}
      </section>`;
  }
}

function closeSheet(): void {
  const sheet = document.getElementById("sheet")!;
  if (ui.sheet === "") return;
  ui.sheet = "";
  ui.sendReview = "";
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
  for (const tab of ["wallet", "details", "config"] as const) document.getElementById(`tab-${tab}`)!.classList.toggle("active", ui.tab === tab);
  // Each tab has its context of the design system: the Wallet on blue, the Details on white, the Config on black.
  const frame = document.getElementById("frame")!;
  frame.classList.toggle("theme-blue", ui.tab === "wallet");
  frame.classList.toggle("theme-light", ui.tab === "details");
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLOR[ui.tab]);
  const network = document.getElementById("network");
  if (network !== null) network.textContent = NETWORKS[ui.state?.view.network ?? ui.config.network]?.label ?? ui.config.network;
  document.title = ui.busy ? `${ui.busy} · wallet` : ui.error ? "error · wallet" : ui.state?.synced ? "synced · wallet" : "Umbra private sync wallet";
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
  const mine = ++switching;
  frame.style.setProperty("--toward", String(toward));
  // The colours start crossing over at once: the tab's context is the frame's class, set here ahead of the screen.
  frame.classList.toggle("theme-blue", tab === "wallet");
  frame.classList.toggle("theme-light", tab === "details");
  for (const t of TABS) document.getElementById(`tab-${t}`)!.classList.toggle("active", t === tab);
  app.classList.remove("entering");
  app.classList.add("leaving");
  setTimeout(() => {
    if (mine !== switching) return;
    show();
    app.classList.add("entering");
    const settle = (): void => {
      if (mine !== switching) return;
      app.classList.remove("entering");
      switching = 0;
    };
    app.addEventListener("animationend", settle, { once: true });
    // A page that draws no frame (a tab in the background) ends no animation: the class is taken off all the same.
    setTimeout(settle, 600);
  }, 150);
}

function readConfigForm(): void {
  for (const el of document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-config]")) {
    const key = el.dataset.config as keyof Config;
    if (el instanceof HTMLInputElement && el.type === "checkbox") (ui.config[key] as boolean) = el.checked;
    else if (key === "every") ui.config.every = Math.max(1, Math.round(Number(el.value)) || 10);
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
  await run("", c.follow ? { method: "follow", everyHeights: c.every } : { method: "unfollow" });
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
      ui.sheet = target.dataset.sheet === "send" ? "send" : "receive";
      ui.sendReview = "";
      renderBar(true);
      return;
    case "sheet-close":
      closeSheet();
      return;
    case "send-max": {
      const type = (document.getElementById("send-token") as HTMLSelectElement).value;
      const balance = ui.state?.view.shielded.balances.find((b) => b.type === type)?.value ?? "0";
      (document.getElementById("send-amount") as HTMLInputElement).value = exactUnits(balance, tokenOf(type).decimals);
      return;
    }
    case "send":
      if (ui.state !== undefined) {
        ui.sendReview = reviewSend(ui.state);
        document.getElementById("send-review")!.innerHTML = ui.sendReview;
      }
      return;
    case "open": {
      const field = document.getElementById("secret") as HTMLTextAreaElement;
      const secret = field.value;
      // The field is emptied as soon as the worker is handed the words.
      field.value = "";
      if (secret.trim() === "") {
        ui.error = "Type your wallet's words, or make a new wallet.";
        render(true);
        return;
      }
      await openWallet(secret);
      return;
    }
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
    case "history":
      await run("Reading where coins were spent…", { method: "history" });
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
      ui.notice = "Defaults restored; an open wallet takes them at Save and sync.";
      render(true);
      return;
    case "remove":
      await call({ method: "close" });
      ui.state = undefined;
      ui.newWords = "";
      ui.open.clear();
      switchTab("wallet");
      render(true);
      return;
    case "forget":
      if (await run("Forgetting…", { method: "forget" })) ui.notice = "Synced data dropped: the next sync reads everything again.";
      render(true);
      return;
  }
}

document.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>("[data-action]");
  if (target === null) return;
  event.preventDefault();
  void act(target.dataset.action ?? "", target);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeSheet();
});

// A network picked in Config brings its genesis with it.
document.addEventListener("change", (event) => {
  const el = event.target as HTMLElement;

  if (el instanceof HTMLSelectElement && el.dataset.config === "network") {
    const genesis = document.getElementById("c-genesis") as HTMLInputElement | null;
    if (genesis !== null) genesis.value = NETWORKS[el.value]?.genesis ?? "";
  }
});

// The Dust balance grows with time: the view is asked again while a wallet is open and idle.
setInterval(() => {
  if (ui.state === undefined || ui.busy !== "" || document.hidden || ui.tab !== "wallet") return;
  void call({ method: "view" }).then((state) => {
    if (state !== undefined && ui.busy === "" && ui.tab === "wallet") {
      ui.state = state;
      render();
    }
  });
}, 5000);

// Coming back to the page after a minute or more: a sync, as when the page is opened.
document.addEventListener("visibilitychange", () => {
  if (document.hidden || ui.state === undefined || ui.busy !== "" || ui.state.view.following !== null) return;
  if (Date.now() - lastSync < 60_000) return;
  lastSync = Date.now();
  void run("Syncing…", { method: "sync" });
});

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
  /** Opens a sheet (`receive`, `send`) or closes it (`""`). */
  sheet: (which: "" | "receive" | "send") => {
    if (which === "") closeSheet();
    else {
      ui.sheet = which;
      ui.sendReview = "";
      renderBar(true);
    }
  },
  /** Shows a tab and, when asked, opens every row of the Wallet tab: for a picture of the page. */
  show: (tab: Tab, openRows = false) => {
    // Every row of the Wallet tab, and in Details one phase and one table, as examples of an open row.
    ui.open = openRows && ui.state !== undefined ? new Set(["dust", ...ui.state.view.shielded.coins.map((c) => c.type), `phase:${ui.state.reports.length - 1}:4`, "size:mod-dust/paths"]) : new Set();
    switchTab(tab, false);
    render(true);
  },
};
