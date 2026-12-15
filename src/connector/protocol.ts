/**
 * The protocol between the wallet's connector page, in an iframe on the wallet's origin, and the shim on a dApp's page
 * that stands for the wallet in `window.midnight`. Both ends use this file, and a dApp keeps a verbatim copy of it
 * beside the shim: it holds types, constants and small pure helpers only, and imports nothing.
 *
 * Every message is an object tagged with `channel` and `version`; anything else on `postMessage` is not this protocol.
 *
 * ```text
 * shim → wallet   call          { id, method, args }
 * wallet → shim   answer        { id, result } | { id, error: { code, reason, message } }
 * wallet → shim   ask           { ask, handle, call, location }      key material from a dApp's KeyMaterialProvider
 * shim → wallet   ask answer    { ask, result: Uint8Array } | { ask, error: { code, reason, message } }
 * wallet → shim   notice        { notice: "ready" | "show" | "hide" | "disconnected" }
 * ```
 *
 * Objects that hold functions cannot cross `postMessage`, so they cross as handles: `getProvingProvider` takes
 * `{ keyMaterial: <handle> }` and answers `{ provingProvider: <handle> }`; `check` and `prove` are calls whose first
 * argument is that proving-provider handle. Byte arrays cross as copies whose buffers are transferred, so the sender's
 * own arrays stay usable.
 *
 * The types below follow `@midnightntwrk/dapp-connector-api` 4.1.0, copied so that neither end needs that package.
 */

/** Tags every message of this protocol. */
export const CHANNEL = "umbra-dapp-connector";

/** Raised when a message's shape or meaning changes; each end ignores or refuses messages of another version. */
export const PROTOCOL_VERSION = 1;

/** The key of `window.midnight` the shim puts the wallet under. */
export const WALLET_KEY = "d400b162-e8f9-43a7-bbbc-4d0681d1e6a5";

export const WALLET_RDNS = "io.github.midnight-experiments.umbra-web-client";

export const WALLET_NAME = "Umbra web client";

/** The version of `@midnightntwrk/dapp-connector-api` the wallet implements. */
export const API_VERSION = "4.1.0";

const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0000FE"/>' +
  '<g fill="#FFFFFF" transform="translate(10 10) scale(0.12827)"><path d="m171.51,0C76.79,0,0,76.79,0,171.51s76.79,' +
  "171.51,171.51,171.51,171.51-76.79,171.51-171.51S266.23,0,171.51,0Zm0,311.39c-77.13,0-139.88-62.75-139.88-139.88S94.37," +
  '31.62,171.51,31.62s139.88,62.75,139.88,139.88-62.75,139.88-139.88,139.88Z"/><rect x="155.41" y="155.41" width="32.2" ' +
  'height="32.2"/><rect x="155.41" y="104.58" width="32.2" height="32.2"/><rect x="155.41" y="53.75" width="32.2" ' +
  'height="32.2"/></g></svg>';

/** The wallet's icon as a data URL, so the dApp's page loads nothing from the wallet's origin to show it. */
export const WALLET_ICON = `data:image/svg+xml,${encodeURIComponent(ICON_SVG)}`;

// ── the DApp Connector API 4.1.0 ────────────────────────────────────────────────────────────────────────────────

export const ERROR_CODES = ["InternalError", "Rejected", "InvalidRequest", "PermissionRejected", "Disconnected", "InsufficientFunds"] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** The error a dApp receives: an `Error` told apart by `type`, not by its class. */
export type APIError = Error & { type: "DAppConnectorAPIError"; code: ErrorCode; reason: string };

export type TokenType = string;
export type DesiredOutput = { kind: "shielded" | "unshielded"; type: TokenType; value: bigint; recipient: string };
export type DesiredInput = { kind: "shielded" | "unshielded"; type: TokenType; value: bigint };
export type ExecutionStatus = Record<number, "Success" | "Failure">;
export type TxStatus =
  | { status: "finalized"; executionStatus: ExecutionStatus }
  | { status: "confirmed"; executionStatus: ExecutionStatus }
  | { status: "pending" }
  | { status: "discarded" };
export type HistoryEntry = { txHash: string; txStatus: TxStatus };
export type SignDataOptions = { encoding: "hex" | "base64" | "text"; keyType: "unshielded" };
export type Signature = { scheme?: "ecdsa_secp256k1_sha256" | "schnorr_bip340"; data: string; signature: string; verifyingKey: string };
export type Configuration = { indexerUri: string; indexerWsUri: string; proverServerUri?: string | undefined; substrateNodeUri: string; networkId: string };
export type ConnectionStatus = { status: "connected"; networkId: string } | { status: "disconnected" };

