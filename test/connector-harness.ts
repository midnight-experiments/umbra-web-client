/**
 * A dApp's page with the shim and the wallet's connector page, joined by two stand-in windows that deliver messages as
 * a browser does: cloned, transferred buffers detached on the sender's side, with the sender's origin and window.
 */

import { vi } from "vitest";

import { type BridgeWindow, type MethodTable, startBridge } from "../src/connector/bridge.js";
import { isTagged } from "../src/connector/protocol.js";
import { installShim, type MessageEventLike, type WalletFrame } from "../src/connector/shim.js";

export const DAPP = "http://127.0.0.1:10600";
export const WALLET = "http://127.0.0.1:10610";

export type Listener = (event: MessageEventLike) => void;

/** A window: its listeners, and every message delivered to it. */
export class FakeWindow {
  readonly listeners = new Set<Listener>();
  readonly received: unknown[] = [];
  midnight?: Record<string, unknown>;
  parent: { postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void } = this;
  constructor(readonly origin: string) {}
  addEventListener(_type: "message", listener: Listener): void {
    this.listeners.add(listener);
  }
  removeEventListener(_type: "message", listener: Listener): void {
    this.listeners.delete(listener);
  }
  /** Posting to a window as itself: recorded, like any delivery. */
  postMessage(message: unknown): void {
    this.received.push(message);
  }
  deliver(data: unknown, origin: string, source: unknown): void {
    this.received.push(data);
    for (const listener of [...this.listeners]) listener({ data, origin, source });
  }
}

/**
 * Window `to` as `from` holds it. Posting through it clones the message the way a browser does (transferred buffers are
 * detached on the sender's side), drops it when the target origin is not `to`'s, and delivers it in a later microtask
 * with `from`'s origin and `from` as `to` holds it for the source.
 */
export class WindowHandle {
  back: WindowHandle | undefined;
  constructor(
    readonly to: FakeWindow,
    readonly from: FakeWindow,
  ) {}
  postMessage(message: unknown, targetOrigin: string, transfer: Transferable[] = []): void {
    if (targetOrigin !== "*" && targetOrigin !== this.to.origin) return;
    const data = structuredClone(message, { transfer });
    queueMicrotask(() => this.to.deliver(data, this.from.origin, this.back));
  }
}

/** A dApp page with the shim, and the wallet's frame window, joined; the wallet's bridge starts when asked. */
export function pages() {
  const dapp = new FakeWindow(DAPP);
  const wallet = new FakeWindow(WALLET);
  const walletSeenByDapp = new WindowHandle(wallet, dapp);
  const dappSeenByWallet = new WindowHandle(dapp, wallet);
  walletSeenByDapp.back = dappSeenByWallet;
  dappSeenByWallet.back = walletSeenByDapp;
  wallet.parent = dappSeenByWallet;
  const frame: WalletFrame = { contentWindow: walletSeenByDapp, hidden: true };
  const createFrame = vi.fn((_url: string) => frame);
  const shim = installShim({ walletUrl: `${WALLET}/connector.html`, window: dapp, createFrame });
  const start = (methods: MethodTable) => startBridge({ window: wallet as BridgeWindow, methods });
  return { dapp, wallet, walletSeenByDapp, dappSeenByWallet, frame, createFrame, shim, api: shim.api, start };
}

/** A table that connects, plus `extra`. */
export const connecting = (extra: MethodTable = {}): MethodTable => ({ connect: () => undefined, ...extra });

/** The next message on `window` that answers call `id`. */
export const answerTo = (window: FakeWindow, id: number) =>
  new Promise<Record<string, unknown>>((resolve) => {
    const listener: Listener = (event) => {
      if (isTagged(event.data) && event.data.id === id) {
        window.removeEventListener("message", listener);
        resolve(event.data);
      }
    };
    window.addEventListener("message", listener);
  });

export const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));
  return { promise, resolve };
};

/** Lets every queued microtask and the next task run: no time passes for the test. */
export const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

export const rejection = async (promise: Promise<unknown>): Promise<Record<string, unknown>> => {
  try {
    await promise;
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error("the call resolved");
};
