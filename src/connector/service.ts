/**
 * The connector service: what the wallet answers a dApp's calls with, apart from the bridge that carries them
 * (`./bridge.ts`) and the screens that draw the wallet's words field and approvals (`./page.ts`). It takes the wallet
 * as a narrow interface (`ConnectorWallet`) and the approvals as an object (`Approvals`), so that it runs without a
 * browser.
 *
 * - **A connection** begins with an approved `connect` and ends with the wallet's logout (`disconnect`). Every method
 *   but `connect`, `getConnectionStatus` and `hintUsage` needs one: without it the call fails `Disconnected`. A logout
 *   fails every call still waiting `Disconnected`, approvals included.
 * - **Approvals** name the dApp's origin; the call goes on only after the user's choice, and a refusal is `Rejected`.
 *   The wallet's frame is shown while a screen of the wallet waits for the user, and hidden after.
 * - **Transactions returned** to the connection (`ReturnedTransactions`) are submitted without an approval; any other
 *   transaction asks for one.
 * - **Proving** a dApp's circuits needs no approval. The dApp's key material is asked of its page once per proving
 *   provider, key location and piece (ZKIR for a check, the two keys too for a proof), handed to the wallet, and kept
 *   there for the connection only; the wallet's own key locations never ask the page.
 */

import { bech32m } from "@scure/base";

import { prefixFor } from "../keys.js";
import { fromHex, toHex } from "../lib/bytes.js";
import { CircuitProver, type MaterialCall } from "../prove/circuits.js";
import { type BalanceReview, dustText } from "../send/balance.js";
import { decodeShieldedAddress } from "../send/shielded.js";
import type { WalletView } from "../wallet.js";
import type { Approvals } from "./approvals.js";
import { type CallContext, ConnectorError, type MethodHandler } from "./bridge.js";
import { type Configuration, type ConnectionStatus, notImplementedReason } from "./protocol.js";

/** The settings the service answers from: Config's UmbraDB server, network and node, as absolute URLs. */
export interface ConnectorConfig {
  readonly server: string;
  readonly network: string;
  /** Empty when none is set. */
  readonly node: string;
}

/** A shielded transfer of one output, in base units. */
export interface TransferOrder {
  readonly type: string;
  readonly amount: bigint;
  readonly to: string;
}

/** The wallet as the connector reaches it: its worker behind the connector page, or a stand-in. */
export interface ConnectorWallet {
  /** Whether a wallet is open. */
  readonly isOpen: boolean;
  /**
   * Opens the wallet: asks the user for its words on the wallet's screen, opens it, and starts a sync without waiting
   * for its end. An opening under way is joined. Rejects `Rejected` when the user closes the screen.
   */
  open(): Promise<void>;
  /** The wallet now, without waiting for a sync: its addresses. */
  view(): Promise<WalletView>;
  /**
   * The wallet as of its last sync, once the sync under way has ended; `InternalError` "the wallet has not synced yet"
   * when none has passed and none runs.
   */
  synced(): Promise<WalletView>;
  /** Whether the wallet's coins can pay `order` now; `InsufficientFunds` when they cannot. Nothing is built. */
  checkTransfer(order: TransferOrder): Promise<void>;
  /** The transfer built, proved, its fee paid and checked: the finished transaction, not submitted. */
  makeTransfer(order: TransferOrder): Promise<Uint8Array>;
  /**
   * Submits a finished transaction to the node, resolving when the node client resolves (at finality, or in a block
   * when finality does not come in time). `refused` is the node's own refusal, in its words.
   */
  submit(transaction: Uint8Array): Promise<{ readonly refused?: string }>;
  /**
   * A dApp's proven, unbound transaction read, checked and its Dust fee priced, once the sync under way has ended;
   * nothing is proved. The Dust it pays with is held until `finishBalance` or `dropBalance` takes the review's id.
   * Fails `InvalidRequest` for a transaction it cannot balance, `InsufficientFunds` without Dust to pay.
   */
  draftBalance(transaction: Uint8Array): Promise<BalanceReview>;
  /** The drafted balance proved, merged with the dApp's transaction, bound and checked: returned, not submitted. */
  finishBalance(id: string): Promise<Uint8Array>;
  /** A drafted balance dropped: its Dust is free again. */
  dropBalance(id: string): Promise<void>;
  /** Frees every coin that the transactions handed out hold: their connection ended. */
  releaseHolds(): Promise<void>;
  /** Keeps a piece of a dApp's key material for a key location under its proving provider's `key`. */
  giveCircuitMaterial(key: string, location: string, call: MaterialCall, bytes: Uint8Array): Promise<void>;
  /** A check, or a proof, of any key location, made where Config and the page allow. */
  checkCircuit(request: CircuitCall): Promise<(bigint | undefined)[]>;
  proveCircuit(request: CircuitCall & { readonly overwriteBindingInput: bigint | undefined }): Promise<Uint8Array>;
  /** Drops every dApp's key material: the connection ended. */
  forgetCircuits(): Promise<void>;
}

