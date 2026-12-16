import { describe, expect, it, vi } from "vitest";

import { type BridgeWindow, ConnectorError, type MethodTable, startBridge } from "../src/connector/bridge.js";
import { connectorMethods } from "../src/connector/methods.js";
import {
  API_VERSION,
  CONNECTED_METHODS,
  type ConnectedAPI,
  isTagged,
  type KeyMaterialProvider,
  notImplementedReason,
  PROVING_METHODS,
  tag,
  WALLET_KEY,
  WALLET_NAME,
  WALLET_RDNS,
} from "../src/connector/protocol.js";
import { installShim, type MessageEventLike, type WalletFrame } from "../src/connector/shim.js";

const DAPP = "http://127.0.0.1:10600";
const WALLET = "http://127.0.0.1:10610";

type Listener = (event: MessageEventLike) => void;

/** A window: its listeners, and every message delivered to it. */
class FakeWindow {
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
class WindowHandle {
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
function pages() {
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
const connecting = (extra: MethodTable = {}): MethodTable => ({ connect: () => undefined, ...extra });

/** The next message on `window` that answers call `id`. */
const answerTo = (window: FakeWindow, id: number) =>
  new Promise<Record<string, unknown>>((resolve) => {
    const listener: Listener = (event) => {
      if (isTagged(event.data) && event.data.id === id) {
        window.removeEventListener("message", listener);
        resolve(event.data);
      }
    };
    window.addEventListener("message", listener);
  });

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));
  return { promise, resolve };
};

