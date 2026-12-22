/**
 * The wallet as the connector page shows it while no words field or approval is on its screen: what it holds, and the
 * addresses that receive. The frame is hidden then unless the dApp's page keeps it on screen; this is for whoever
 * looks into it, for example to give a faucet the wallet's address.
 */

import { DUST_DECIMALS, tokenOf, units, unshieldedTokenOf } from "../ui/tokens.js";
import type { TransferStep } from "../send/transfer.js";
import type { WalletView } from "../wallet.js";

const esc = (text: unknown): string => String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const plural = (n: number, one: string): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : `${one}s`}`;

const row = (symbol: string, note: string, amount: string): string =>
  `<div class="home-row"><span class="row-main"><span class="symbol">${esc(symbol)}</span><span class="small dim">${esc(note)}</span></span><span class="amount-big">${esc(amount)}</span></div>`;

const address = (name: string, what: string, text: string | null): string =>
  text === null
    ? ""
    : `<div class="home-address">
        <div class="overline">${esc(name)}</div>
        <p class="small dim">${esc(what)}</p>
        <div class="mono break address-text">${esc(text)}</div>
        <div class="actions"><button class="small" type="button" data-action="copy" data-copy="${esc(text)}">Copy</button></div>
      </div>`;

/** A registration of Night for Dust as the page follows it: under way or not, its steps, and why the last one ended early. */
export interface RegistrationShown {
  readonly running: boolean;
  readonly steps: readonly TransferStep[];
  readonly problem: string;
}

const STEP_MARK: Record<TransferStep["state"], string> = { waiting: "·", running: "…", done: "✓", failed: "✕", cancelled: "–" };

/**
 * What goes under the Night balance when the wallet holds Night that generates no Dust: the button that registers it,
 * the registration's steps while one runs, and its outcome after. Nothing when all the wallet's Night generates Dust
 * and no registration was made here.
 */
function registerUnderNight(view: WalletView, shown: RegistrationShown): string {
  const idle = view.idleNight;
  if (idle === null) return "";
  const last = view.send.sent.findLast((t) => t.registration === true);
  const sent = last !== undefined && last.status !== "refused" && last.error === undefined && last.settled === undefined ? last : undefined;
  const steps =
    shown.steps.length === 0
      ? ""
      : `<ul class="home-steps small">${shown.steps.map((s) => `<li data-state="${esc(s.state)}"><span class="step-mark">${STEP_MARK[s.state]}</span> ${esc(s.step)}${s.note === "" ? "" : `<span class="dim">: ${esc(s.note)}</span>`}</li>`).join("")}</ul>`;
  const problem = shown.problem === "" ? "" : `<p class="bad small" id="register-problem">${esc(shown.problem)}</p>`;
  if (idle.outputs === 0 && !shown.running && shown.problem === "") {
    // Nothing to register now: what the last registration did, until a sync sees its Night spent, and whether a sync is due.
    const waiting = idle.later === 0 ? "" : `<p class="small dim" id="register-later">${plural(idle.later, "Night output")} just arrived. Whether ${idle.later === 1 ? "it generates" : "they generate"} Dust shows in a moment, or after "Sync now".</p>`;
    const where = sent === undefined ? "" : sent.status === "finalized" ? `finalized at height ${sent.finalized!.height.toLocaleString("en-US")}` : sent.status === "in block" ? `in block ${sent.inBlock!.height.toLocaleString("en-US")}` : "waiting for a block";
    const done = sent === undefined ? "" : `<p class="small" id="register-done">Registration sent, ${esc(where)}. Its Dust shows after the next sync.</p>`;
    return waiting === "" && done === "" ? "" : `<div class="home-register" id="home-register">${done}${waiting}${steps}</div>`;
  }
  const night = unshieldedTokenOf("0".repeat(64));
  const ask =
    idle.outputs === 0
      ? ""
      : `<p class="small">${esc(units(idle.value, night.decimals))} NIGHT in ${plural(idle.outputs, "output")} generates no Dust, so this wallet cannot pay a fee with it.</p>`;
  return `<div class="home-register" id="home-register">
      ${ask}
      ${steps}
      ${problem}
      <div class="actions"><button class="primary small" type="button" data-action="register-night" ${shown.running || idle.outputs === 0 ? "disabled" : ""}>${shown.running ? "Registering…" : "Register for Dust"}</button></div>
    </div>`;
}

/** The wallet's balances and its addresses, as the cards of the connector page's screen. */
export function walletHome(view: WalletView, registration: RegistrationShown = { running: false, steps: [], problem: "" }): string {
  const dust =
    view.dust === null
      ? row("DUST", "No Dust key: this wallet cannot pay a fee", "–")
      : view.served.dust === false
        ? row("DUST", "This server does not serve Dust", "–")
        : row("DUST", view.dust.chains.length === 0 ? "None yet: Dust comes from registered Night" : plural(view.dust.chains.length, "chain"), units(view.dust.balance, DUST_DECIMALS));

  const u = view.unshielded;
  const register = registerUnderNight(view, registration);
  const night = "0".repeat(64);
  const unshielded =
    u === null
      ? ""
      : u.served === false
        ? row("Unshielded", "This server does not serve unshielded tokens", "–")
        : u.balances.length === 0
          ? row("NIGHT", u.height === null ? "Not read yet" : "No unshielded output", "0") + register
          : u.balances
              .map((balance) => {
                const token = unshieldedTokenOf(balance.type);
                // What there is to say of registering Night for Dust goes right under the Night balance.
                return row(token.symbol, plural(u.outputs.filter((o) => o.type === balance.type && !o.spent).length, "output"), units(balance.value, token.decimals)) + (balance.type === night ? register : "");
              })
              .join("") + (u.balances.some((balance) => balance.type === night) ? "" : register);

  const shielded =
    view.served.shielded === false
      ? row("Shielded", "This server does not serve shielded tokens", "–")
      : view.shielded.balances.length === 0
        ? `<p class="dim small home-none">No shielded coin${view.shielded.height === null ? " yet" : ""}.</p>`
        : view.shielded.balances
            .map((balance) => {
              const token = tokenOf(balance.type);
              return row(token.symbol, plural(view.shielded.coins.filter((c) => c.type === balance.type && !c.spent).length, "coin"), units(balance.value, token.decimals));
            })
            .join("");

  const a = view.addresses;
  return `<section class="card" id="home-balances">
      <h2>Balances</h2>
      <div class="home-rows">${dust}${unshielded}${shielded}</div>
      <div class="actions"><button class="small" type="button" data-action="home-sync">Sync now</button></div>
    </section>
    <section class="card" id="home-receive">
      <h2>Receive</h2>
      <p class="small dim">Each kind of asset has an address of its own. Give the sender, or a faucet, the one for what is sent.</p>
      ${address("Unshielded", "Night and other unshielded tokens.", a.unshielded)}
      ${address("Shielded", "Shielded tokens.", a.shielded)}
      ${address("Dust", "The address Night is registered to, for the Dust it generates.", a.dust)}
    </section>`;
}