/** A check or a proof a dApp asks for: its proving provider's key, the key location and the proof's input. */
export interface CircuitCall {
  readonly key: string;
  readonly location: string;
  readonly preimage: Uint8Array;
}

/** The transactions a connection's own calls returned, which it submits without an approval. */
export class ReturnedTransactions {
  readonly #held = new Set<string>();

  /** Records a transaction this connection returned, as hex (a `0x` and the case are ignored). */
  add(transaction: string): void {
    this.#held.add(normalHex(transaction));
  }

  has(transaction: string): boolean {
    return this.#held.has(normalHex(transaction));
  }
}

const normalHex = (hex: string): string => hex.replace(/^0x/i, "").toLowerCase();

export interface Connection {
  /** Tells this connection's key material apart from an earlier one's. */
  readonly id: number;
  readonly networkId: string;
  readonly returned: ReturnedTransactions;
  /** The dApp's key material handed to the wallet, by proving provider, key location and piece. */
  readonly material: Map<string, Promise<void>>;
}

/** What a handler of a connected method gets beside the call's arguments. */
export interface ConnectedCall {
  readonly context: CallContext;
  readonly connection: Connection;
  readonly wallet: ConnectorWallet;
  readonly config: ConnectorConfig;
  /** Shows an approval that names the dApp's origin; resolves once approved, fails `Rejected` once refused. */
  approve(title: string, lines: readonly string[]): Promise<void>;
}

export type ConnectedHandler = (args: unknown[], call: ConnectedCall) => unknown;

export interface ConnectorServiceOptions {
  readonly wallet: ConnectorWallet;
  readonly approvals: Approvals;
  /** Read at each call: Config can change between calls. */
  readonly config: () => ConnectorConfig;
}

/**
 * The path of the official indexer's GraphQL API, over HTTP and WebSocket alike, which an UmbraDB server answers with a
 * refusal naming itself: one GraphQL error to a query, a close with code 4400 to a socket.
 */
export const GRAPHQL_PATH = "/api/v4/graphql";

export class ConnectorService {
  readonly #options: ConnectorServiceOptions;
  #connection: Connection | undefined;
  /** Calls under way, each failed with the logout's error. */
  readonly #waiting = new Set<(error: Error) => void>();
  /** Screens of the wallet waiting for the user: the frame is shown while one does. */
  #screens = 0;
  #connections = 0;

  constructor(options: ConnectorServiceOptions) {
    this.#options = options;
  }

  get connection(): Connection | undefined {
    return this.#connection;
  }

