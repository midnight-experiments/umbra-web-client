/** The wallet's platform in Node: tests and headless runs. */

import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

import * as ledger from "@midnightntwrk/ledger-v9";

import { compileKernel, Kernel } from "../../vendor/universal-client/scan/web/kernel.ts";
import { instantiateIpirClient, shippedDigest } from "../lib/umbradb.js";
import { MemoryStorage, type Storage } from "../storage/storage.js";
import type { Platform, SocketLike } from "./types.js";

const vendored = (path: string): URL => new URL(`../../vendor/${path}`, import.meta.url);

export interface NodePlatformOptions {
  readonly storage?: Storage;
  readonly fetch?: typeof fetch;
  /** Threads the scan of the commitments file runs on; by default the machine's cores less one, at most 8. */
  readonly scanThreads?: number;
}

export async function nodePlatform(options: NodePlatformOptions = {}): Promise<Platform> {
  const kernelModule = await compileKernel(await readFile(vendored("universal-client/pss-kernel.wasm")));
  const kernel = new Kernel(kernelModule);
  const threads = options.scanThreads ?? Math.max(1, Math.min(8, availableParallelism() - 1));
  // Checked against the digest the universal client ships beside it.
  const sha256 = shippedDigest(await readFile(vendored("universal-client/ipir-sp-client.wasm.sha256"), "utf8"));
  const ipir = await instantiateIpirClient(await readFile(vendored("universal-client/ipir-sp-client.wasm")), { sha256 });
  return {
    ledger,
    kernel,
    ipir,
    storage: options.storage ?? new MemoryStorage(),
    fetch: options.fetch ?? globalThis.fetch,
    scan: (entries, secret, progress) => threadedScan(kernelModule, entries, secret, threads, progress),
    scannerName: `cpu (${threads} threads)`,
    openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
    now: () => performance.now(),
  };
}

/** The scan worker's code: the kernel's `scan` export alone, on the compiled module it is handed. */
const SCAN_WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const imports = {};
for (const imp of WebAssembly.Module.imports(workerData.module)) {
  (imports[imp.module] ??= {})[imp.name] = () => { throw new Error("the scan kernel called an import"); };
}
const w = new WebAssembly.Instance(workerData.module, imports).exports;
parentPort.on("message", ({ id, entries, secret }) => {
  const count = entries.length / 36;
  const [pe, ps, po] = [w.alloc(entries.length), w.alloc(32), w.alloc(count * 4)];
  new Uint8Array(w.memory.buffer).set(entries, pe);
  new Uint8Array(w.memory.buffer).set(secret, ps);
  const hits = w.scan(pe, count, ps, po);
  const found = hits < 0 ? [] : Array.from(new Uint32Array(w.memory.buffer, po, hits));
  new Uint8Array(w.memory.buffer).fill(0, ps, ps + 32);
  w.dealloc(pe, entries.length); w.dealloc(ps, 32); w.dealloc(po, count * 4);
  parentPort.postMessage({ id, hits: found, failed: hits < 0 });
});
`;

const PIECE_ENTRIES = 4096;

/** The scan on `threads` worker threads, each with its own instance of the kernel; the result is one thread's. */
async function threadedScan(module: WebAssembly.Module, entries: Uint8Array, secret: Uint8Array, threads: number, progress?: (done: number, total: number) => void): Promise<number[]> {
  const total = entries.length / 36;
  if (total === 0) return [];
  const pieces: number[] = [];
  for (let at = 0; at < total; at += PIECE_ENTRIES) pieces.push(at);
  const workers = Array.from({ length: Math.min(threads, pieces.length) }, () => new Worker(SCAN_WORKER, { eval: true, workerData: { module } }));
  const hits: number[] = [];
  let next = 0;
  let done = 0;
  try {
    await Promise.all(
      workers.map(
        (worker) =>
          new Promise<void>((resolve, reject) => {
            const give = (): void => {
              const at = pieces[next++];
              if (at === undefined) return resolve();
              const end = Math.min(total, at + PIECE_ENTRIES);
              worker.once("message", (reply: { hits: number[]; failed: boolean }) => {
                if (reply.failed) return reject(new Error("scan: the secret is not a canonical scalar"));
                for (const hit of reply.hits) hits.push(at + hit);
                done += end - at;
                progress?.(done, total);
                give();
              });
              worker.postMessage({ id: at, entries: entries.slice(at * 36, end * 36), secret: secret.slice() });
            };
            worker.once("error", reject);
            give();
          }),
      ),
    );
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
  return hits.sort((a, b) => a - b);
}