export type KeyMaterialProvider = {
  getZKIR(circuitKeyLocation: string): Promise<Uint8Array>;
  getProverKey(circuitKeyLocation: string): Promise<Uint8Array>;
  getVerifierKey(circuitKeyLocation: string): Promise<Uint8Array>;
};

export type ProvingProvider = {
  check(serializedPreimage: Uint8Array, keyLocation: string): Promise<(bigint | undefined)[]>;
  prove(serializedPreimage: Uint8Array, keyLocation: string, overwriteBindingInput?: bigint): Promise<Uint8Array>;
};

export type WalletConnectedAPI = {
  getShieldedBalances(): Promise<Record<TokenType, bigint>>;
  getUnshieldedBalances(): Promise<Record<TokenType, bigint>>;
  getDustBalance(): Promise<{ cap: bigint; balance: bigint }>;
  getShieldedAddresses(): Promise<{ shieldedAddress: string; shieldedCoinPublicKey: string; shieldedEncryptionPublicKey: string }>;
  getUnshieldedAddress(): Promise<{ unshieldedAddress: string }>;
  getDustAddress(): Promise<{ dustAddress: string }>;
  getTxHistory(pageNumber: number, pageSize: number): Promise<HistoryEntry[]>;
  balanceUnsealedTransaction(tx: string, options?: { payFees?: boolean }): Promise<{ tx: string }>;
  balanceSealedTransaction(tx: string, options?: { payFees?: boolean }): Promise<{ tx: string }>;
  makeTransfer(desiredOutputs: DesiredOutput[], options?: { payFees?: boolean }): Promise<{ tx: string }>;
  makeIntent(desiredInputs: DesiredInput[], desiredOutputs: DesiredOutput[], options: { intentId: number | "random"; payFees: boolean }): Promise<{ tx: string }>;
  signData(data: string, options: SignDataOptions): Promise<Signature>;
  submitTransaction(tx: string): Promise<void>;
  getProvingProvider(keyMaterialProvider: KeyMaterialProvider): Promise<ProvingProvider>;
  getConfiguration(): Promise<Configuration>;
  getConnectionStatus(): Promise<ConnectionStatus>;
};

export type HintUsage = { hintUsage(methodNames: Array<keyof WalletConnectedAPI>): Promise<void> };
export type ConnectedAPI = WalletConnectedAPI & HintUsage;

export type InitialAPI = {
  rdns: string;
  name: string;
  icon: string;
  apiVersion: string;
  connect: (networkId: string) => Promise<ConnectedAPI>;
};

// ── method names ────────────────────────────────────────────────────────────────────────────────────────────────

/** The methods of a `ConnectedAPI`. */
export const CONNECTED_METHODS = [
  "getShieldedBalances",
  "getUnshieldedBalances",
  "getDustBalance",
  "getShieldedAddresses",
  "getUnshieldedAddress",
  "getDustAddress",
  "getTxHistory",
  "balanceUnsealedTransaction",
  "balanceSealedTransaction",
  "makeTransfer",
  "makeIntent",
  "signData",
  "submitTransaction",
  "getProvingProvider",
  "getConfiguration",
  "getConnectionStatus",
  "hintUsage",
] as const satisfies readonly (keyof ConnectedAPI)[];
export type ConnectedMethod = (typeof CONNECTED_METHODS)[number];

/** `connect` and every `ConnectedAPI` method: the connector methods a call can name. */
export const CONNECTOR_METHODS = ["connect", ...CONNECTED_METHODS] as const;
export type ConnectorMethod = (typeof CONNECTOR_METHODS)[number];

/** The methods of a proving provider, called with its handle as the first argument. */
export const PROVING_METHODS = ["check", "prove"] as const;
export type ProvingMethod = (typeof PROVING_METHODS)[number];

/** Every method a call can name. */
export const BRIDGE_METHODS = [...CONNECTOR_METHODS, ...PROVING_METHODS] as const;
export type BridgeMethod = (typeof BRIDGE_METHODS)[number];

/** What the wallet may ask a dApp's `KeyMaterialProvider` for. */
export const KEY_MATERIAL_CALLS = ["getZKIR", "getProverKey", "getVerifierKey"] as const;
export type KeyMaterialCall = (typeof KEY_MATERIAL_CALLS)[number];

// ── messages ────────────────────────────────────────────────────────────────────────────────────────────────────

export type Tag = { channel: typeof CHANNEL; version: number };