  /**
   * Ends the connection: every call under way fails `Disconnected` with `reason`, every approval is refused, and
   * every later call but `connect` fails `Disconnected` until a new connection.
   */
  disconnect(reason: string): void {
    this.#connection = undefined;
    // What this connection's returned transactions hold is free for the next one.
    void this.#options.wallet.releaseHolds().catch(() => undefined);
    // And the key material it gave is dropped.
    void this.#options.wallet.forgetCircuits().catch(() => undefined);
    this.#options.approvals.clear("Disconnected", reason);
    const waiting = [...this.#waiting];
    this.#waiting.clear();
    for (const fail of waiting) fail(new ConnectorError("Disconnected", reason));
  }

  /** `work`'s result, or the logout's `Disconnected` once the wallet is logged out while it runs. */
  #guard<T>(work: () => T | Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#waiting.add(reject);
      Promise.resolve()
        .then(work)
        .then(resolve, reject)
        .finally(() => this.#waiting.delete(reject));
    });
  }

  /** Runs `body` with the wallet's frame shown, and hides it after when no other screen waits. */
  async #onScreen<T>(context: CallContext, body: () => Promise<T>): Promise<T> {
    if (this.#screens++ === 0) context.show();
    try {
      return await body();
    } finally {
      if (--this.#screens === 0) context.hide();
    }
  }

  #approve(context: CallContext, title: string, lines: readonly string[]): Promise<void> {
    return this.#onScreen(context, async () => {
      const approved = await this.#options.approvals.ask({ origin: context.origin, title, lines });
      if (!approved) throw new ConnectorError("Rejected", `the user refused: ${title.toLowerCase()}`);
    });
  }

  /** A method handler that needs a connection, fails `Disconnected` at a logout, and reaches the wallet. */
  connected(handler: ConnectedHandler): MethodHandler {
    return (args, context) => {
      const connection = this.#connection;
      if (connection === undefined) throw new ConnectorError("Disconnected", "the wallet is not connected to this page: call connect first");
      const call: ConnectedCall = {
        context,
        connection,
        wallet: this.#options.wallet,
        config: this.#options.config(),
        approve: (title, lines) => this.#approve(context, title, lines),
      };
      return this.#guard(() => handler(args, call));
    };
  }

  /**
   * Opens the wallet if none is open (the user types the words in the wallet's frame), then asks the user to approve
   * the connection, naming the dApp's origin and the network. A network other than Config's is refused before
   * anything is shown.
   */
  readonly connect: MethodHandler = ([networkId], context) => {
    if (typeof networkId !== "string" || networkId === "") throw new ConnectorError("InvalidRequest", "connect takes a network id");
    const { network } = this.#options.config();
    if (networkId !== network) throw new ConnectorError("InvalidRequest", `the dApp asks for the network ${networkId}, and the wallet is set to ${network}`);
    const wallet = this.#options.wallet;
    return this.#guard(() =>
      this.#onScreen(context, async () => {
        if (!wallet.isOpen) await wallet.open();
        await this.#approve(context, "Connect", [
          `${context.origin} asks to connect to this wallet on ${network}.`,
          "It will see the wallet's addresses and balances, and ask again before each transaction.",
        ]);
        // A connection made again keeps the transactions it was returned.
        this.#connection ??= { id: ++this.#connections, networkId: network, returned: new ReturnedTransactions(), material: new Map() };
      }),
    );
  };

  readonly getConnectionStatus: MethodHandler = (): ConnectionStatus =>
    this.#connection === undefined ? { status: "disconnected" } : { status: "connected", networkId: this.#connection.networkId };

  /** Approvals are asked per call, whatever the dApp hints. */
  readonly hintUsage: MethodHandler = () => undefined;
}

// ── the connected methods ───────────────────────────────────────────────────────────────────────────────────────

/** A URL of Config's, checked as midnight-js checks a wallet's; a refusal names the setting, never its value, which can hold a token. */
const configUrl = (field: string, value: string, schemes: readonly string[]): URL => {
  const url = value.trim() === value && URL.canParse(value) ? new URL(value) : undefined;
  if (url === undefined || !schemes.includes(url.protocol) || url.hostname === "") {
    throw new ConnectorError("InternalError", `the wallet's ${field} ${value === "" ? "is not set" : `is not a ${schemes.join(" or ")} URL with a host`}`);
  }
  return url;
};

/** The official indexer's GraphQL paths on Config's UmbraDB server, which refuses them plainly; Config's node and network. */
export const getConfiguration: ConnectedHandler = (_args, { config }): Configuration => {
  const server = configUrl("UmbraDB server", config.server, ["http:", "https:"]);
  const base = `${server.host}${server.pathname.replace(/\/+$/, "")}`;
  const secure = server.protocol === "https:";
  configUrl("node", config.node, ["ws:", "wss:", "http:", "https:"]);
  return {
    indexerUri: `${secure ? "https" : "http"}://${base}${GRAPHQL_PATH}`,
    indexerWsUri: `${secure ? "wss" : "ws"}://${base}${GRAPHQL_PATH}`,
    substrateNodeUri: config.node,
    networkId: config.network,
  };
};

