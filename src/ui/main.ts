/**
 * The page: a Wallet tab (add a key, the balances, the coins, the Dust, the addresses, the last sync) and a Details
 * tab (every phase of every sync with its requests, calls, bytes and time, and the requests the server received).
 * The wallet itself runs in a Web Worker (`../worker.ts`); the page holds no key.
 */

import type { PhaseCost } from "../net/meter.js";
import type { Padding } from "../pir/reader.js";
import type { ChainView, CoinView, SyncReport } from "../wallet.js";
import type { Reply, Request, State } from "../worker.js";

/** The shielded test tokens of Preprod the page names; any other token type is shown by its first bytes, in base units. */
const TOKENS: Record<string, { symbol: string; decimals: number }> = {
  "087d1d5d35316e7e25a1b069ac302742547d784f46410deb4d20266fd3ea9f1f": { symbol: "twETH", decimals: 18 },
  a5c902be8fff1a0c3f10a926b24c3eaa8a93215535915b5af47d2c6a59febab5: { symbol: "twUSDC", decimals: 6 },
  ccfdc19774aea0e419bc53a6e65e0d13792e858dde64c7383ca4586aebb96975: { symbol: "pssUSD", decimals: 6 },
};
const PREPROD_GENESIS = "df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b";

const worker = new Worker(new URL("../worker.ts", import.meta.url), { type: "module" });
/** When the last sync ended, for the sync made on coming back to the page. */
let lastSync = 0;
let nextId = 1;
const waiting = new Map<number, { resolve: (state: State | undefined) => void; reject: (error: Error) => void }>();

const ui = {
  tab: "wallet" as "wallet" | "details",
  state: undefined as State | undefined,
  busy: "" as string,
  phases: [] as readonly PhaseCost[],
  error: "" as string,
  following: false,
  form: { server: `${location.origin}/umbra`, startDate: "", persist: true, genesis: PREPROD_GENESIS, every: "10", scanner: "auto" as "auto" | "cpu" | "webgpu", padding: "pow2" as Padding },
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

async function run(what: string, request: Request): Promise<void> {
  ui.busy = what;
  ui.error = "";
  ui.phases = [];
  render();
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
    render();
  }
}

const esc = (text: unknown): string =>
  String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function units(value: string, decimals: number): string {
  if (decimals === 0) return BigInt(value).toLocaleString("en-US");
  const digits = value.padStart(decimals + 1, "0");
  const whole = BigInt(digits.slice(0, -decimals)).toLocaleString("en-US");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return fraction === "" ? whole : `${whole}.${fraction.slice(0, 8)}`;
}

const tokenOf = (type: string): { symbol: string; decimals: number } => TOKENS[type] ?? { symbol: `${type.slice(0, 8)}…`, decimals: 0 };
const bytes = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} kB` : `${n} B`);
const ms = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${n.toFixed(0)} ms`);

function phasesTable(phases: readonly PhaseCost[], totals?: SyncReport["totals"]): string {
  const row = (name: string, p: Omit<PhaseCost, "phase" | "note">, note: string, cls = ""): string =>
    `<tr class="${cls}"><td>${esc(name)}</td><td class="num">${p.requests}</td><td class="num">${p.calls}</td><td class="num">${bytes(p.bytesUp)}</td>` +
    `<td class="num">${bytes(p.bytesDown)}</td><td class="num">${ms(p.ms)}</td><td class="num">${ms(p.networkMs)}</td><td class="note small dim">${esc(note)}</td></tr>`;
  return (
    `<table><thead><tr><th>Phase</th><th class="num">Requests</th><th class="num">PIR calls</th><th class="num">Up</th><th class="num">Down</th>` +
    `<th class="num">Time</th><th class="num">of it network</th><th>What it did</th></tr></thead><tbody>` +
    phases.map((p) => row(p.phase, p, p.note ?? "")).join("") +
    (totals === undefined ? "" : row("Total", totals, "", "total")) +
    `</tbody></table>`
  );
}