/** Lets every queued microtask and the next task run: no time passes for the test. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

const rejection = async (promise: Promise<unknown>): Promise<Record<string, unknown>> => {
  try {
    await promise;
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error("the call resolved");
};

describe("the connector bridge", () => {
  it("puts the wallet under its key of window.midnight, frames the connector page hidden, and carries a call and its answer", async () => {
    const { dapp, api, frame, createFrame, start } = pages();
    expect(createFrame).toHaveBeenCalledWith(`${WALLET}/connector.html`);
    expect(frame.hidden).toBe(true);
    expect(dapp.midnight?.[WALLET_KEY]).toBe(api);
    expect({ rdns: api.rdns, name: api.name, apiVersion: api.apiVersion }).toEqual({ rdns: WALLET_RDNS, name: WALLET_NAME, apiVersion: API_VERSION });
    expect(api.icon.startsWith("data:image/svg+xml,")).toBe(true);

    const origins: string[] = [];
    const configuration = { indexerUri: "http://127.0.0.1:10620/graphql", indexerWsUri: "ws://127.0.0.1:10620/graphql", substrateNodeUri: "ws://node", networkId: "preprod" };
    start(
      connecting({
        connect: (args, context) => {
          origins.push(context.origin);
          expect(args).toEqual(["preprod"]);
        },
        getConfiguration: () => configuration,
        getTxHistory: (args) => args,
      }),
    );
    const connected = await api.connect("preprod");
    expect(await connected.getConfiguration()).toEqual(configuration);
    expect(await connected.getTxHistory(0, 10)).toEqual([0, 10]);
    expect(origins).toEqual([DAPP]);
  });

  it("rebuilds a refusal as an Error of type DAppConnectorAPIError with its code and reason, and anything else thrown as InternalError", async () => {
    const { api, start } = pages();
    start(
      connecting({
        getDustBalance: () => {
          throw new ConnectorError("InsufficientFunds", "the wallet holds no Dust");
        },
        getShieldedBalances: async () => {
          throw new Error("the sync failed");
        },
      }),
    );
    const connected = await api.connect("preprod");
    const refused = await rejection(connected.getDustBalance());
    expect(refused).toBeInstanceOf(Error);
    expect({ type: refused.type, code: refused.code, reason: refused.reason, message: refused.message }).toEqual({
      type: "DAppConnectorAPIError",
      code: "InsufficientFunds",
      reason: "the wallet holds no Dust",
      message: "the wallet holds no Dust",
    });
    const failed = await rejection(connected.getShieldedBalances());
    expect({ type: failed.type, code: failed.code, reason: failed.reason }).toEqual({ type: "DAppConnectorAPIError", code: "InternalError", reason: "the sync failed" });
  });

  it("ignores a call from a window other than its parent, and answers nobody when the page is not in a frame", async () => {
    const { dapp, wallet, api, start } = pages();
    const calls: string[] = [];
    start(connecting({ getConfiguration: (_args, context) => calls.push(context.origin) }));
    const connected = await api.connect("preprod");

    // Another window of the dApp's origin, and one of another origin, post well-formed calls to the wallet.
    const stranger = new FakeWindow("https://stranger.example");
    const twin = new FakeWindow(DAPP);
    wallet.deliver({ ...tag(), id: 900, method: "getConfiguration", args: [] }, stranger.origin, new WindowHandle(stranger, wallet));
    wallet.deliver({ ...tag(), id: 901, method: "getConfiguration", args: [] }, twin.origin, new WindowHandle(twin, wallet));
    await connected.getConfiguration();
    expect(calls).toEqual([DAPP]);
    expect([...dapp.received, ...stranger.received, ...twin.received].some((data) => isTagged(data) && (data.id === 900 || data.id === 901))).toBe(false);

    // A top-level connector page: its own parent. It says nothing and answers nothing.
    const alone = new FakeWindow(WALLET);
    const bridge = startBridge({ window: alone as BridgeWindow, methods: connecting() });
    expect(alone.listeners.size).toBe(0);
    alone.deliver({ ...tag(), id: 1, method: "connect", args: ["preprod"] }, WALLET, alone);
    await settle();
    expect(alone.received).toEqual([{ ...tag(), id: 1, method: "connect", args: ["preprod"] }]);
    expect(bridge.origin).toBeUndefined();
  });

  it("refuses a parent's call with an unknown method or a malformed shape InvalidRequest, ignores what has no id, and ignores its parent at another origin", async () => {
    const { dapp, wallet, walletSeenByDapp, dappSeenByWallet, api, start } = pages();
    const bridge = start(connecting());
    await api.connect("preprod");
    expect(bridge.origin).toBe(DAPP);

    const unknown = answerTo(dapp, 900);
    walletSeenByDapp.postMessage({ ...tag(), id: 900, method: "exportMnemonic", args: [] }, WALLET);
    expect(await unknown).toEqual({ ...tag(), id: 900, error: { code: "InvalidRequest", reason: "exportMnemonic is not a method of the DApp Connector API", message: "exportMnemonic is not a method of the DApp Connector API" } });

    const malformed = answerTo(dapp, 901);
    walletSeenByDapp.postMessage({ ...tag(), id: 901, method: "getConfiguration", args: "none" }, WALLET);
    expect(((await malformed).error as { code: string }).code).toBe("InvalidRequest");

    const otherVersion = answerTo(dapp, 902);
    walletSeenByDapp.postMessage({ ...tag(), version: 2, id: 902, method: "connect", args: ["preprod"] }, WALLET);
    expect(((await otherVersion).error as { code: string }).code).toBe("InvalidRequest");

    // No id, no tag, or the parent window at another origin (after a navigation): nothing is answered.
    const before = dapp.received.length;
    walletSeenByDapp.postMessage({ ...tag(), method: "connect", args: ["preprod"] }, WALLET);
    walletSeenByDapp.postMessage({ id: 903, method: "connect", args: ["preprod"] }, WALLET);
    wallet.deliver({ ...tag(), id: 904, method: "connect", args: ["preprod"] }, "https://elsewhere.example", dappSeenByWallet);
    const last = answerTo(dapp, 905);
    walletSeenByDapp.postMessage({ ...tag(), id: 905, method: "exportMnemonic", args: [] }, WALLET);
    await last;
    expect(dapp.received.slice(before).filter(isTagged).map((data) => data.id)).toEqual([905]);
  });

  it("takes no message the wallet's origin did not send from the wallet's frame", async () => {
    const { dapp, wallet, walletSeenByDapp, frame, api, start } = pages();
    const entered = deferred();
    const release = deferred<{ networkId: string }>();
    start(
      connecting({
        getConfiguration: () => {
          entered.resolve();
          return release.promise;
        },
      }),
    );
    const connected = await api.connect("preprod");
    const configuration = connected.getConfiguration();
    await entered.promise;
    const call = wallet.received.find((data) => isTagged(data) && data.method === "getConfiguration") as { id: number };

    // A forged answer and a forged "show" from another origin through the frame's window, and from another window at
    // the wallet's origin.
    const forger = new FakeWindow(WALLET);
    dapp.deliver({ ...tag(), id: call.id, result: { networkId: "forged" } }, "https://evil.example", walletSeenByDapp);
    dapp.deliver({ ...tag(), notice: "show" }, "https://evil.example", walletSeenByDapp);
    dapp.deliver({ ...tag(), id: call.id, result: { networkId: "forged" } }, WALLET, new WindowHandle(forger, dapp));
    release.resolve({ networkId: "preprod" });
    expect(await configuration).toEqual({ networkId: "preprod" });
    expect(frame.hidden).toBe(true);
  });

  it("shows the frame when the wallet asks and hides it when it asks again", async () => {
    const { frame, api, start } = pages();
    start(
      connecting({
        getDustAddress: (_args, context) => context.show(),
        getUnshieldedAddress: (_args, context) => context.hide(),
      }),
    );
    const connected = await api.connect("preprod");
    expect(frame.hidden).toBe(true);
    await connected.getDustAddress();
    expect(frame.hidden).toBe(false);
    await connected.getUnshieldedAddress();
    expect(frame.hidden).toBe(true);
  });

  it("carries a proving provider by handles: the wallet asks the dApp's key material provider, and prove takes overwriteBindingInput", async () => {
    const { api, start } = pages();
    const seen: { key: Uint8Array; preimage: unknown; location: unknown; overwrite: unknown; count: number }[] = [];
    start(
      connecting({
        getProvingProvider: ([handles], context) => ({ provingProvider: context.createProvingProvider((handles as { keyMaterial: unknown }).keyMaterial) }),
        prove: async (args, context) => {
          const [provingProvider, preimage, location, overwrite] = args;
          const material = context.keyMaterialFor(provingProvider);
          if (material === undefined) throw new ConnectorError("InvalidRequest", "unknown proving provider");
          const key = await material.getProverKey(location as string);
          seen.push({ key, preimage, location, overwrite, count: args.length });
          return Uint8Array.of(...key, ...(preimage as Uint8Array));
        },
        check: async ([provingProvider, , location], context) => {
          await context.keyMaterialFor(provingProvider)!.getZKIR(location as string);
          return [1n, undefined];
        },
      }),
    );
    const connected = await api.connect("preprod");

    const proverKey = Uint8Array.of(7, 7, 7, 7);
    const keyMaterial: KeyMaterialProvider = {
      getZKIR: vi.fn(async () => {
        throw new Error("no ZKIR for this location");
      }),
      getProverKey: vi.fn(async () => proverKey),
      getVerifierKey: vi.fn(async () => new Uint8Array()),
    };
    const proving = await connected.getProvingProvider(keyMaterial);
    const preimage = Uint8Array.of(1, 2, 3);
    const binding = 2n ** 200n + 12345n;

    const proof = await proving.prove(preimage, "increment", binding);
    expect(keyMaterial.getProverKey).toHaveBeenCalledWith("increment");
    expect([...proof]).toEqual([7, 7, 7, 7, 1, 2, 3]);
    expect(seen[0]?.location).toBe("increment");
    expect([...(seen[0]?.key ?? [])]).toEqual([7, 7, 7, 7]);
    expect(seen[0]?.preimage).toBeInstanceOf(Uint8Array);
    expect(seen[0]?.overwrite).toBe(binding);
    expect(typeof seen[0]?.overwrite).toBe("bigint");
    // The dApp's own arrays crossed as copies: neither is detached.
    expect([proverKey.byteLength, preimage.byteLength]).toEqual([4, 3]);
    expect([...proverKey]).toEqual([7, 7, 7, 7]);

    await proving.prove(preimage, "decrement", undefined);
    expect({ overwrite: seen[1]?.overwrite, count: seen[1]?.count }).toEqual({ overwrite: undefined, count: 4 });

    // The dApp's key material provider failing reaches the dApp as the wallet's failure.
    const failed = await rejection(proving.check(preimage, "reset"));
    expect({ type: failed.type, code: failed.code, reason: failed.reason }).toEqual({ type: "DAppConnectorAPIError", code: "InternalError", reason: "no ZKIR for this location" });
    expect(keyMaterial.getZKIR).toHaveBeenCalledWith("reset");
  });

  it("refuses a key material provider without its three functions before anything crosses", async () => {
    const { wallet, api, start } = pages();
    start(connecting());
    const connected = await api.connect("preprod");
    const before = wallet.received.length;
    const refused = await rejection(connected.getProvingProvider({ getZKIR: async () => new Uint8Array() } as unknown as KeyMaterialProvider));
    expect(refused.code).toBe("InvalidRequest");
    expect(wallet.received.length).toBe(before);
  });

  it("holds calls made before the wallet's page is ready, and sends them once it is", async () => {
    const { wallet, api, start } = pages();
    const connected = api.connect("preprod");
    await settle();
    expect(wallet.received).toEqual([]);
    start(connecting());
    await expect(connected).resolves.toBeDefined();
    expect(wallet.received.filter(isTagged).map((data) => data.method)).toEqual(["connect"]);
  });

  it("fails calls still waiting Disconnected when the wallet's page loads again, and every later call of that connection", async () => {
    const { api, start } = pages();
    const entered = deferred();
    const first = start(
      connecting({
        getDustBalance: () => {
          entered.resolve();
          return new Promise(() => {});
        },
        getShieldedAddresses: () => ({ shieldedAddress: "x", shieldedCoinPublicKey: "y", shieldedEncryptionPublicKey: "z" }),
        getConnectionStatus: () => ({ status: "connected", networkId: "preprod" }),
      }),
    );
    const before: ConnectedAPI = await api.connect("preprod");
    expect(await before.getConnectionStatus()).toEqual({ status: "connected", networkId: "preprod" });
    const waiting = before.getDustBalance();
    await entered.promise;

    // The frame reloads: the old page is gone, a new one posts "ready".
    first.close();
    start(connecting({ getConnectionStatus: () => ({ status: "connected", networkId: "preprod" }) }));
    const failed = await rejection(waiting);
    expect({ type: failed.type, code: failed.code }).toEqual({ type: "DAppConnectorAPIError", code: "Disconnected" });
    expect((await rejection(before.getShieldedAddresses())).code).toBe("Disconnected");
    expect(await before.getConnectionStatus()).toEqual({ status: "disconnected" });

    const after = await api.connect("preprod");
    expect(await after.getConnectionStatus()).toEqual({ status: "connected", networkId: "preprod" });
  });
});

describe("the connector page's methods", () => {
  it("refuses connect as not implemented, as example 3 shows on the wire", async () => {
    const { api, start } = pages();
    start(connectorMethods());
    const refused = await rejection(api.connect("preprod"));
    expect({ type: refused.type, code: refused.code, reason: refused.reason, message: refused.message }).toEqual({
      type: "DAppConnectorAPIError",
      code: "InvalidRequest",
      reason: "connect is not implemented by the Umbra web client yet",
      message: "connect is not implemented by the Umbra web client yet",
    });
  });

  it("refuses every ConnectedAPI method and every proving-provider method as not implemented", async () => {
    const { dapp, walletSeenByDapp, api, start } = pages();
    start({ ...connectorMethods(), connect: () => undefined });
    const connected = await api.connect("preprod");
    const call = connected as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const args: Partial<Record<string, unknown[]>> = {
      getTxHistory: [0, 10],
      getProvingProvider: [{ getZKIR: async () => new Uint8Array(), getProverKey: async () => new Uint8Array(), getVerifierKey: async () => new Uint8Array() }],
    };
    for (const method of CONNECTED_METHODS) {
      const refused = await rejection(call[method]!(...(args[method] ?? [])));
      expect({ method, code: refused.code, reason: refused.reason }).toEqual({ method, code: "InvalidRequest", reason: notImplementedReason(method) });
    }
    let id = 950;
    for (const method of PROVING_METHODS) {
      const answer = answerTo(dapp, id);
      walletSeenByDapp.postMessage({ ...tag(), id, method, args: ["pp-1", new Uint8Array(1), "increment"] }, WALLET);
      expect((await answer).error).toEqual({ code: "InvalidRequest", reason: notImplementedReason(method), message: notImplementedReason(method) });
      id += 1;
    }
  });
});
