import { describe, expect, it, vi } from "vitest";

// The wallet's settings module reads the page's location when it loads: the connector page's, here.
vi.hoisted(() => {
  (globalThis as { location?: unknown }).location = new URL("http://127.0.0.1:10610/connector.html");
});

import { walletStatus } from "../src/connector/status.js";
import { WorkerWallet } from "../src/connector/worker-wallet.js";
import type { PhaseCost } from "../src/net/meter.js";
import type { Config } from "../src/ui/config.js";
import type { Answer, WalletWorker } from "../src/ui/worker-client.js";
import type { Request, State } from "../src/worker.js";
import { deferred, settle } from "./connector-harness.js";

const phase = (name: string, ms: number): PhaseCost => ({ phase: name, at: 0, requests: 0, calls: 0, bytesUp: 0, bytesDown: 0, ms, networkMs: 0 });
const totals = { requests: 3412, calls: 40, bytesUp: 1_000, bytesDown: 123_456_789, ms: 0, networkMs: 0 };

const CONFIG = { server: "http://127.0.0.1:10620", network: "preprod", genesis: "", startDate: "", padding: "pow2", scanner: "auto", persist: false, follow: false, delay: 0, proving: "page", prover: "", material: "", threads: 0, pageRows: 17, node: "" } as Config;

/** A worker whose `sync` answers when the test says, with the report the test gives. */
class SyncWorker implements WalletWorker {
  readonly sync = deferred<Answer>();
  ask(request: Request): Promise<Answer> {
    if (request.method === "open") return Promise.resolve({ state: stateWith([], true) });
    if (request.method === "sync") return this.sync.promise;
    return Promise.resolve({});
  }
  stop(): void {}
}

const stateWith = (reports: unknown[], dust: boolean, synced = false): State =>
  ({ view: { walletId: "w", network: "preprod", dust: dust ? { balance: "0", cap: "0", chains: [{}, {}, {}] } : null }, reports, synced }) as unknown as State;

describe("the connector page's status line", () => {
  it("names the sync's phases under way as the standalone page does, with the step out of the first sync's", () => {
    const base = { opening: false, syncing: true, dust: true, failure: "", last: undefined, dustChains: 2 };
    expect(walletStatus({ ...base, phases: [] })).toBe("Syncing: Starting (step 1 of 21).");
    expect(walletStatus({ ...base, phases: [phase("shielded · files", 900), phase("shielded · scan", 0)] })).toBe("Syncing: Scanning for this wallet's coins (step 2 of 21).");
    expect(walletStatus({ ...base, dust: false, phases: [phase("shielded · files", 900)] })).toBe("Syncing: Reading the commitments file (step 2 of 10).");
  });

  it("says the wallet opens, a sync failed with its reason, the last sync's time and download, or nothing", () => {
    const idle = { opening: false, syncing: false, phases: [], dust: true, failure: "", last: undefined, dustChains: null };
    expect(walletStatus({ ...idle, opening: true })).toBe("Opening the wallet…");
    expect(walletStatus({ ...idle, failure: "the server did not answer" })).toBe("The sync failed: the server did not answer");
    expect(walletStatus({ ...idle, last: { kind: "first", wallMs: 312_400, totals } })).toBe("Synced: first sync in 312.4 s, 123.5 MB received in 3,412 requests.");
    expect(walletStatus({ ...idle, last: { kind: "incremental", wallMs: 900, totals }, dustChains: 1 })).toBe("Synced: incremental sync in 0.9 s, 123.5 MB received in 3,412 requests. 1 Dust chain.");
    expect(walletStatus(idle)).toBe("");
  });

  it("is fed by the connector's wallet: syncing while its first sync runs, then that sync's report or its failure", async () => {
    const worker = new SyncWorker();
    const changes: string[] = [];
    const wallet: WorkerWallet = new WorkerWallet({
      start: () => worker,
      config: () => CONFIG,
      askWords: async () => "typed",
      onChange: () => changes.push(walletStatus({ opening: wallet.opening, syncing: wallet.syncing, phases: [], dust: wallet.hasDust, failure: wallet.syncFailure, last: wallet.lastSync, dustChains: wallet.dustChains })),
    });
    expect(wallet.hasDust).toBe(false);
    await wallet.open();
    expect(wallet.hasDust).toBe(true);
    expect(changes).toEqual(["Syncing: Starting (step 1 of 21)."]);
    worker.sync.resolve({ state: stateWith([{ kind: "first", wallMs: 2_000, totals }], true, true) });
    await settle();
    expect(changes.at(-1)).toBe("Synced: first sync in 2.0 s, 123.5 MB received in 3,412 requests. 3 Dust chains.");

    const failing = new SyncWorker();
    const failed: WorkerWallet = new WorkerWallet({ start: () => failing, config: () => CONFIG, askWords: async () => "typed" });
    await failed.open();
    failing.sync.resolve({ state: stateWith([{ kind: "first", wallMs: 10, totals, error: "the server did not answer" }], true) });
    await settle();
    expect(walletStatus({ opening: false, syncing: failed.syncing, phases: [], dust: true, failure: failed.syncFailure, last: failed.lastSync, dustChains: failed.dustChains })).toBe("The sync failed: the server did not answer");
  });
});