function addKeyCard(): string {
  const f = ui.form;
  return `<section class="card">
    <h2>No wallet open</h2>
    <p class="dim small">Add your key and the page finds your shielded coins and your Dust. It downloads the same public files as every other wallet,
    scans them here, and reads its own records by private information retrieval: the server sees which tables are read and when, never which records.
    The mnemonic stays in this tab's memory and is never stored or sent.</p>
    <label for="server">Server (base URL)</label>
    <input id="server" value="${esc(f.server)}" spellcheck="false" />
    <label for="secret">Mnemonic (12 to 24 words), or a 32-byte Zswap seed in hex</label>
    <textarea id="secret" class="secret" rows="3" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea>
    <div class="grid2">
      <div><label for="start">Wallet's start date (optional; empty reads every file from its start)</label><input id="start" type="date" value="${esc(f.startDate)}" /></div>
      <div><label for="genesis">Genesis expected (Preprod's by default; empty takes the server's)</label><input id="genesis" class="mono" value="${esc(f.genesis)}" spellcheck="false" /></div>
    </div>
    <label for="scanner">Scan of the commitments file</label>
    <select id="scanner"><option value="auto" ${f.scanner === "auto" ? "selected" : ""}>WebGPU where the browser has it, the CPU's threads otherwise</option>
      <option value="webgpu" ${f.scanner === "webgpu" ? "selected" : ""}>WebGPU only</option><option value="cpu" ${f.scanner === "cpu" ? "selected" : ""}>The CPU's threads only</option></select>
    <label for="padding">Padding of the PIR calls: the requests sent to a table of which the wallet reads n rows</label>
    <select id="padding">
      ${(
        [
          ["full", "Full: always 32. The server learns nothing from sizes"],
          ["pad8", "8 when n is 8 or fewer, 32 otherwise. The server learns only whether n is 8 or fewer"],
          ["pad4", "4, 16 or 32. The server learns only which of the three"],
          ["pow2", "The next power of two, at least 1. The server learns n to within a power of two, and cannot tell 0 from 1"],
          ["none", "No padding, and no call with nothing to read. The server learns the exact counts and which tables had nothing"],
        ] as const
      )
        .map(([value, text]) => `<option value="${value}" ${f.padding === value ? "selected" : ""}>${esc(text)}</option>`)
        .join("")}
    </select>
    <label class="row"><input id="persist" type="checkbox" style="width:auto" ${f.persist ? "checked" : ""} /> Keep what is synced in this browser (never the key), so the next sync reads only what is new</label>
    <div class="row" style="margin-top:12px"><button id="add" class="primary" type="button" ${ui.busy ? "disabled" : ""}>Add key and sync</button>
    <span class="dim small">${esc(ui.busy)}</span></div>
    ${ui.error ? `<p class="bad">${esc(ui.error)}</p>` : ""}
  </section>`;
}

function coinRow(c: CoinView): string {
  const t = tokenOf(c.type);
  const where = c.spent ? (c.spentHeight === undefined ? "spent" : `spent at ${c.spentHeight.toLocaleString("en-US")}, tx ${c.spentTransaction}`) : "unspent";
  const path = c.spent ? "" : c.pathHeight === undefined ? "group not read yet" : `to the root of ${c.pathHeight.toLocaleString("en-US")}${c.groupReadFull ? " (group full: no call again)" : " (group still filling)"}`;
  return `<tr class="${c.spent ? "spent" : ""}"><td class="num">${c.position.toLocaleString("en-US")}</td><td class="amount num">${units(c.value, t.decimals)}</td><td>${esc(t.symbol)}</td>
    <td>${where}</td><td class="small">${esc(path)}</td><td class="mono">${esc(c.commitment.slice(0, 16))}…</td></tr>`;
}

