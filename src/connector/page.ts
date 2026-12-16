/**
 * The connector page: the wallet as a dApp's page sees it, framed on the wallet's origin. It answers the shim's calls
 * (`./bridge.ts`, `./service.ts`) and draws the wallet's own screens in `#connector` when a call needs one: the words
 * field that opens the wallet, and the approvals. Opened outside a frame it only says what it is for.
 */

import "@fontsource/outfit/latin-300.css";
import "@fontsource/outfit/latin-400.css";
import "@fontsource/outfit/latin-500.css";
import "@fontsource/outfit/latin-600.css";

import { loadConfig, NETWORKS } from "../ui/config.js";
import type { PhaseCost } from "../net/meter.js";
import { startWalletWorker } from "../ui/worker-client.js";
import { ApprovalQueue, browserVisibility, type Shown } from "./approvals.js";
import { startBridge } from "./bridge.js";
import { connectorMethods } from "./methods.js";
import { type ConnectorConfig, ConnectorService } from "./service.js";
import { walletStatus } from "./status.js";
import { WorkerWallet } from "./worker-wallet.js";

const esc = (text: unknown): string => String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const EYE = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>`;

const root = document.getElementById("connector")!;

if (window.parent === window) {
  const main = document.createElement("main");
  const note = document.createElement("p");
  note.className = "hint";
  note.textContent = "This is the wallet's connector page: a dApp's page shows it in a frame. Open the wallet itself at /.";
  main.append(note);
  root.append(main);
} else {
  start();
}

function start(): void {
  const config = loadConfig();
  const network = document.getElementById("connector-network");
  if (network !== null) network.textContent = NETWORKS[config.network]?.label ?? config.network;
  // Config may hold a path of this page's own origin (the dev server's proxies): a dApp is given absolute URLs.
  const absolute = (text: string): string => (text === "" || URL.canParse(text) ? text : new URL(text, location.href).href);
  const connectorConfig = (): ConnectorConfig => ({ server: absolute(config.server.trim()), network: config.network, node: absolute(config.node.trim()) });

  const main = document.createElement("main");
  const screen = document.createElement("section");
  screen.className = "card";
  screen.hidden = true;
  main.append(screen);
  root.append(main);

  /** The words field, while `connect` waits for it. */
  let words: { problem: string; resolve: (secret: string | undefined) => void } | undefined;
  let shown: Shown | undefined;
  /** What `screen` holds now, so that a redraw keeps the words typed. */
  let drawn = "";
  /** The phases of the sync under way, as the worker reports them; emptied when no sync runs. */
  let phases: readonly PhaseCost[] = [];

  const draw = (): void => {
    if (shown !== undefined) {
      const { request, armed, behind } = shown;
      drawn = "approval";
      screen.hidden = false;
      screen.innerHTML = `<h2>${esc(request.title)}</h2>
        <p><span class="mono break">${esc(request.origin)}</span></p>
        ${request.lines.map((line) => `<p class="small break">${esc(line)}</p>`).join("")}
        ${behind > 0 ? `<p class="dim small">${behind} more waiting after this one.</p>` : ""}
        <div class="actions">
          <button class="primary" type="button" data-action="approve" ${armed ? "" : "disabled"}>Approve</button>
          <button type="button" data-action="refuse" ${armed ? "" : "disabled"}>Refuse</button>
        </div>
        <p class="dim small">Umbra web client on ${esc(location.host)}, ${esc(config.network)}. <button class="link small" type="button" data-action="logout">Log out</button></p>`;
      return;
    }
    if (words !== undefined) {
      const key = `words:${words.problem}`;
      if (drawn === key) return;
      const typed = (document.getElementById("secret") as HTMLTextAreaElement | null)?.value ?? "";
      drawn = key;
      screen.hidden = false;
      screen.innerHTML = `<h2>Open your wallet</h2>
        <p class="dim small">A page asks to connect to the Umbra web client. Type your wallet's words: they stay in this frame's memory, are never stored and never reach the page.</p>
        <label for="secret">Mnemonic (12 to 24 words)</label>
        <div class="secret-box">
          <textarea id="secret" class="secret" rows="3" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea>
          <button class="ghost small eye" type="button" data-action="words-eye" aria-label="Show the words" aria-pressed="false">${EYE}</button>
        </div>
        <div class="actions">
          <button class="primary" type="button" data-action="words-ok">OK</button>
          <button type="button" data-action="words-cancel">Cancel</button>
        </div>
        ${words.problem === "" ? "" : `<p class="bad">${esc(words.problem)}</p>`}
        <p class="dim small">Server ${esc(config.server)} on ${esc(config.network)}.</p>`;
      (document.getElementById("secret") as HTMLTextAreaElement).value = typed;
      document.getElementById("secret")?.focus();
      return;
    }
    const busy = walletStatus({ opening: wallet.opening, syncing: wallet.syncing, phases, dust: wallet.hasDust, failure: wallet.syncFailure, last: wallet.lastSync, dustChains: wallet.dustChains });
    if (drawn === `busy:${busy}`) return;
    drawn = `busy:${busy}`;
    screen.hidden = busy === "";
    screen.innerHTML = busy === "" ? "" : `<p class="small" id="wallet-status">${esc(busy)}</p>`;
  };

  const wallet = new WorkerWallet({
    start: () =>
      startWalletWorker((event) => {
        if (event.event !== "phases") return;
        phases = event.phases;
        draw();
      }),
    config: () => config,
    askWords: (problem) =>
      new Promise((resolve) => {
        words = { problem, resolve };
        draw();
      }),
    onChange: () => {
      if (!wallet.syncing) phases = [];
      draw();
    },
  });

  const approvals = new ApprovalQueue({
    present: (next) => {
      shown = next;
      draw();
    },
    visibility: browserVisibility(screen),
  });

  const service = new ConnectorService({ wallet, approvals, config: connectorConfig });
  const bridge = startBridge({ window, methods: connectorMethods(service) });

  const takeWords = (secret: string | undefined): void => {
    const waiting = words;
    words = undefined;
    drawn = "";
    const field = document.getElementById("secret") as HTMLTextAreaElement | null;
    // The field is emptied as soon as the words are taken.
    if (field !== null) field.value = "";
    waiting?.resolve(secret);
    draw();
  };

  screen.addEventListener("click", (event) => {
    const target = (event.target as Element).closest<HTMLElement>("[data-action]");
    switch (target?.dataset.action) {
      case "approve":
        shown?.decide(true);
        break;
      case "refuse":
        shown?.decide(false);
        break;
      case "words-ok": {
        const secret = (document.getElementById("secret") as HTMLTextAreaElement | null)?.value ?? "";
        if (secret.trim() === "") {
          if (words !== undefined) words.problem = "Type your wallet's words.";
          drawn = "";
          draw();
          return;
        }
        takeWords(secret);
        break;
      }
      case "words-cancel":
        takeWords(undefined);
        break;
      case "words-eye": {
        const field = document.getElementById("secret");
        const hidden = !(field?.classList.toggle("shown") ?? false);
        target.setAttribute("aria-label", hidden ? "Show the words" : "Hide the words");
        target.setAttribute("aria-pressed", String(!hidden));
        break;
      }
      case "logout":
        // Calls waiting fail Disconnected first, and the dApp's page is told, before the wallet's worker ends.
        service.disconnect("the wallet was logged out");
        bridge.notify("disconnected");
        void wallet.logout();
        break;
    }
  });
}
