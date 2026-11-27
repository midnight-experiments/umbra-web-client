/** The wallet's platform in a browser's Web Worker. */

import * as ledger from "@midnightntwrk/ledger-v9";

import kernelUrl from "../../vendor/pss-kernel/pss-kernel.wasm?url";
import ipirUrl from "../../vendor/umbradb/native/ipir-sp/wasm/ipir-sp-client.wasm?url";
import { compileKernel, Kernel } from "../kernel/kernel.js";
import { instantiateIpirClient } from "../lib/umbradb.js";
import { scanPool } from "../scan/pool.js";
import { IndexedDbStorage } from "../storage/indexeddb.js";
import { MemoryStorage, type Storage } from "../storage/storage.js";
import type { Platform, SocketLike } from "./types.js";

const bytesOf = async (url: string): Promise<Uint8Array> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

export async function browserPlatform(options: { readonly persist: boolean }): Promise<Platform> {
  const module = await compileKernel(await bytesOf(kernelUrl));
  const kernel = new Kernel(module);
  // The bytes are checked against the digest compiled into the client layer, not one fetched with them.
  const ipir = await instantiateIpirClient(await bytesOf(ipirUrl));
  let storage: Storage;
  try {
    storage = options.persist ? await IndexedDbStorage.open() : new MemoryStorage();
  } catch {
    storage = new MemoryStorage();
  }
  const threads = Math.max(1, Math.min(8, (navigator.hardwareConcurrency ?? 2) - 1));
  const pool = scanPool(module, kernel, threads);
  return {
    ledger,
    kernel,
    ipir,
    storage,
    fetch: (input, init) => fetch(input, init),
    scan: pool.scan,
    scannerName: pool.name,
    openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
    now: () => performance.now(),
  };
}