function chainRow(c: ChainView): string {
  return `<tr><td class="num">${c.index.toLocaleString("en-US")}</td><td class="num">${units(c.nightValue, 6)}</td><td>${c.nightSpentTime === null ? "unspent" : `spent ${new Date(Number(c.nightSpentTime) * 1000).toISOString().slice(0, 19)}Z`}</td>
    <td class="num">${c.firstPosition.toLocaleString("en-US")}</td><td class="num">${c.position.toLocaleString("en-US")}</td><td class="num">${c.steps}</td><td>${esc(c.status)}</td>
    <td class="num">${units(c.value, 15)}</td><td class="small">${c.commitmentPathHeight ?? "–"} / ${c.generationPathHeight ?? "–"}</td></tr>`;
}

function walletTab(): string {
  const s = ui.state;
  if (s === undefined) return addKeyCard();
  const v = s.view;
  const last = s.reports.at(-1);
  const balances = v.shielded.balances.length === 0
    ? `<div><div class="big">0</div><div class="dim small">No unspent coins${v.shielded.height === null ? " yet" : ""}.</div></div>`
    : v.shielded.balances
        .map((b) => {
          const t = tokenOf(b.type);
          const n = v.shielded.coins.filter((c) => !c.spent && c.type === b.type).length;
          return `<div><div class="big">${units(b.value, t.decimals)} <span class="small">${esc(t.symbol)}</span></div><div class="dim small">${n} coin${n === 1 ? "" : "s"}</div></div>`;
        })
        .join("");
  const running = ui.busy !== "";
  const live = running && ui.phases.length > 0 ? ui.phases : (last?.phases ?? []);
  const follow = v.following;
  return `
  <section class="card">
    <div class="row" style="justify-content:space-between">
      <div><h2>Shielded balance</h2><div class="balances">${balances}</div></div>
      ${v.dust === null ? "" : `<div><h2>Dust</h2><div class="big">${units(v.dust.balance, 15)} <span class="small">DUST</span></div><div class="dim small">${v.dust.chains.length} chain${v.dust.chains.length === 1 ? "" : "s"}, valued at ${esc(v.dust.at.slice(11, 19))} UTC</div></div>`}
    </div>
    <p class="small dim">Shielded synced to height ${v.shielded.height?.toLocaleString("en-US") ?? "–"} (${esc(v.shielded.blockTime ?? "–")})${
      v.dust === null ? "" : `; Dust to height ${v.dust.height?.toLocaleString("en-US") ?? "–"}, era from ${v.dust.eraFirstHeight?.toLocaleString("en-US") ?? "–"}`
    }. ${v.shielded.pending + (v.dust?.pending ?? 0)} candidate${v.shielded.pending + (v.dust?.pending ?? 0) === 1 ? "" : "s"} waiting for the next sync's call.</p>
    <div class="row">
      <button id="sync" class="primary" type="button" ${running ? "disabled" : ""}>Sync now</button>
      <button id="history" type="button" ${running || !v.shielded.coins.some((c) => c.spent && c.spentHeight === undefined) ? "disabled" : ""} title="Reads the nullifier table: shows the server that this wallet holds a spent coin">Read where coins were spent</button>
      <button id="follow" type="button" ${running ? "disabled" : ""}>${ui.following ? "Stop following" : "Follow new heights"}</button>
      <label class="row small" style="margin:0">sync every <input id="every" value="${esc(ui.form.every)}" style="width:52px" /> heights</label>
      <button id="remove" class="danger" type="button" ${running ? "disabled" : ""}>Remove key</button>
      <button id="forget" class="danger" type="button" ${running ? "disabled" : ""}>Forget synced data</button>
      <span class="dim small">${esc(ui.busy)}</span>
    </div>
    ${follow === null ? "" : `<p class="small ${follow.connected ? "good" : "dim"}">Topics ${follow.connected ? "connected" : "not connected"}: files at shielded ${follow.shieldedHeight ?? "–"}, Dust ${follow.dustHeight ?? "–"}; ${follow.frames} frames, ${follow.gaps} gaps.</p>`}
    ${ui.error ? `<p class="bad">${esc(ui.error)}</p>` : ""}
  </section>
  <section class="card">
    <h2>${running ? "Syncing…" : last === undefined ? "Not synced" : `Last sync: ${esc(last.kind)}, ${ms(last.totals.ms)}`}</h2>
    ${live.length === 0 ? `<p class="dim small">Nothing yet.</p>` : phasesTable(live, running ? undefined : last?.totals)}
  </section>
  <section class="card">
    <h2>Coins</h2>
    ${v.shielded.coins.length === 0 ? `<p class="dim small">None found.</p>` : `<table><thead><tr><th class="num">Position</th><th class="num">Amount</th><th>Token</th><th>State</th><th>Path</th><th>Commitment</th></tr></thead><tbody>${v.shielded.coins.map(coinRow).join("")}</tbody></table>`}
  </section>
  ${v.dust === null ? "" : `<section class="card">
    <h2>Dust chains</h2>
    ${v.dust.chains.length === 0 ? `<p class="dim small">None found.</p>` : `<table><thead><tr><th class="num">First coin</th><th class="num">Night</th><th>Night</th><th class="num">First position</th><th class="num">Now at</th><th class="num">Spends</th><th>Check</th><th class="num">Worth, DUST</th><th>Paths (commitment / generation)</th></tr></thead><tbody>${v.dust.chains.map(chainRow).join("")}</tbody></table>`}
  </section>`}
  <section class="card">
    <h2>Addresses</h2>
    <label>Shielded</label><div class="row"><div class="mono break" style="flex:1">${esc(v.addresses.shielded)}</div><button type="button" class="copy" data-copy="${esc(v.addresses.shielded)}">Copy</button></div>
    ${v.addresses.dust === null ? "" : `<label>Dust</label><div class="row"><div class="mono break" style="flex:1">${esc(v.addresses.dust)}</div><button type="button" class="copy" data-copy="${esc(v.addresses.dust)}">Copy</button></div>`}
    <p class="small dim">Server ${esc(v.server)}; genesis ${esc(v.genesis ?? "–")}; scan on ${esc(s.scanner)}.</p>
  </section>
  ${last === undefined ? "" : `<section class="card"><h2>What the server received</h2>
    <p class="small">${last.totals.requests} requests in the last sync: ${bytes(last.totals.bytesUp)} up, ${bytes(last.totals.bytesDown)} down, of which ${last.totals.calls} PIR call${last.totals.calls === 1 ? "" : "s"}.</p>
    <p class="small dim">The files and masks are the same for every wallet, read by ranges that follow from the manifests alone. Each call carries encrypted requests the server cannot read. The wallet's own are padded with dummies by the policy chosen when the key was added (${esc(ui.form.padding)}): the server sees how many requests each table got, never which rows.</p></section>`}`;
}