/** The shielded address, and its two keys as the wallet SDK writes them in Bech32m. */
export const getShieldedAddresses: ConnectedHandler = async (_args, { wallet }) => {
  const view = await wallet.view();
  const bytes = bech32m.fromWords(bech32m.decode(view.addresses.shielded as `${string}1${string}`, false).words);
  const encode = (type: string, data: Uint8Array): string => bech32m.encode(prefixFor(type, view.network), bech32m.toWords(data), false);
  return {
    shieldedAddress: view.addresses.shielded,
    shieldedCoinPublicKey: encode("shield-cpk", bytes.subarray(0, 32)),
    shieldedEncryptionPublicKey: encode("shield-epk", bytes.subarray(32, 64)),
  };
};

export const getDustAddress: ConnectedHandler = async (_args, { wallet }) => {
  const dust = (await wallet.view()).addresses.dust;
  if (dust === null) throw new ConnectorError("InternalError", "the wallet was opened from a Zswap seed: it has no Dust key");
  return { dustAddress: dust };
};

export const getUnshieldedAddress: ConnectedHandler = async (_args, { wallet }) => {
  const unshielded = (await wallet.view()).addresses.unshielded;
  if (unshielded === null) throw new ConnectorError("InternalError", "the wallet was opened from a Zswap seed: it has no unshielded key");
  return { unshieldedAddress: unshielded };
};

export const getShieldedBalances: ConnectedHandler = async (_args, { wallet }): Promise<Record<string, bigint>> => {
  const view = await wallet.synced();
  return Object.fromEntries(view.shielded.balances.map((b) => [b.type, BigInt(b.value)]));
};

export const getDustBalance: ConnectedHandler = async (_args, { wallet }) => {
  const dust = (await wallet.synced()).dust;
  if (dust === null) throw new ConnectorError("InternalError", "the wallet was opened from a Zswap seed: it has no Dust key");
  return { cap: BigInt(dust.cap), balance: BigInt(dust.balance) };
};

/**
 * Submits to Config's node. A transaction this connection's calls returned goes at once; any other asks for an
 * approval first. The node's refusal is `InvalidRequest` in the node's words.
 */
export const submitTransaction: ConnectedHandler = async ([tx], { context, connection, wallet, approve }) => {
  if (typeof tx !== "string" || !/^(0x)?([0-9a-fA-F]{2})+$/.test(tx)) throw new ConnectorError("InvalidRequest", "submitTransaction takes a serialized transaction as hex");
  const bytes = fromHex(normalHex(tx));
  if (!connection.returned.has(tx)) {
    await approve("Submit a transaction", [
      `${context.origin} asks to submit a transaction of ${bytes.length.toLocaleString("en-US")} bytes that this wallet did not build for it.`,
      "The wallet cannot show what it does; submit it only if you trust this page.",
    ]);
  }
  const { refused } = await wallet.submit(bytes);
  if (refused !== undefined) throw new ConnectorError("InvalidRequest", refused);
};

const outputText = (value: unknown): string => (typeof value === "bigint" ? value.toString() : String(value));