/** A refusal or failure as it crosses: `message` is what the rebuilt `Error` says. */
export type ErrorBody = { code: ErrorCode; reason: string; message: string };

export type CallMessage = Tag & { id: number; method: BridgeMethod; args: unknown[] };
export type ResultMessage = Tag & { id: number; result: unknown };
export type ErrorMessage = Tag & { id: number; error: ErrorBody };
export type AnswerMessage = ResultMessage | ErrorMessage;

export type AskMessage = Tag & { ask: number; handle: string; call: KeyMaterialCall; location: string };
export type AskResultMessage = Tag & { ask: number; result: Uint8Array };
export type AskErrorMessage = Tag & { ask: number; error: ErrorBody };
export type AskAnswerMessage = AskResultMessage | AskErrorMessage;

/**
 * `ready`: the connector page listens; it carries nothing and goes to any origin, since the wallet learns the page's
 * origin only from the page's first message. `show` / `hide`: the wallet has a screen for the user, or no longer.
 * `disconnected`: the wallet ended every connection (it was logged out); calls still waiting fail `Disconnected`, and so
 * does every later call of a connection made before. A shim that does not know it ignores it.
 */
export type Notice = "ready" | "show" | "hide" | "disconnected";
export type NoticeMessage = Tag & { notice: Notice };

/** The first argument of `getProvingProvider` as it crosses, and its answer. */
export type KeyMaterialHandle = { keyMaterial: string };
export type ProvingProviderHandle = { provingProvider: string };

/** `check`'s and `prove`'s arguments as they cross. */
export type CheckArgs = [provingProvider: string, serializedPreimage: Uint8Array, keyLocation: string];
export type ProveArgs = [provingProvider: string, serializedPreimage: Uint8Array, keyLocation: string, overwriteBindingInput: bigint | undefined];

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────

export const tag = (): Tag => ({ channel: CHANNEL, version: PROTOCOL_VERSION });

/** An object with this protocol's channel, of any version. */
export const isTagged = (data: unknown): data is Tag & Record<string, unknown> =>
  typeof data === "object" && data !== null && (data as { channel?: unknown }).channel === CHANNEL && typeof (data as { version?: unknown }).version === "number";

export const isErrorCode = (value: unknown): value is ErrorCode => typeof value === "string" && (ERROR_CODES as readonly string[]).includes(value);

export const isBridgeMethod = (value: unknown): value is BridgeMethod => typeof value === "string" && (BRIDGE_METHODS as readonly string[]).includes(value);

export const errorBody = (code: ErrorCode, reason: string): ErrorBody => ({ code, reason, message: reason });

/** The `Error` a dApp receives for an error body. */
export function apiError(body: { code: unknown; reason: unknown; message?: unknown }): APIError {
  const code = isErrorCode(body.code) ? body.code : "InternalError";
  const reason = typeof body.reason === "string" ? body.reason : String(body.reason);
  const message = typeof body.message === "string" && body.message !== "" ? body.message : reason;
  return Object.assign(new Error(message), { type: "DAppConnectorAPIError" as const, code, reason });
}

/** An error body for anything thrown: a connector error keeps its code and reason, anything else is `InternalError`. */
export function bodyOf(error: unknown): ErrorBody {
  const { code, reason, message } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; reason?: unknown; message?: unknown };
  const text = typeof message === "string" && message !== "" ? message : undefined;
  if (isErrorCode(code)) {
    const why = typeof reason === "string" ? reason : (text ?? code);
    return { code, reason: why, message: text ?? why };
  }
  return errorBody("InternalError", text ?? String(error));
}

/**
 * The value with every byte array in it (in arrays and plain objects) replaced by a copy, and the copies' buffers to
 * transfer. `new Uint8Array(bytes)` always copies into a fresh buffer of the exact length; `slice` would not on a
 * `Buffer`, whose `slice` is a view on the same memory.
 */
export function withCopiedBytes<T>(value: T): { value: T; transfer: ArrayBuffer[] } {
  const transfer: ArrayBuffer[] = [];
  const copy = (item: unknown): unknown => {
    if (item instanceof Uint8Array) {
      const bytes = new Uint8Array(item);
      transfer.push(bytes.buffer);
      return bytes;
    }
    if (Array.isArray(item)) return item.map(copy);
    if (typeof item === "object" && item !== null && Object.getPrototypeOf(item) === Object.prototype) {
      return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, copy(entry)]));
    }
    return item;
  };
  return { value: copy(value) as T, transfer };
}

/** The wallet's reason for a method it does not implement. */
export const notImplementedReason = (method: string): string => `${method} is not implemented by the Umbra web client yet`;