function detailsTab(): string {
  const s = ui.state;
  if (s === undefined || s.reports.length === 0) return `<section class="card"><p class="dim">No sync yet.</p></section>`;
  const p = s.view.parameters;
  return (
    [...s.reports]
      .reverse()
      .map(
        (r, i) => `<section class="card">
      <h2>${esc(r.kind)} sync, ${esc(r.startedAt)}${r.error === undefined ? "" : ` <span class="bad">failed: ${esc(r.error)}</span>`}</h2>
      <p class="small dim">Scan on ${esc(r.scanner)}.${r.shielded === undefined ? "" : ` Shielded height ${r.shielded.height}: ${r.shielded.entries.toLocaleString("en-US")} outputs, ${r.shielded.newEntries.toLocaleString("en-US")} new; ${r.shielded.settled} coins settled.`}${
        r.dust === undefined ? "" : ` Dust height ${r.dust.height}: ${r.dust.firstCoins.toLocaleString("en-US")} first coins, ${r.dust.spends.toLocaleString("en-US")} spends, ${r.dust.leaves.toLocaleString("en-US")} leaves; ${r.dust.newChains} new chains, ${r.dust.moved} moved.`
      }</p>
      ${phasesTable(r.phases, r.totals)}
      ${r.log.length === 0 ? "" : `<p class="small">${r.log.map(esc).join("<br>")}</p>`}
      <details ${i === 0 ? "" : ""}><summary class="small">The ${r.requests.length} requests the server received</summary>
      <table><thead><tr><th>Phase</th><th>Request</th><th class="num">Status</th><th class="num">Up</th><th class="num">Down</th><th class="num">Time</th></tr></thead><tbody>${r.requests
        .map((q) => `<tr><td class="small">${esc(q.phase)}</td><td class="mono">${esc(q.method)} /${esc(q.path)}</td><td class="num">${q.status}</td><td class="num">${bytes(q.bytesUp)}</td><td class="num">${bytes(q.bytesDown)}</td><td class="num">${ms(q.ms)}</td></tr>`)
        .join("")}</tbody></table></details>
    </section>`,
      )
      .join("") +
    `<section class="card"><h2>The scan on this device</h2>
      <p class="small dim">Times the test of the commitments file held, repeated to 75,000, 250,000 and 1,000,000 entries, with this wallet's key. Nothing is sent. The CPU's threads are timed up to 100,000 entries.</p>
      <div class="row"><button id="measure" type="button" ${ui.busy ? "disabled" : ""}>Measure the scan</button><span class="dim small">${esc(ui.busy)}</span></div>
      ${s.scanMeasurements.length === 0 ? "" : `<table><thead><tr><th>Scanner</th><th class="num">Entries</th><th class="num">Time</th><th class="num">Per entry</th><th class="num">Matches</th></tr></thead><tbody>${s.scanMeasurements
        .map((m) => `<tr><td>${esc(m.scanner)}</td><td class="num">${m.entries.toLocaleString("en-US")}</td><td class="num">${ms(m.ms)}</td><td class="num">${m.microsecondsPerEntry.toFixed(2)} µs</td><td class="num">${m.matches}</td></tr>`)
        .join("")}</tbody></table>`}
    </section>` +
    (p === null
      ? ""
      : `<section class="card"><h2>Ledger parameters of the last sync</h2><p class="small mono">height ${esc(p.height)}; shieldedRootTtl ${esc(p.shieldedRootTtl)} s; globalTtl ${esc(p.globalTtl)} s; dust ${esc(JSON.stringify(p.dust))}; feePrices ${esc(JSON.stringify(p.feePrices))}</p></section>`)
  );
}