/** One shielded output, built, proved and its fee paid, returned unsubmitted after an approval. */
export const makeTransfer: ConnectedHandler = async ([outputs, options], { context, connection, config, wallet, approve }) => {
  if (!Array.isArray(outputs)) throw new ConnectorError("InvalidRequest", "makeTransfer takes a list of outputs");
  if (typeof options === "object" && options !== null && (options as { payFees?: unknown }).payFees === false) {
    throw new ConnectorError("InvalidRequest", notImplementedReason("makeTransfer with payFees: false"));
  }
  if (outputs.length === 0) throw new ConnectorError("InvalidRequest", "makeTransfer needs one output");
  if (outputs.length > 1) throw new ConnectorError("InvalidRequest", notImplementedReason(`makeTransfer with ${outputs.length} outputs`));
  const output = outputs[0] as { kind?: unknown; type?: unknown; value?: unknown; recipient?: unknown } | null;
  if (typeof output !== "object" || output === null) throw new ConnectorError("InvalidRequest", "an output of makeTransfer is an object");
  if (output.kind === "unshielded") throw new ConnectorError("InvalidRequest", notImplementedReason("makeTransfer with an unshielded output"));
  if (output.kind !== "shielded") throw new ConnectorError("InvalidRequest", `an output's kind is shielded or unshielded, not ${outputText(output.kind)}`);
  if (typeof output.type !== "string" || !/^[0-9a-fA-F]{64}$/.test(output.type)) throw new ConnectorError("InvalidRequest", "an output's type is a token type of 64 hex digits");
  if (typeof output.value !== "bigint" || output.value <= 0n) throw new ConnectorError("InvalidRequest", "an output's value is a positive bigint");
  if (typeof output.recipient !== "string") throw new ConnectorError("InvalidRequest", "an output's recipient is a shielded address");
  try {
    decodeShieldedAddress(output.recipient, config.network);
  } catch (error) {
    throw new ConnectorError("InvalidRequest", `the recipient is not a shielded address of ${config.network}: ${(error as Error).message}`);
  }
  const order: TransferOrder = { type: output.type.toLowerCase(), amount: output.value, to: output.recipient.trim() };
  await wallet.checkTransfer(order);
  await approve("Transfer", [
    `${context.origin} asks this wallet to build a transfer and hand it back unsubmitted.`,
    `Pays ${order.amount.toString()} base units of the token ${order.type} to ${order.to}.`,
    "The fee is paid in DUST from this wallet.",
  ]);
  const tx = toHex(await wallet.makeTransfer(order));
  connection.returned.add(tx);
  return { tx };
};

/** The approval's fee: what the Dust the transaction carries pays of it, and what this wallet pays. */
function feeText(review: BalanceReview): string {
  const fee = BigInt(review.fee);
  const carried = BigInt(review.carried);
  if (carried === 0n) return `The fee is ${dustText(fee)} DUST, paid from this wallet.`;
  if (carried >= fee) return `The fee is ${dustText(fee)} DUST, paid by the Dust the transaction carries: none from this wallet.`;
  return `The fee is ${dustText(fee)} DUST: ${dustText(carried)} DUST paid by the Dust the transaction carries, ${dustText(fee - carried)} DUST from this wallet.`;
}

/**
 * A dApp's proven, unbound transaction with its Dust fee paid by an intent of its own, bound, returned unsubmitted as
 * hex without `0x` after an approval that shows what it does and costs. A refusal of the approval frees the Dust. When
 * the Dust the transaction carries pays the whole fee, no intent is added: it is bound as it is.
 */
export const balanceUnsealedTransaction: ConnectedHandler = async ([tx, options], { context, connection, wallet, approve }) => {
  if (typeof tx !== "string" || !/^(0x)?([0-9a-fA-F]{2})+$/.test(tx)) throw new ConnectorError("InvalidRequest", "balanceUnsealedTransaction takes a serialized transaction as hex");
  if (typeof options === "object" && options !== null && (options as { payFees?: unknown }).payFees === false) {
    throw new ConnectorError("InvalidRequest", notImplementedReason("balanceUnsealedTransaction with payFees: false"));
  }
  const review = await wallet.draftBalance(fromHex(normalHex(tx)));
  try {
    await approve("Balance a transaction", [
      BigInt(review.carried) < BigInt(review.fee)
        ? `${context.origin} asks this wallet to pay the fee of a transaction it built, and to hand it back unsubmitted.`
        : `${context.origin} asks this wallet to complete a transaction it built, and to hand it back unsubmitted.`,
      ...review.deploys.map((address) => `Deploys the contract ${address}.`),
      ...review.calls.map((call) => `Calls ${call.entryPoint} on the contract ${call.address}.`),
      `${feeText(review)} No other token leaves this wallet or comes back to it.`,
    ]);
  } catch (error) {
    await wallet.dropBalance(review.id).catch(() => undefined);
    throw error;
  }
  const balanced = toHex(await wallet.finishBalance(review.id));
  connection.returned.add(balanced);
  return { tx: balanced };
};

