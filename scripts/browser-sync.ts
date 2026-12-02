/**
 * The wallet in a real browser, driven without a person: headless Chrome with a profile made for the run and removed
 * after it, the page of a running dev server, and the mnemonic read from the environment and handed to the page's
 * wallet in memory (never typed into a field, printed, stored or captured).
 *
 *   node --env-file=<file with the mnemonic> --import tsx scripts/browser-sync.ts [--url http://127.0.0.1:10572/]
 *        [--server ADDRESS] [--env PSS_MNEMONIC_A] [--scanner auto|cpu|webgpu] [--out FILE] [--screenshot FILE] [--wait SECONDS]
 *
 * It runs a first sync (opening the wallet), a second sync after `--wait` seconds (Sync now), then reloads the page and
 * opens the wallet again: with what the first session stored in the profile's IndexedDB, that sync is incremental too.
 * The page syncs only on these requests. `--server` is the UmbraDB server the wallet syncs from, by default the page's
 * own `/umbra` path, which the dev server forwards; a server named directly must allow the page's origin. `--out` gets the wallet's view and every sync's costs (coins, balances,
 * chains: nothing secret).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import puppeteer from "puppeteer-core";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:10572/" },
    server: { type: "string" },
    env: { type: "string", default: "PSS_MNEMONIC_A" },
    scanner: { type: "string", default: "auto" },
    out: { type: "string" },
    screenshot: { type: "string" },
    wait: { type: "string", default: "20" },
    history: { type: "boolean", default: false },
    measure: { type: "boolean", default: false },
    "send-to": { type: "string" },
    "send-token": { type: "string" },
    "send-amount": { type: "string", default: "1" },
    dip: { type: "string" },
    chrome: { type: "string", default: process.env.BROWSER ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
  },
});

const secret = process.env[values.env];
if (secret === undefined || secret.trim() === "") {
  process.stderr.write(`the environment variable ${values.env} holds no mnemonic\n`);
  process.exit(2);
}

interface Hook {
  open(server: string, secret: string, options: Record<string, unknown>, persist: boolean, scanner: string): Promise<string>;
  sync(): Promise<string>;
  measureScan(): Promise<string>;
  state(): { view: unknown; reports: { kind: string; scanner: string; error?: string; totals: { ms: number; requests: number; calls: number; bytesUp: number; bytesDown: number }; phases: { phase: string; at?: number; ms: number; note?: string }[] }[]; scanner: string } | undefined;
}

const profile = mkdtempSync(join(tmpdir(), "umbra-wallet-profile-"));
const browser = await puppeteer.launch({
  executablePath: values.chrome,
  headless: true,
  userDataDir: profile,
  args: ["--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-angle=metal", "--no-first-run", "--window-size=1200,1600"],
});
let failed = false;
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 1600 });
  page.on("pageerror", (error) => process.stderr.write(`page error: ${(error as Error).message}\n`));
  const base = new URL(values.url);
  const server = values.server ?? `${base.origin}/umbra`;
  const ready = async (): Promise<void> => {
    await page.goto(values.url, { waitUntil: "load" });
    await page.waitForFunction(() => (window as unknown as { __wallet?: unknown }).__wallet !== undefined, { timeout: 30_000 });
  };
  const runs: { label: string; report: unknown }[] = [];
  const report = async (label: string): Promise<void> => {
    const state = await page.evaluate(() => (window as unknown as { __wallet: Hook }).__wallet.state());
    // The sync's own report: the topic's tail reads and steps add theirs.
    const last = state?.reports.findLast((r) => r.kind === "first" || r.kind === "incremental");
    if (last === undefined) throw new Error(`${label}: no report`);
    runs.push({ label, report: last });
    const scan = last.phases.find((p) => p.phase === "shielded · scan");
    const dust = last.phases.filter((p) => p.phase.startsWith("dust")).reduce((end, p) => Math.max(end, (p.at ?? 0) + p.ms), 0);
    process.stdout.write(
      `${label}: ${last.kind}, ${(last.totals.ms / 1000).toFixed(2)} s, ${last.totals.requests} requests, ${last.totals.calls} PIR calls, ` +
        `${(last.totals.bytesUp / 1e6).toFixed(2)} MB up, ${(last.totals.bytesDown / 1e6).toFixed(2)} MB down; scan ${scan?.ms.toFixed(0)} ms (${scan?.note}); the Dust sync ended at ${dust.toFixed(0)} ms` +
        `${last.error === undefined ? "" : `  FAILED: ${last.error}`}\n`,
    );
    failed ||= last.error !== undefined;
  };

  await ready();
  // The secret crosses to the page as an argument of this one call, in memory; the page's hook hands it to the worker.
  const opened = await page.evaluate(
    (s, key, scanner) => (window as unknown as { __wallet: Hook }).__wallet.open(s, key, {}, true, scanner),
    server,
    secret,
    values.scanner,
  );
  if (opened !== "ok") throw new Error(`the first sync failed: ${opened}`);
  await report("first sync");

  await new Promise((resolve) => setTimeout(resolve, Number(values.wait) * 1000));
  const again = await page.evaluate(() => (window as unknown as { __wallet: Hook }).__wallet.sync());
  if (again !== "ok") throw new Error(`the second sync failed: ${again}`);
  await report("second sync");

  // A new session: the page is loaded again and holds nothing; the wallet finds what the first session stored.
  await ready();
  const reopened = await page.evaluate(
    (s, key, scanner) => (window as unknown as { __wallet: Hook }).__wallet.open(s, key, {}, true, scanner),
    server,
    secret,
    values.scanner,
  );
  if (reopened !== "ok") throw new Error(`the sync after a reload failed: ${reopened}`);
  await report("after a reload");

  if (values.history) {
    // Where the spent coins were spent: the page's own button.
    await page.evaluate(() => (window as unknown as { __wallet: { show(tab: string, open: boolean): void } }).__wallet.show("wallet", false));
    await page.click('[data-action="history"]');
    await page.waitForFunction(() => (window as unknown as { __wallet: Hook }).__wallet.state()?.reports.at(-1)?.phases.some((p) => p.phase.startsWith("history")) === true && document.title.startsWith("synced"), { timeout: 60_000 });
    await report("where coins were spent");
  }
  if (values.measure) {
    const measured = await page.evaluate(() => (window as unknown as { __wallet: Hook }).__wallet.measureScan());
    if (measured !== "ok") throw new Error(`the scan measurement failed: ${measured}`);
    const rows = await page.evaluate(() => (window as unknown as { __wallet: { state(): { scanMeasurements: { scanner: string; entries: number; ms: number; microsecondsPerEntry: number; matches: number }[] } } }).__wallet.state().scanMeasurements);
    for (const m of rows) process.stdout.write(`scan of ${m.entries.toLocaleString("en-US")} entries on ${m.scanner}: ${m.ms.toFixed(0)} ms, ${m.microsecondsPerEntry.toFixed(2)} µs an entry, ${m.matches} matches\n`);
  }
  const state = await page.evaluate(() => (window as unknown as { __wallet: Hook }).__wallet.state());
  if (values.out !== undefined) {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, `${JSON.stringify({ ...state, runs }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
    process.stdout.write(`written ${values.out}\n`);
  }
  if (values.screenshot !== undefined) {
    // Pictures of the three tabs in a desktop's window and on a phone's screen. The addresses' card is hidden first:
    // nothing of the wallet's keys, public ones included, is in a picture.
    mkdirSync(dirname(values.screenshot), { recursive: true });
    await page.addStyleTag({ content: ".addresses { display: none !important; }" });
    const stem = values.screenshot.replace(/\.png$/, "");
    type Show = { __wallet: { show(tab: string, open: boolean): void } };
    for (const [name, width, height] of [["desktop", 1280, 960], ["phone", 390, 844]] as const) {
      await page.setViewport({ width, height, deviceScaleFactor: 2 });
      for (const [tab, open] of [["wallet", false], ["wallet", true], ["details", false], ["details", true], ["config", false]] as const) {
        await page.evaluate((t, o) => (window as unknown as Show).__wallet.show(t, o), tab, open);
        // The pointer is moved off the page's controls, and the colours given time to cross over, before the picture.
        await page.mouse.move(2, height - 2);
        await new Promise((resolve) => setTimeout(resolve, 900));
        const file = `${stem}-${name}-${tab}${open ? "-open" : ""}.png` as `${string}.png`;
        await page.screenshot({ path: file });
        process.stdout.write(`written ${file}\n`);
      }
    }
    // The Send sheet, filled for a token and the address given, then Review: what the transfer would spend shows at
    // once, with no request. Send now is never pressed here. The transfer is then built, proved in the page and
    // checked through the page's hook, the node's verdict asked and nothing submitted: nothing reaches the chain.
    if (values["send-to"] !== undefined) {
      type Review = { checks: string; problem: string | null; hash: string | null; amount: string; fee: string; inputs: unknown[]; change: string | null; bytes: number | null; rootChecked: boolean; nodeAccepts: boolean; steps: { step: string; ms: number }[] };
      type Plan = { type: string; amount: string; to: string; inputs: unknown[]; change: string | null; proofs: Record<string, number> };
      type Material = { files: number; of: number; problem: string };
      type SendHook = {
        __wallet: {
          send(): { phase: string; problem: string; syncing: boolean; waiting: boolean; plan: Plan | null; prepared: Review | null };
          proving(): { kind: string; unavailable: string | null; material: Material } | null;
          downloadMaterial(): Promise<Material | null>;
          dryRun(type: string, amount: string, to: string): Promise<Review | null>;
          cancelDryRun(): Promise<void>;
        };
      };
      await page.setViewport({ width: 1280, height: 960, deviceScaleFactor: 2 });
      await page.evaluate(() => (window as unknown as Show).__wallet.show("wallet", false));
      await page.click('nav [data-sheet="send"]');
      if (values["send-token"] !== undefined) await page.select("#send-token", values["send-token"]);
      await page.type("#send-address", values["send-to"], { delay: 0 });
      await page.type("#send-amount", values["send-amount"]);
      const pressed = Date.now();
      await page.click('[data-action="send"]');
      // Review pressed during the sync that opening Send started waits for it; a refusal of the form leaves the form
      // with its text.
      await page.waitForFunction(
        () => {
          const send = (window as unknown as SendHook).__wallet.send();
          return send.phase === "review" || (send.phase === "form" && !send.syncing && !send.waiting && send.problem !== "");
        },
        { timeout: 180_000 },
      );
      const shown = Date.now() - pressed;
      const reviewed = await page.evaluate(() => (window as unknown as SendHook).__wallet.send());
      const plan = reviewed.plan;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const file = `${stem}-desktop-send.png` as `${string}.png`;
      await page.screenshot({ path: file });
      process.stdout.write(`written ${file}\n`);
      if (reviewed.phase !== "review" || plan === null) {
        failed = true;
        process.stdout.write(`send: no review: ${reviewed.problem || "the form was refused"}\n`);
      } else {
        process.stdout.write(`send review shown after ${shown} ms: amount ${plan.amount}, ${plan.inputs.length} input(s), change ${plan.change ?? "none"}, proofs ${JSON.stringify(plan.proofs)}\n`);
        // The page's prover needs its proving material: downloaded here when the profile, new for this run, has none.
        const proving = await page.evaluate(() => (window as unknown as SendHook).__wallet.proving());
        if (proving !== null && proving.kind === "page" && proving.unavailable === null && proving.material.files !== proving.material.of) {
          const material = await page.evaluate(() => (window as unknown as SendHook).__wallet.downloadMaterial());
          process.stdout.write(`proving material: ${material?.files} of ${material?.of} files${material?.problem ? `; ${material.problem}` : ""}\n`);
        }
        await page.click('[data-action="send-back"]');
        await page.click('[data-action="sheet-close"]');
        const started = Date.now();
        await page.evaluate((x) => (window as unknown as SendHook).__wallet.dryRun(x.type, x.amount, x.to), plan);
        await page.waitForFunction(() => (window as unknown as SendHook).__wallet.send().prepared?.checks !== "running", { timeout: 600_000 });
        const r = (await page.evaluate(() => (window as unknown as SendHook).__wallet.send())).prepared;
        if (r === null || r.checks !== "passed") {
          failed = true;
          process.stdout.write(`send: not prepared: ${r?.problem ?? "no review"}\n`);
        } else {
          process.stdout.write(
            `send prepared in the page after ${Date.now() - started} ms, not submitted: ${r.hash}; amount ${r.amount}, fee ${r.fee} specks, ${r.inputs.length} input(s), change ${r.change ?? "none"}, ${r.bytes} bytes; ` +
              `root checked with the node: ${r.rootChecked}; the node would take it: ${r.nodeAccepts}; ${r.steps.map((x) => `${x.step} ${x.ms.toFixed(0)} ms`).join(", ")}\n`,
          );
        }
        await page.evaluate(() => (window as unknown as SendHook).__wallet.cancelDryRun());
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    // A fee played on the Dust line, as after a transfer: the figure drops by it and gains it back at the chain's rate.
    if (values.dip !== undefined) {
      type DipHook = { __wallet: { dip(fee: string): { figure: string; note: string }; dustLine(): { figure: string; note: string; playing: boolean } } };
      await page.setViewport({ width: 1280, height: 960, deviceScaleFactor: 2 });
      await page.evaluate(() => (window as unknown as Show).__wallet.show("wallet", false));
      const before = await page.evaluate(() => (window as unknown as DipHook).__wallet.dustLine());
      const started = Date.now();
      const first = await page.evaluate((fee) => (window as unknown as DipHook).__wallet.dip(fee), values.dip);
      process.stdout.write(`dust line before: ${before.figure}; a fee of ${values.dip} specks played: ${first.figure} (${first.note})\n`);
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await page.screenshot({ path: `${stem}-desktop-dust-dip.png` as `${string}.png` });
      // The longer figure must not push the page wider than its column, on a desktop or a phone.
      const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      const wide = await overflow();
      await page.setViewport({ width: 375, height: 812, deviceScaleFactor: 2 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const narrow = await overflow();
      await page.screenshot({ path: `${stem}-mobile-dust-dip.png` as `${string}.png` });
      await page.setViewport({ width: 1280, height: 960, deviceScaleFactor: 2 });
      process.stdout.write(`  page wider than its window by ${wide} px at 1280, ${narrow} px at 375\n`);
      if (wide > 0 || narrow > 0) failed = true;
      for (;;) {
        const line = await page.evaluate(() => (window as unknown as DipHook).__wallet.dustLine());
        process.stdout.write(`  ${((Date.now() - started) / 1000).toFixed(1)} s: ${line.figure}${line.playing ? "" : " (ended)"}\n`);
        if (!line.playing || Date.now() - started > 120_000) break;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    // The tab change itself: the screen leaves, the colours cross over, the next screen settles, in under a second.
    await page.evaluate(() => (window as unknown as Show).__wallet.show("wallet", false));
    await new Promise((resolve) => setTimeout(resolve, 900));
    // Given as text, so that nothing the script's own compiler adds to a function reaches the page.
    const steps = (await page.evaluate(`(async () => {
      const frame = document.getElementById("frame");
      const app = document.getElementById("app");
      const out = [];
      let last = 0;
      document.getElementById("tab-details").click();
      for (const at of [0, 100, 250, 500, 900]) {
        await new Promise((resolve) => setTimeout(resolve, at - last));
        last = at;
        out.push(at + " ms: " + (app.className || "settled") + " " + getComputedStyle(frame).backgroundColor);
      }
      return out;
    })()`)) as string[];
    process.stdout.write(`tab change, Wallet to Details: ${steps.join("; ")}\n`);
  }
} catch (error) {
  failed = true;
  process.stderr.write(`${(error as Error).message}\n`);
} finally {
  await browser.close();
  // The profile held the synced data (never the key): removed with the run.
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