function render(): void {
  const app = document.getElementById("app")!;
  // The form's fields keep what was typed across renders.
  const field = (id: string): HTMLInputElement | null => document.getElementById(id) as HTMLInputElement | null;
  const secret = field("secret")?.value;
  for (const [id, key] of [["server", "server"], ["start", "startDate"], ["genesis", "genesis"], ["every", "every"]] as const) {
    const el = field(id);
    if (el !== null) ui.form[key] = el.value;
  }
  const chosen = document.getElementById("scanner") as HTMLSelectElement | null;
  if (chosen !== null) ui.form.scanner = chosen.value as "auto" | "cpu" | "webgpu";
  const pad = document.getElementById("padding") as HTMLSelectElement | null;
  if (pad !== null) ui.form.padding = pad.value as Padding;
  const persist = field("persist");
  if (persist !== null) ui.form.persist = persist.checked;
  app.innerHTML = ui.tab === "wallet" ? walletTab() : detailsTab();
  if (secret !== undefined && field("secret") !== null) field("secret")!.value = secret;
  document.getElementById("tab-wallet")!.classList.toggle("active", ui.tab === "wallet");
  document.getElementById("tab-details")!.classList.toggle("active", ui.tab === "details");
  document.title = ui.busy ? `${ui.busy} · wallet` : ui.error ? "error · wallet" : ui.state?.synced ? "synced · wallet" : "Umbra private sync wallet";

  document.getElementById("add")?.addEventListener("click", () => void addKey());
  document.getElementById("sync")?.addEventListener("click", () => void run("Syncing…", { method: "sync" }));
  document.getElementById("history")?.addEventListener("click", () => void run("Reading where coins were spent…", { method: "history" }));
  document.getElementById("follow")?.addEventListener("click", () => {
    ui.following = !ui.following;
    const every = Math.max(1, Number(field("every")?.value ?? ui.form.every) || 10);
    void run("", ui.following ? { method: "follow", everyHeights: every } : { method: "unfollow" });
  });
  document.getElementById("remove")?.addEventListener("click", () => {
    ui.following = false;
    void call({ method: "close" }).then(() => {
      ui.state = undefined;
      render();
    });
  });
  document.getElementById("forget")?.addEventListener("click", () => void run("Forgetting…", { method: "forget" }));
  document.getElementById("measure")?.addEventListener("click", () => void run("Measuring the scan…", { method: "measure-scan" }));
  for (const button of document.querySelectorAll<HTMLButtonElement>("button.copy")) {
    button.addEventListener("click", () => void navigator.clipboard?.writeText(button.dataset.copy ?? ""));
  }
}

