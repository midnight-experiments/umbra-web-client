/**
 * The scan of the commitments file on the device's cores: the entries cut into pieces, each tested by a Web Worker
 * with its own instance of the kernel. Every piece is tested whatever the others found, and the result is the same as
 * one thread's.
 */

import { ENTRY_BYTES, type Kernel } from "../kernel/kernel.js";
import type { Scanner } from "../platform/types.js";

/** Entries a piece holds: small enough for progress to show, large enough that the copies cost little. */
const PIECE_ENTRIES = 8192;

export interface ScanPool {
  readonly scan: Scanner;
  readonly name: string;
}

/** A pool of `threads` scan workers over the compiled kernel; one thread in place when workers cannot be made here. */
export function scanPool(module: WebAssembly.Module, kernel: Kernel, threads: number): ScanPool {
  const single: Scanner = async (entries, secret, progress) => {
    const hits: number[] = [];
    const total = entries.length / ENTRY_BYTES;
    for (let at = 0; at < total; at += PIECE_ENTRIES) {
      const end = Math.min(total, at + PIECE_ENTRIES);
      for (const hit of kernel.scan(entries.subarray(at * ENTRY_BYTES, end * ENTRY_BYTES), secret)) hits.push(at + hit);
      progress?.(end, total);
      // Lets the worker's messages through between pieces.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return hits;
  };
  let workers: Worker[] = [];
  try {
    if (typeof Worker === "undefined" || threads < 2) return { scan: single, name: "cpu (one thread)" };
    workers = Array.from({ length: threads }, () => new Worker(new URL("./scan-worker.ts", import.meta.url), { type: "module" }));
    for (const w of workers) w.postMessage({ module });
  } catch {
    for (const w of workers) w.terminate();
    return { scan: single, name: "cpu (one thread)" };
  }
  let nextId = 0;
  const scan: Scanner = async (entries, secret, progress) => {
    const total = entries.length / ENTRY_BYTES;
    if (total <= PIECE_ENTRIES) return single(entries, secret, progress);
    const pieces: number[] = [];
    for (let at = 0; at < total; at += PIECE_ENTRIES) pieces.push(at);
    const hits: number[] = [];
    let done = 0;
    let next = 0;
    await Promise.all(
      workers.map(
        (worker) =>
          new Promise<void>((resolve, reject) => {
            const give = (): void => {
              const at = pieces[next++];
              if (at === undefined) {
                worker.onmessage = null;
                resolve();
                return;
              }
              const end = Math.min(total, at + PIECE_ENTRIES);
              const id = nextId++;
              worker.onmessage = (event: MessageEvent<{ id: number; hits?: number[]; error?: string }>) => {
                if (event.data.id !== id) return;
                if (event.data.error !== undefined) {
                  reject(new Error(event.data.error));
                  return;
                }
                for (const hit of event.data.hits!) hits.push(at + hit);
                done += end - at;
                progress?.(done, total);
                give();
              };
              // Each piece carries its own copy of the entries and of the secret; the worker clears the secret's.
              worker.postMessage({ id, entries: entries.slice(at * ENTRY_BYTES, end * ENTRY_BYTES), secret: secret.slice() });
            };
            give();
          }),
      ),
    );
    return hits.sort((a, b) => a - b);
  };
  return { scan, name: `cpu (${threads} threads)` };
}
