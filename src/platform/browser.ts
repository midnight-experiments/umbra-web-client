/** The wallet's platform in a browser's Web Worker. */

import * as ledger from "@midnightntwrk/ledger-v9";

import kernelUrl from "../../vendor/universal-client/pss-kernel.wasm?url";
import ipirUrl from "../../vendor/universal-client/ipir-sp-client.wasm?url";
import ipirDigest from "../../vendor/universal-client/ipir-sp-client.wasm.sha256?raw";
import { compileKernel, Kernel } from "../../vendor/universal-client/scan/web/kernel.ts";
import { instantiateIpirClient, shippedDigest } from "../lib/umbradb.js";
import { MaterialStore } from "../prove/material.js";
import { type ProverWorker, ThreadedProver } from "../prove/page-prover.js";
import dustSpendUrl from "../prove/transactions/dust-spend.unproven.bin?url";
import zswapTransferUrl from "../prove/transactions/zswap-transfer.unproven.bin?url";
import { gpuScan } from "../scan/gpu.js";
import { scanPool } from "../scan/pool.js";
import { IndexedDbStorage } from "../storage/indexeddb.js";
import { MemoryStorage, type Storage } from "../storage/storage.js";
import type { Platform, SocketLike } from "./types.js";

const bytesOf = async (url: string): Promise<Uint8Array> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

export interface BrowserPlatformOptions {
  readonly persist: boolean;
  readonly scanPorts: readonly MessagePort[];
  /** `auto`: WebGPU where the browser has it and its check passes, the CPU's threads otherwise. */
  readonly scanner: "auto" | "cpu" | "webgpu";
}

export async function browserPlatform(options: BrowserPlatformOptions): Promise<Platform> {
  const module = await compileKernel(await bytesOf(kernelUrl));
  const kernel = new Kernel(module);
  // The bytes are checked against the digest the universal client ships beside them, compiled into the page by its
  // build: not one fetched with them.
  const ipir = await instantiateIpirClient(await bytesOf(ipirUrl), { sha256: shippedDigest(ipirDigest) });
  let storage: Storage;
  try {
    storage = options.persist ? await IndexedDbStorage.open() : new MemoryStorage();
  } catch {
    storage = new MemoryStorage();
  }
  const pool = scanPool(module, kernel, options.scanPorts);
  const gpu = options.scanner === "cpu" ? { unavailable: "not asked for" } : await gpuScan();
  if (options.scanner === "webgpu" && "unavailable" in gpu) throw new Error(`no WebGPU scan: ${gpu.unavailable}`);
  let name = "unavailable" in gpu ? "" : `WebGPU (${gpu.description})`;
  // The prover in the page: its threads share one WebAssembly memory, which a browser gives only to a page that is
  // cross-origin isolated (the two headers the dev server sends, `vite.config.ts`).
  const material = new MaterialStore(storage, (input, init) => fetch(input, init));
  await material.refresh();
  const prover = new ThreadedProver({
    material,
    makeWorker: () => new Worker(new URL("../prove/prover-worker.ts", import.meta.url), { type: "module", name: "prover" }) as unknown as ProverWorker,
    now: () => performance.now(),
    maxThreads: Math.min(8, navigator.hardwareConcurrency ?? 2),
    unavailable: globalThis.crossOriginIsolated === true ? undefined : "this page is not cross-origin isolated, so its prover's threads cannot share a memory: serve it with the headers Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp, or set a proof server in Config",
    testTransactions: async () => [
      { name: "zswap-transfer", label: "Zswap transfer, 3 proofs", bytes: await bytesOf(zswapTransferUrl) },
      { name: "dust-spend", label: "Dust spend, 1 proof", bytes: await bytesOf(dustSpendUrl) },
    ],
  });
  return {
    ledger,
    kernel,
    ipir,
    storage,
    fetch: (input, init) => fetch(input, init),
    scan: async (entries, secret, progress) => {
      if (!("unavailable" in gpu)) {
        try {
          const hits = await gpu.scan(entries, secret, progress);
          name = `WebGPU (${gpu.description})`;
          return hits;
        } catch (error) {
          // A GPU that fails a scan (a lost device, a refused buffer): the same scan on the CPU's threads.
          name = `after WebGPU failed (${(error as Error).message}): `;
          const hits = await pool.scan(entries, secret, progress);
          name += pool.name();
          return hits;
        }
      }
      const hits = await pool.scan(entries, secret, progress);
      name = pool.name();
      return hits;
    },
    get scannerName() {
      return name === "" ? pool.name() : name;
    },
    scanners: [...("unavailable" in gpu ? [] : [{ name: `WebGPU (${gpu.description})`, scan: gpu.scan }]), { name: `cpu (${Math.max(1, options.scanPorts.length)} threads)`, scan: pool.scan }],
    openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
    prover,
    now: () => performance.now(),
  };
}
