/**
 * A sync without a browser, for tests and measurements:
 *
 *   node --env-file=<file with the mnemonic> --import tsx scripts/headless-sync.ts [--server URL] [--env NAME]
 *        [--syncs N] [--history] [--out FILE] [--genesis HEX|any] [--start-date YYYY-MM-DD] [--calls N]
 *        [--padding full|pad8|pad4|pow2|none] (pow2 by default; --short is none) [--follow SECONDS [--every N]]
 *
 * The mnemonic is read from the environment variable `--env` names (PSS_MNEMONIC_A by default) and handed to the
 * wallet in memory: it is never printed or written. The wallet's storage is in memory, so each run starts from
 * nothing; `--syncs 2` shows a first sync and an incremental one. `--out` writes the wallet's view and each sync's
 * costs as JSON (coins, balances, chains: nothing secret).
 *
 * `--follow SECONDS` then follows the topics for that long, as the page does: in step the wallet sends nothing; out of
 * step it puts its files in step with one manifest; while the socket is down it reads the files' tails about every
 * 10 seconds. No sync runs on its own unless `--every N` (above 0) asks for one every N heights. A sync after it, as
 * a user's Sync now, confirms what the scan showed as incoming.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";

import type { PhaseCost } from "../src/net/meter.js";
import { PADDINGS, type Padding } from "../src/pir/reader.js";
import { nodePlatform } from "../src/platform/node.js";
import { PREPROD_GENESIS, type SyncReport, Wallet } from "../src/wallet.js";

const { values } = parseArgs({
  options: {
    server: { type: "string", default: "http://127.0.0.1:10540" },
    env: { type: "string", default: "PSS_MNEMONIC_A" },
    syncs: { type: "string", default: "1" },
    wait: { type: "string", default: "0" },
    history: { type: "boolean", default: false },
    out: { type: "string" },
    genesis: { type: "string", default: PREPROD_GENESIS },
    "start-date": { type: "string" },
    short: { type: "boolean", default: false },
    padding: { type: "string" },
    calls: { type: "string", default: "4" },
    "no-dust": { type: "boolean", default: false },
    follow: { type: "string", default: "0" },
    every: { type: "string", default: "0" },
  },
});

if (values.padding !== undefined && !PADDINGS.includes(values.padding as Padding)) {
  process.stderr.write(`--padding is one of ${PADDINGS.join(", ")}\n`);
  process.exit(2);
}
const secret = process.env[values.env];
if (secret === undefined || secret.trim() === "") {
  process.stderr.write(`the environment variable ${values.env} holds no mnemonic\n`);
  process.exit(2);
}

const kb = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} MB` : `${(n / 1e3).toFixed(1)} kB`);

export function printReport(report: SyncReport): void {
  const out = process.stdout;
  out.write(`\n${report.kind} sync at ${report.startedAt} (scan: ${report.scanner})${report.error === undefined ? "" : `  FAILED: ${report.error}`}\n`);
  out.write(`${"phase".padEnd(28)}${"requests".padStart(9)}${"calls".padStart(6)}${"up".padStart(11)}${"down".padStart(11)}${"time".padStart(10)}${"network".padStart(10)}  note\n`);
  const row = (name: string, p: Omit<PhaseCost, "phase" | "note" | "at">, note = ""): void => {
    out.write(`${name.padEnd(28)}${String(p.requests).padStart(9)}${String(p.calls).padStart(6)}${kb(p.bytesUp).padStart(11)}${kb(p.bytesDown).padStart(11)}${`${p.ms.toFixed(0)} ms`.padStart(10)}${`${p.networkMs.toFixed(0)} ms`.padStart(10)}  ${note}\n`);
  };
  for (const p of report.phases) row(p.phase, p, p.note);
  row("total", report.totals);
  for (const line of report.log) out.write(`  log: ${line}\n`);
}

const platform = await nodePlatform();
const startDate = values["start-date"] === undefined ? undefined : Math.floor(Date.parse(`${values["start-date"]}T00:00:00Z`) / 1000);
const wallet = await Wallet.open(platform, values.server, secret, {
  ...(values.genesis === "any" ? {} : { expectedGenesis: values.genesis }),
  ...(startDate === undefined ? {} : { startDate }),
  ...(values.padding !== undefined ? { padding: values.padding as Padding } : values.short ? { padding: "none" as Padding } : {}),
  maxCalls: Number(values.calls),
  dust: !values["no-dust"],
});

const reports: SyncReport[] = [];
let failed = false;
for (let i = 0; i < Number(values.syncs); i++) {
  if (i > 0 && Number(values.wait) > 0) await new Promise((resolve) => setTimeout(resolve, Number(values.wait) * 1000));
  const report = await wallet.sync();
  reports.push(report);
  printReport(report);
  failed ||= report.error !== undefined;
}
if (values.history && !failed) {
  const report = await wallet.readSpendPlaces();
  reports.push(report);
  printReport(report);
  failed ||= report.error !== undefined;
}

// Following the topics for a while: a message of the next height is appended to the files held and scanned, and
// nothing is sent; tail reads while the socket is down, one manifest to put the files in step. The sync after it, as a
// user's, checks the files held against the ETags, the bytes the topic brought included, and confirms the incoming.
if (Number(values.follow) > 0 && !failed) {
  const before = wallet.reports.length;
  wallet.follow(Number(values.every), () => undefined);
  await new Promise((resolve) => setTimeout(resolve, Number(values.follow) * 1000));
  const status = wallet.view().following;
  const socket = wallet.view().socket;
  const incoming = { shielded: wallet.view().shielded.pending, dust: wallet.view().dust?.pending ?? 0 };
  wallet.stopFollowing();
  process.stdout.write(
    `\nfollowed for ${values.follow} s: ${JSON.stringify(status)}; ${socket?.tailReads ?? 0} tail reads, ${socket?.steps ?? 0} steps; ` +
      `${wallet.reports.length - before} reports; incoming: ${JSON.stringify(incoming)}\n`,
  );
  for (const report of wallet.reports.slice(before)) {
    reports.push(report);
    process.stdout.write(`  ${report.kind} at ${report.startedAt}: ${report.totals.ms.toFixed(0)} ms, ${report.totals.requests} requests, ${report.totals.calls} calls, ${kb(report.totals.bytesDown)} down${report.error === undefined ? "" : `  FAILED: ${report.error}`}\n`);
    failed ||= report.error !== undefined;
  }
  const last = await wallet.sync();
  reports.push(last);
  printReport(last);
  failed ||= last.error !== undefined;
}

const view = wallet.view();
const s = view.shielded;
process.stdout.write(`\nshielded at height ${s.height}: ${s.coins.length} coins (${s.coins.filter((c) => c.spent).length} spent), ${s.pending} candidates pending\n`);
for (const b of s.balances) process.stdout.write(`  ${b.type}  ${b.value}\n`);
if (view.dust !== null) {
  process.stdout.write(`dust at height ${view.dust.height}: ${view.dust.chains.length} chains, balance ${view.dust.balance} specks at ${view.dust.at}, ${view.dust.pending} candidates pending\n`);
}
if (values.out !== undefined) {
  mkdirSync(dirname(values.out), { recursive: true });
  writeFileSync(values.out, `${JSON.stringify({ view, reports }, null, 2)}\n`);
  process.stdout.write(`written ${values.out}\n`);
}
wallet.close();
process.exit(failed ? 1 : 0);
