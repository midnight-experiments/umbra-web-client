/** The wallet's platform in Node: tests and headless runs. */

import { readFile } from "node:fs/promises";

import * as ledger from "@midnightntwrk/ledger-v9";

import { compileKernel, Kernel } from "../kernel/kernel.js";
import { instantiateIpirClient } from "../lib/umbradb.js";
import { MemoryStorage, type Storage } from "../storage/storage.js";
import type { Platform, SocketLike } from "./types.js";

const vendored = (path: string): URL => new URL(`../../vendor/${path}`, import.meta.url);

export interface NodePlatformOptions {
  readonly storage?: Storage;
  readonly fetch?: typeof fetch;
}

export async function nodePlatform(options: NodePlatformOptions = {}): Promise<Platform> {
  const kernel = new Kernel(await compileKernel(await readFile(vendored("pss-kernel/pss-kernel.wasm"))));
  const ipir = await instantiateIpirClient(await readFile(vendored("umbradb/native/ipir-sp/wasm/ipir-sp-client.wasm")));
  return {
    ledger,
    kernel,
    ipir,
    storage: options.storage ?? new MemoryStorage(),
    fetch: options.fetch ?? globalThis.fetch,
    scan: async (entries, secret, progress) => {
      const hits = kernel.scan(entries, secret);
      progress?.(entries.length / 36, entries.length / 36);
      return hits;
    },
    scannerName: "cpu (one thread)",
    openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
    now: () => performance.now(),
  };
}
