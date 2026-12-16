/**
 * The wallet's end of the connector protocol (`./protocol.ts`), in the connector page that a dApp's page frames.
 *
 * It answers only its parent window, and never when the page is not in a frame: a call from any other window is
 * ignored. The parent's origin is taken from its first message of this protocol; a later message from another origin
 * is ignored, and every answer, ask and notice names that origin as its target. A call naming an unknown method, or a
 * malformed call that still has an id, is refused `InvalidRequest`; anything else is ignored.
 *
 * Calls are dispatched to a table of method handlers. A method with no handler is refused as not implemented.
 */

import { z } from "zod";

import {
  type BridgeMethod,
  bodyOf,
  type ErrorCode,
  errorBody,
  isBridgeMethod,
  isErrorCode,
  isTagged,
  KEY_MATERIAL_CALLS,
  type KeyMaterialCall,
  type KeyMaterialProvider,
  type Notice,
  notImplementedReason,
  PROTOCOL_VERSION,
  tag,
  withCopiedBytes,
} from "./protocol.js";

/** A refusal or failure a method handler throws; anything else thrown reaches the dApp as `InternalError`. */
export class ConnectorError extends Error {
  readonly type = "DAppConnectorAPIError";
  constructor(
    readonly code: ErrorCode,
    readonly reason: string,
  ) {
    super(reason);
    this.name = "ConnectorError";
  }
}

export interface MessageEventLike {
  readonly data: unknown;
  readonly origin: string;
  readonly source: unknown;
}

/** The connector page's window, and its parent: the dApp's page. */
export interface BridgeWindow {
  readonly parent: { postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void };
  addEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
}

/** What a method handler gets beside the call's arguments. */
export interface CallContext {
  /** The dApp's origin: every approval names it. */
  readonly origin: string;
  /** Asks the dApp's key material provider behind `handle` for a key location's bytes. */
  ask(handle: string, call: KeyMaterialCall, location: string): Promise<Uint8Array>;
  /** A new proving-provider handle standing for the dApp's key material provider `keyMaterial`. */
  createProvingProvider(keyMaterial: unknown): string;
  /** The dApp's key material provider behind a proving-provider handle, whose functions ask the dApp's page. */
  keyMaterialFor(provingProvider: unknown): KeyMaterialProvider | undefined;
  /** Asks the dApp's page to show the wallet's frame, or to hide it. */
  show(): void;
  hide(): void;
}

export type MethodHandler = (args: unknown[], context: CallContext) => unknown;

/** Handlers by method name; one missing is refused as not implemented. */
export type MethodTable = Partial<Record<BridgeMethod, MethodHandler>>;

export const notImplemented =
  (method: string): MethodHandler =>
  () => {
    throw new ConnectorError("InvalidRequest", notImplementedReason(method));
  };

export interface BridgeOptions {
  readonly window: BridgeWindow;
  readonly methods: MethodTable;
}

export interface Bridge {
  /** The parent's origin, once its first message arrived. */
  readonly origin: string | undefined;
  /** Tells the dApp's page of a change outside any call (`disconnected`); nothing is sent before its first message. */
  notify(notice: Notice): void;
  /** Stops listening; every ask still waiting fails `Disconnected`. */
  close(): void;
}

const Call = z.object({
  id: z.number().int().nonnegative(),
  method: z.string(),
  args: z.array(z.unknown()),
});

const AskAnswer = z.union([
  z.object({ ask: z.number().int(), result: z.instanceof(Uint8Array) }),
  z.object({ ask: z.number().int(), error: z.object({ code: z.string(), reason: z.string(), message: z.string().optional() }) }),
]);

const HANDLE = /^[\w.:-]{1,64}$/;