// ── proving ─────────────────────────────────────────────────────────────────────────────────────────────────────

const PIECES: Readonly<Record<MaterialCall, string>> = { getZKIR: "ZKIR", getProverKey: "prover key", getVerifierKey: "verifier key" };

/** A proving provider standing for the dApp's key material provider: its handle. No approval: it reveals nothing. */
export const getProvingProvider: ConnectedHandler = ([handles], { context }) => {
  const keyMaterial = typeof handles === "object" && handles !== null ? (handles as { keyMaterial?: unknown }).keyMaterial : undefined;
  return { provingProvider: context.createProvingProvider(keyMaterial) };
};

/** A check's or a proof's arguments, checked: the proving provider is one this page got. */
function circuitCall(provingProvider: unknown, preimage: unknown, location: unknown, { context, connection }: ConnectedCall): CircuitCall & { readonly provingProvider: string } {
  if (typeof provingProvider !== "string" || context.keyMaterialFor(provingProvider) === undefined) {
    throw new ConnectorError("InvalidRequest", `${String(provingProvider)} is not a proving provider this page got from the wallet`);
  }
  if (!(preimage instanceof Uint8Array)) throw new ConnectorError("InvalidRequest", "a proof's input is a serialized preimage, a Uint8Array");
  if (typeof location !== "string" || location === "") throw new ConnectorError("InvalidRequest", "a key location is a text");
  return { provingProvider, key: `${connection.id}/${provingProvider}`, location, preimage };
}

/**
 * Hands the wallet the pieces of a dApp's key material it does not hold yet for a key location, each asked of the
 * dApp's page once per connection; nothing for the wallet's own key locations.
 */
async function provide(call: ConnectedCall, request: CircuitCall & { readonly provingProvider: string }, pieces: readonly MaterialCall[]): Promise<void> {
  if (CircuitProver.own(request.location)) return;
  const provider = call.context.keyMaterialFor(request.provingProvider)!;
  const held = call.connection.material;
  await Promise.all(
    pieces.map((piece) => {
      const id = `${request.provingProvider}\n${request.location}\n${piece}`;
      let given = held.get(id);
      if (given === undefined) {
        given = (async () => {
          let bytes: Uint8Array;
          try {
            bytes = await provider[piece](request.location);
          } catch (error) {
            const why = error instanceof ConnectorError ? error.reason : error instanceof Error ? error.message : String(error);
            throw new ConnectorError("InvalidRequest", `the dApp's key material provider gave no ${PIECES[piece]} for ${request.location}: ${why}`);
          }
          await call.wallet.giveCircuitMaterial(request.key, request.location, piece, bytes);
        })();
        held.set(id, given);
        // A piece that did not arrive is asked again at the next call.
        const sent = given;
        sent.catch(() => {
          if (held.get(id) === sent) held.delete(id);
        });
      }
      return given;
    }),
  );
}

/** The transcript checks of a proof's input: one entry per transcript operation, from the circuit's ZKIR. */
export const check: ConnectedHandler = async ([provingProvider, preimage, location], call) => {
  const request = circuitCall(provingProvider, preimage, location, call);
  await provide(call, request, ["getZKIR"]);
  return call.wallet.checkCircuit({ key: request.key, location: request.location, preimage: request.preimage });
};

/** A proof of any key location, as the ledger's tagged `proof`; `overwriteBindingInput` is a bigint or absent. */
export const prove: ConnectedHandler = async ([provingProvider, preimage, location, overwriteBindingInput], call) => {
  const request = circuitCall(provingProvider, preimage, location, call);
  if (overwriteBindingInput !== undefined && typeof overwriteBindingInput !== "bigint") throw new ConnectorError("InvalidRequest", "overwriteBindingInput is a bigint or absent");
  await provide(call, request, ["getZKIR", "getProverKey", "getVerifierKey"]);
  return call.wallet.proveCircuit({ key: request.key, location: request.location, preimage: request.preimage, overwriteBindingInput });
};
