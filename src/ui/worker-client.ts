/**
 * A page's hold on the wallet's worker (`../worker.ts`) and the scan's threads: workers made by the page, each scan
 * thread reached by the wallet's worker over a port of its own. Requests wait for the worker's modules to load; a
 * stop ends every worker at once, and every request that waited for an answer with them.
 */

import type { Reply, Request } from "../worker.js";

/** A request's answer: the wallet's state, and for some requests a value of their own. */
export type Answer = Omit<Extract<Reply, { id: number }>, "id" | "error" | "code">;

/** A request's failure, with the DApp Connector error code the worker gave it, if any. */
export class WorkerError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

/** What the worker says on its own, not in answer to a request. */
export type WorkerEvent = Exclude<Reply, { id: number }>;

export interface WalletWorker {
  /** A request to the wallet's worker, and its whole answer; an answer with an `error` rejects with it. */
  ask(request: Request, transfer?: Transferable[]): Promise<Answer>;
  /** Ends the workers at once; every request waiting, and every later one, fails with `reason`. */
  stop(reason: string): void;
}

export function startWalletWorker(onEvent: (event: WorkerEvent) => void): WalletWorker {
  const worker = new Worker(new URL("../worker.ts", import.meta.url), { type: "module" });
  let stopped: string | undefined;
  let nextId = 1;
  const waiting = new Map<number, { resolve: (answer: Answer) => void; reject: (error: Error) => void }>();
  let markReady: () => void = () => {};
  /** Settled once the worker's modules are loaded and it takes requests, or once it is stopped. */
  const ready = new Promise<void>((resolve) => (markReady = resolve));
  worker.onmessage = (event: MessageEvent<Reply>) => {
    // A stopped worker says nothing more.
    if (stopped !== undefined) return;
    const reply = event.data;
    if ("event" in reply) {
      if (reply.event === "ready") markReady();
      onEvent(reply);
      return;
    }
    const entry = waiting.get(reply.id);
    waiting.delete(reply.id);
    if (reply.error !== undefined) entry?.reject(new WorkerError(reply.error, reply.code));
    else entry?.resolve(reply);
  };

  const ask = async (request: Request, transfer: Transferable[] = []): Promise<Answer> => {
    await ready;
    if (stopped !== undefined) throw new Error(stopped);
    const id = nextId++;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, request }, transfer);
    });
  };

  const threads = Math.max(1, Math.min(8, (navigator.hardwareConcurrency ?? 2) - 1));
  const ports: MessagePort[] = [];
  const scanners: Worker[] = [];
  for (let i = 0; i < threads; i++) {
    const channel = new MessageChannel();
    const scanner = new Worker(new URL("../scan/scan-worker.ts", import.meta.url), { type: "module" });
    scanner.postMessage({ port: channel.port2 }, [channel.port2]);
    scanners.push(scanner);
    ports.push(channel.port1);
  }
  void ask({ method: "scan-ports", ports }, ports).catch(() => undefined);

  return {
    ask,
    stop: (reason) => {
      stopped ??= reason;
      worker.terminate();
      for (const scanner of scanners) scanner.terminate();
      for (const entry of waiting.values()) entry.reject(new Error(reason));
      waiting.clear();
      markReady();
    },
  };
}
