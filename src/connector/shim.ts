/**
 * The shim a dApp's page bundles to use the Umbra web client as its wallet: it adds the wallet's connector page in an
 * iframe on the wallet's origin and puts an `InitialAPI` under the wallet's key of `window.midnight`, whose methods are
 * calls over `postMessage` (`./protocol.ts`). A dApp keeps a verbatim copy of this file and of `./protocol.ts`: it
 * imports nothing else.
 *
 *   import { installShim } from "./shim.js";
 *   installShim({ walletUrl: "https://wallet.example.org/connector.html" });
 *   const connected = await window.midnight[WALLET_KEY].connect("preprod");
 *
 * The shim posts only to the iframe's window, with the wallet's origin as the target, and takes only messages from
 * that window and that origin. The iframe is hidden until the wallet asks to be shown (to take the user's words, for
 * an approval) and hidden again when it asks. Calls made before the wallet's page says it is ready wait for it. When
 * the wallet's page loads again, or the wallet says it ended its connections (a logout), every call still waiting,
 * and every later call on a connection made before, fails `Disconnected`.
 */

import {
  apiError,
  type APIError,
  API_VERSION,
  bodyOf,
  CONNECTED_METHODS,
  type ConnectedAPI,
  type ConnectionStatus,
  type InitialAPI,
  isTagged,
  KEY_MATERIAL_CALLS,
  type KeyMaterialCall,
  type KeyMaterialProvider,
  type BridgeMethod,
  PROTOCOL_VERSION,
  type ProvingProvider,
  tag,
  WALLET_ICON,
  WALLET_KEY,
  WALLET_NAME,
  WALLET_RDNS,
  withCopiedBytes,
} from "./protocol.js";

/** A message as the page's window receives it. */
export interface MessageEventLike {
  readonly data: unknown;
  readonly origin: string;
  readonly source: unknown;
}

/** The page's window: where the wallet's messages arrive and where `midnight` is. */
export interface ShimWindow {
  midnight?: Record<string, unknown> | undefined;
  addEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
}

/** The wallet's frame: its window, and whether it is hidden. */
export interface WalletFrame {
  readonly contentWindow: { postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void } | null;
  /** A browser's `HTMLIFrameElement.hidden` may also be typed as a text (`"until-found"`); the shim writes booleans only. */
  hidden: boolean | string;
}

export interface ShimOptions {
  /** The wallet's connector page, an absolute URL; its origin is the only one the shim talks to. */
  readonly walletUrl: string;
  /** The page's window; by default the global one. */
  readonly window?: ShimWindow;
  /** Adds the wallet's frame to the page; by default a hidden iframe in the top right corner of the window, in `document.body`. */
  readonly createFrame?: (url: string) => WalletFrame;
}

export interface Shim {
  /** What the shim put under `window.midnight[WALLET_KEY]`. */
  readonly api: InitialAPI;
  readonly frame: WalletFrame;
  /** Stops listening and fails every call still waiting. */
  close(): void;
}

/**
 * A hidden iframe placed as a wallet's popup: a panel in the top right corner of the window, over the page, which
 * stays readable and usable beside it. `allow` is set before the frame navigates, when its policy is taken.
 */
function iframe(url: string): WalletFrame {
  const frame = document.createElement("iframe");
  frame.setAttribute("allow", "cross-origin-isolated");
  frame.title = WALLET_NAME;
  frame.hidden = true;
  Object.assign(frame.style, {
    position: "fixed",
    top: "12px",
    right: "12px",
    width: "min(400px, calc(100vw - 24px))",
    height: "min(620px, calc(100dvh - 24px))",
    border: "0",
    borderRadius: "18px",
    boxShadow: "0 18px 48px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(128, 128, 128, 0.35)",
    zIndex: "2147483647",
    colorScheme: "normal",
  });
  frame.src = url;
  document.body.append(frame);
  return frame;
}

