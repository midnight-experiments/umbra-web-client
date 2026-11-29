/**
 * The scan of the commitments file on the device's cores: the entries cut into pieces, each tested by a Web Worker
 * with its own instance of the kernel, reached over a message port. Every piece is tested whatever the others found, and the result is the same as
 * one thread's.
 */

import { ENTRY_BYTES, type Kernel } from "../../vendor/universal-client/scan/web/kernel.ts";
import type { Scanner } from "../platform/types.js";

/** Entries a piece holds: small enough for progress to show, large enough that the copies cost little. */
const PIECE_ENTRIES = 8192;

export interface ScanPool {
  readonly scan: Scanner;
  /** How the last scan ran. */
  readonly name: () => string;
}

/**
 * A pool over the scan workers behind `ports` (made by the page, one port each); with fewer than two, or when they do
 * not answer, the same scan runs on this thread.
 */
export function scanPool(module: WebAssembly.Module, kernel: Kernel, ports: readonly MessagePort[]): ScanPool {
  let name = "cpu (one thread)";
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
  let workers = [...ports];
  /** Settles once every scan worker holds its kernel; rejects when one does not answer. */
  let ready: Promise<void> = Promise.reject(new Error("no scan workers were given"));
  ready.catch(() => undefined);
  const stop = (): void => {
    for (const w of workers) w.close();
    workers = [];
  };
  if (workers.length >= 2) {
    ready = Promise.all(
      workers.map(
        (w) =>
          new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("a scan worker did not start")), 8000);
            w.onmessage = (event: MessageEvent<{ ready?: boolean; error?: string }>) => {
              clearTimeout(timer);
              if (event.data.ready === true) resolve();
              else reject(new Error(event.data.error ?? "a scan worker did not start"));
            };
            w.postMessage({ module });
          }),
      ),
    ).then(() => undefined);
    ready.catch(() => undefined);
  }
  let nextId = 0;
  const scan: Scanner = async (entries, secret, progress) => {
    const total = entries.length / ENTRY_BYTES;
    if (total <= PIECE_ENTRIES) return single(entries, secret, progress);
    try {
      await ready;
    } catch (error) {
      // Scan workers that do not answer: the same scan on this thread.
      stop();
      name = `cpu (one thread; ${(error as Error).message})`;
      return single(entries, secret, progress);
    }
    name = `cpu (${workers.length} threads)`;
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
  return { scan, name: () => name };
}