async function addKey(): Promise<void> {
  const field = (id: string): HTMLInputElement => document.getElementById(id) as HTMLInputElement;
  const secret = field("secret").value;
  const server = field("server").value.trim();
  const startDate = field("start").value;
  const genesis = field("genesis").value.trim();
  const scanner = (document.getElementById("scanner") as HTMLSelectElement).value as "auto" | "cpu" | "webgpu";
  const padding = (document.getElementById("padding") as HTMLSelectElement).value as Padding;
  ui.form = { ...ui.form, server, startDate, genesis, persist: field("persist").checked, scanner, padding };
  // The field is emptied as soon as the worker has the words.
  field("secret").value = "";
  await run("Deriving the keys…", {
    method: "open",
    server,
    secret,
    persist: ui.form.persist,
    scanner,
    options: {
      ...(genesis === "" ? {} : { expectedGenesis: genesis }),
      ...(startDate === "" ? {} : { startDate: Math.floor(Date.parse(`${startDate}T00:00:00Z`) / 1000) }),
      padding,
      maxCalls: 4,
    },
  });
  if (ui.state !== undefined && ui.error === "") await run("Syncing…", { method: "sync" });
}

document.getElementById("tab-wallet")!.addEventListener("click", () => {
  ui.tab = "wallet";
  render();
});
document.getElementById("tab-details")!.addEventListener("click", () => {
  ui.tab = "details";
  render();
});

// The Dust balance grows with time: the view is asked again while a wallet is open and idle.
setInterval(() => {
  if (ui.state === undefined || ui.busy !== "" || document.hidden || ui.tab !== "wallet") return;
  const active = document.activeElement?.tagName;
  if (active === "INPUT" || active === "TEXTAREA") return;
  void call({ method: "view" }).then((state) => {
    if (state !== undefined && ui.busy === "") {
      ui.state = state;
      render();
    }
  });
}, 5000);

// Coming back to the page after a minute or more: a sync, as when the page is opened.
document.addEventListener("visibilitychange", () => {
  if (document.hidden || ui.state === undefined || ui.busy !== "" || ui.following) return;
  if (Date.now() - lastSync < 60_000) return;
  lastSync = Date.now();
  void run("Syncing…", { method: "sync" });
});

render();

// For automated runs: the page's state, without any key (the worker never returns one).
(window as unknown as { __wallet: unknown }).__wallet = {
  state: () => ui.state,
  measureScan: async () => {
    await run("Measuring the scan…", { method: "measure-scan" });
    return ui.error === "" ? "ok" : ui.error;
  },
  busy: () => ui.busy,
  error: () => ui.error,
  /** Opens a wallet from a secret handed in memory by a test and syncs it. */
  open: async (server: string, secret: string, options: Record<string, unknown> = {}, persist = false, scanner: "auto" | "cpu" | "webgpu" = "auto") => {
    await run("Deriving the keys…", { method: "open", server, secret, persist, scanner, options: { expectedGenesis: PREPROD_GENESIS, maxCalls: 4, ...options } });
    if (ui.state !== undefined && ui.error === "") await run("Syncing…", { method: "sync" });
    return ui.error === "" ? "ok" : ui.error;
  },
  sync: async () => {
    await run("Syncing…", { method: "sync" });
    return ui.error === "" ? "ok" : ui.error;
  },
};