const disconnected = (reason: string): APIError => apiError({ code: "Disconnected", reason });

export function installShim(options: ShimOptions): Shim {
  const win = options.window ?? (globalThis as unknown as ShimWindow);
  const walletOrigin = new URL(options.walletUrl).origin;
  if (walletOrigin === "null") throw new Error(`the wallet's URL ${options.walletUrl} has no origin`);
  const frame = (options.createFrame ?? iframe)(options.walletUrl);

  // Each "ready" notice starts a new generation: 0 until the first. A connection belongs to the generation it was made
  // in, and fails `Disconnected` once the wallet's page has loaded again.
  let generation = 0;
  /** How each generation ended, by its number: a later call of one of its connections fails with that reason. */
  const ended = new Map<number, string>();
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => (markReady = resolve));
  let refusal: APIError | undefined;
  let closed = false;
  let nextId = 1;
  let nextHandle = 1;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const keyMaterials = new Map<string, KeyMaterialProvider>();

  const post = (message: unknown, transfer: Transferable[]): void => {
    const target = frame.contentWindow;
    if (target === null) throw disconnected("the wallet's frame is no longer in the page");
    target.postMessage(message, walletOrigin, transfer);
  };

  const failAll = (error: Error): void => {
    for (const waiting of pending.values()) waiting.reject(error);
    pending.clear();
  };

  /** A call to the wallet, sent once it is ready; `owner` is the generation of the connection that makes it. */
  const request = async (method: BridgeMethod, args: unknown[], owner?: number): Promise<unknown> => {
    await ready;
    if (closed) throw disconnected("the shim was closed");
    if (refusal !== undefined) throw refusal;
    if (owner !== undefined && owner !== generation) throw disconnected(ended.get(owner) ?? "the wallet's page loaded again since this connection was made: connect again");
    const id = nextId++;
    const { value, transfer } = withCopiedBytes(args);
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        post({ ...tag(), id, method, args: value }, transfer);
      } catch (error) {
        pending.delete(id);
        reject(error as Error);
      }
    });
  };

  const provingProvider = (handle: string, owner: number): ProvingProvider => ({
    check: async (serializedPreimage, keyLocation) => (await request("check", [handle, serializedPreimage, keyLocation], owner)) as (bigint | undefined)[],
    prove: async (serializedPreimage, keyLocation, overwriteBindingInput) =>
      (await request("prove", [handle, serializedPreimage, keyLocation, overwriteBindingInput], owner)) as Uint8Array,
  });

  const connection = (owner: number): ConnectedAPI => {
    const forward = Object.fromEntries(CONNECTED_METHODS.map((method) => [method, (...args: unknown[]) => request(method, args, owner)]));
    return Object.freeze({
      ...(forward as unknown as ConnectedAPI),
      getConnectionStatus: async (): Promise<ConnectionStatus> =>
        owner === generation ? ((await request("getConnectionStatus", [], owner)) as ConnectionStatus) : { status: "disconnected" },
      getProvingProvider: async (keyMaterialProvider: KeyMaterialProvider): Promise<ProvingProvider> => {
        if (KEY_MATERIAL_CALLS.some((call) => typeof keyMaterialProvider?.[call] !== "function")) {
          throw apiError({ code: "InvalidRequest", reason: `a key material provider needs the functions ${KEY_MATERIAL_CALLS.join(", ")}` });
        }
        const keyMaterial = `kmp-${nextHandle++}`;
        keyMaterials.set(keyMaterial, keyMaterialProvider);
        try {
          const answer = (await request("getProvingProvider", [{ keyMaterial }], owner)) as { provingProvider?: unknown } | null;
          if (typeof answer?.provingProvider !== "string") throw apiError({ code: "InternalError", reason: "the wallet answered getProvingProvider without a handle" });
          return provingProvider(answer.provingProvider, owner);
        } catch (error) {
          keyMaterials.delete(keyMaterial);
          throw error;
        }
      },
    });
  };

  /** The wallet asks the dApp's key material provider for a key location's bytes. */
  const answerAsk = (ask: number, handle: unknown, call: unknown, location: unknown): void => {
    const provider = typeof handle === "string" ? keyMaterials.get(handle) : undefined;
    const reply = (answer: Record<string, unknown>, transfer: Transferable[] = []): void => {
      try {
        post({ ...tag(), ask, ...answer }, transfer);
      } catch {
        // The frame is gone: nobody waits for the answer.
      }
    };
    if (provider === undefined || !(KEY_MATERIAL_CALLS as readonly unknown[]).includes(call) || typeof location !== "string") {
      reply({ error: bodyOf(apiError({ code: "InvalidRequest", reason: `no key material provider ${String(handle)} for ${String(call)}(${String(location)})` })) });
      return;
    }
    Promise.resolve()
      .then(() => provider[call as KeyMaterialCall](location))
      .then(
        (bytes) => {
          if (!(bytes instanceof Uint8Array)) throw new Error(`the key material provider's ${String(call)}(${location}) gave no bytes`);
          const { value, transfer } = withCopiedBytes(bytes);
          reply({ result: value }, transfer);
        },
      )
      .catch((error: unknown) => reply({ error: bodyOf(error) }));
  };

  const onMessage = (event: MessageEventLike): void => {
    const source = frame.contentWindow;
    if (source === null || event.source !== source || event.origin !== walletOrigin) return;
    const data = event.data;
    if (!isTagged(data)) return;
    if (data.notice === "ready") {
      if (data.version !== PROTOCOL_VERSION) {
        refusal = apiError({ code: "InternalError", reason: `the wallet speaks connector protocol version ${data.version}, this page's shim version ${PROTOCOL_VERSION}` });
        failAll(refusal);
      } else {
        refusal = undefined;
        if (generation > 0) failAll(disconnected("the wallet's page loaded again while the call waited: connect again"));
      }
      ended.set(generation, "the wallet's page loaded again since this connection was made: connect again");
      keyMaterials.clear();
      generation += 1;
      markReady();
      return;
    }
    if (data.version !== PROTOCOL_VERSION) return;
    if (data.notice === "disconnected") {
      // A new generation, as after a reload: the connections made before are over; a new `connect` starts one.
      failAll(disconnected("the wallet ended the connection (it was logged out): connect again"));
      ended.set(generation, "the wallet ended the connection (it was logged out) since this connection was made: connect again");
      keyMaterials.clear();
      generation += 1;
      frame.hidden = true;
    } else if (data.notice === "show") frame.hidden = false;
    else if (data.notice === "hide") frame.hidden = true;
    else if (typeof data.id === "number" && ("result" in data || "error" in data)) {
      const waiting = pending.get(data.id);
      if (waiting === undefined) return;
      pending.delete(data.id);
      if ("error" in data) waiting.reject(apiError((data.error ?? {}) as { code: unknown; reason: unknown; message?: unknown }));
      else waiting.resolve(data.result);
    } else if (typeof data.ask === "number") answerAsk(data.ask, data.handle, data.call, data.location);
  };

  win.addEventListener("message", onMessage);

  const api: InitialAPI = Object.freeze({
    rdns: WALLET_RDNS,
    name: WALLET_NAME,
    icon: WALLET_ICON,
    apiVersion: API_VERSION,
    connect: async (networkId: string): Promise<ConnectedAPI> => {
      await ready;
      const owner = generation;
      await request("connect", [networkId], owner);
      return connection(owner);
    },
  });
  win.midnight ??= {};
  win.midnight[WALLET_KEY] = api;

  return {
    api,
    frame,
    close: () => {
      closed = true;
      win.removeEventListener("message", onMessage);
      markReady();
      failAll(disconnected("the shim was closed"));
      if (win.midnight?.[WALLET_KEY] === api) delete win.midnight[WALLET_KEY];
    },
  };
}