export function startBridge(options: BridgeOptions): Bridge {
  const win = options.window;
  // A page that is not in a frame is its own parent; it has nobody to answer.
  const framed = (win.parent as unknown) !== win;
  let origin: string | undefined;
  let nextAsk = 1;
  let nextProvingProvider = 1;
  const asks = new Map<number, { resolve(bytes: Uint8Array): void; reject(error: Error): void }>();
  const provingProviders = new Map<string, string>();

  const post = (message: Record<string, unknown>, targetOrigin: string, transfer: Transferable[] = []): void =>
    win.parent.postMessage({ ...tag(), ...message }, targetOrigin, transfer);

  const notice = (kind: Notice): void => {
    if (origin !== undefined) post({ notice: kind }, origin);
  };

  const ask = (handle: string, call: KeyMaterialCall, location: string): Promise<Uint8Array> => {
    const target = origin;
    if (target === undefined) return Promise.reject(new ConnectorError("InternalError", "no dApp page has called the wallet yet"));
    const id = nextAsk++;
    return new Promise((resolve, reject) => {
      asks.set(id, { resolve, reject });
      post({ ask: id, handle, call, location }, target);
    });
  };

  const context = (dapp: string): CallContext => ({
    origin: dapp,
    ask,
    createProvingProvider: (keyMaterial) => {
      if (typeof keyMaterial !== "string" || !HANDLE.test(keyMaterial)) throw new ConnectorError("InvalidRequest", "a key material handle must be a short text");
      const handle = `pp-${nextProvingProvider++}`;
      provingProviders.set(handle, keyMaterial);
      return handle;
    },
    keyMaterialFor: (provingProvider) => {
      const keyMaterial = typeof provingProvider === "string" ? provingProviders.get(provingProvider) : undefined;
      if (keyMaterial === undefined) return undefined;
      const [getZKIR, getProverKey, getVerifierKey] = KEY_MATERIAL_CALLS.map((call) => (location: string) => ask(keyMaterial, call, location));
      return { getZKIR: getZKIR!, getProverKey: getProverKey!, getVerifierKey: getVerifierKey! };
    },
    show: () => notice("show"),
    hide: () => notice("hide"),
  });

  const answer = (id: number, run: () => unknown, dapp: string): void => {
    Promise.resolve()
      .then(run)
      .then(
        (result) => {
          const { value, transfer } = withCopiedBytes(result);
          post({ id, result: value }, dapp, transfer);
        },
        (error: unknown) => post({ id, error: bodyOf(error) }, dapp),
      )
      // An answer that cannot be cloned (a function, a class instance with private state) is a wallet fault.
      .catch((error: unknown) => post({ id, error: errorBody("InternalError", `the wallet's answer could not be sent: ${(error as Error).message}`) }, dapp));
  };

  const refuse = (id: number, reason: string, dapp: string): void => post({ id, error: errorBody("InvalidRequest", reason) }, dapp);

  const onAskAnswer = (data: unknown): void => {
    const parsed = AskAnswer.safeParse(data);
    if (!parsed.success) return;
    const waiting = asks.get(parsed.data.ask);
    if (waiting === undefined) return;
    asks.delete(parsed.data.ask);
    if ("result" in parsed.data) waiting.resolve(parsed.data.result);
    else waiting.reject(new ConnectorError(isErrorCode(parsed.data.error.code) ? parsed.data.error.code : "InternalError", parsed.data.error.reason));
  };

  const onMessage = (event: MessageEventLike): void => {
    if (!framed || event.source !== win.parent) return;
    const data = event.data;
    if (!isTagged(data)) return;
    // A sandboxed page's origin is "null", which `postMessage` cannot target.
    if (origin === undefined && event.origin !== "null") origin = event.origin;
    if (event.origin !== origin) return;
    const dapp = origin;
    const id = typeof data.id === "number" && Number.isSafeInteger(data.id) && data.id >= 0 ? data.id : undefined;
    if (data.version !== PROTOCOL_VERSION) {
      if (id !== undefined) refuse(id, `the dApp's shim speaks connector protocol version ${data.version}, the wallet version ${PROTOCOL_VERSION}`, dapp);
      return;
    }
    if ("ask" in data) return onAskAnswer(data);
    if (id === undefined) return;
    const call = Call.safeParse(data);
    if (!call.success) return refuse(id, "a malformed call: it needs a method name and an array of arguments", dapp);
    const { method, args } = call.data;
    if (!isBridgeMethod(method)) return refuse(id, `${method} is not a method of the DApp Connector API`, dapp);
    const handler = options.methods[method] ?? notImplemented(method);
    answer(id, () => handler(args, context(dapp)), dapp);
  };

  if (framed) {
    win.addEventListener("message", onMessage);
    // Carries nothing, so it may go to any origin: the wallet learns the parent's origin from its first message.
    post({ notice: "ready" }, "*");
  }

  return {
    get origin() {
      return origin;
    },
    notify: notice,
    close: () => {
      win.removeEventListener("message", onMessage);
      for (const waiting of asks.values()) waiting.reject(new ConnectorError("Disconnected", "the wallet's connector page closed"));
      asks.clear();
    },
  };
}
