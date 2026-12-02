/**
 * The chain's node, for a transfer: a second reading of the root a spend states, and the submission.
 *
 * - **JSON-RPC over one WebSocket**, opened for the transfer and closed after it.
 * - **The root** (`midnight_zswapStateRoot` of the block at a height): the node's own Zswap root after that block, the
 *   field element in SCALE compact form. The wallet compares it with the root its paths lead to.
 * - **Submission**: a Midnight transaction travels as the unsigned extrinsic `Midnight.send_mn_transaction(bytes)`.
 *   The pallet's and the call's indexes are read from the node's metadata, not assumed. `author_submitAndWatchExtrinsic`
 *   then reports the extrinsic's way into a block and to finality.
 * - **The node's verdict before submission** (`TaggedTransactionQueue_validate_transaction`, a read): the node checks
 *   the extrinsic against its newest state as its pool would, and takes nothing. It is the first check of the roots a
 *   spend states and of the fee against the chain itself. A verdict that names a state the chain has moved past
 *   (`expiredReason`) is not a refusal of the transfer: it is built again from a new sync.
 * - **A time for each answer** (`withNode`): a step that asks the node has 20 seconds, the opening of the connection
 *   included; a submission, until the node's first status.
 */

import { decAnyMetadata, unifyMetadata } from "@polkadot-api/substrate-bindings";

import { scaleCompact } from "../keys.js";
import { bigIntToLe, concatBytes, fromHex, leToBigInt, toHex } from "../lib/bytes.js";
import type { SocketLike } from "../platform/types.js";

interface RpcError {
  readonly code?: number;
  readonly message?: string;
  readonly data?: unknown;
}

/** A refusal of the node, with its own words. */
export class NodeRefusal extends Error {
  override readonly name = "NodeRefusal";
  constructor(
    readonly method: string,
    readonly error: RpcError,
  ) {
    super(`${method}: ${error.message ?? "refused"}${error.data === undefined ? "" : ` (${typeof error.data === "string" ? error.data : JSON.stringify(error.data)})`}`);
  }
}

export class NodeConnection {
  #socket: SocketLike;
  #next = 1;
  #waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; method: string }>();
  #subscriptions = new Map<string, (result: unknown) => void>();
  /** Notifications that arrived before their subscription's id was known. */
  #early: { subscription: string; result: unknown }[] = [];
  #closed: Error | undefined;

  private constructor(socket: SocketLike, url: string) {
    this.#socket = socket;
    socket.onmessage = (event) => this.#message(String(event.data));
    const end = (why: string) => {
      this.#closed ??= new Error(`the connection to the node at ${url} ${why}`);
      for (const w of this.#waiting.values()) w.reject(this.#closed);
      this.#waiting.clear();
    };
    socket.onclose = () => end("closed");
    socket.onerror = () => end("failed");
  }

  static open(openSocket: (url: string) => SocketLike, url: string, timeoutMs = 15_000): Promise<NodeConnection> {
    return new Promise((resolve, reject) => {
      const socket = openSocket(url);
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error(`the node at ${url} did not answer in ${timeoutMs / 1000} s`));
      }, timeoutMs);
      socket.onopen = () => {
        clearTimeout(timer);
        resolve(new NodeConnection(socket, url));
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`the node at ${url} is unreachable`));
      };
    });
  }

  #message(text: string): void {
    const m = JSON.parse(text) as { id?: number; result?: unknown; error?: RpcError; params?: { subscription: string | number; result: unknown } };
    if (m.id !== undefined) {
      const w = this.#waiting.get(m.id);
      if (w === undefined) return;
      this.#waiting.delete(m.id);
      if (m.error !== undefined) w.reject(new NodeRefusal(w.method, m.error));
      else w.resolve(m.result);
      return;
    }
    if (m.params === undefined) return;
    const subscription = String(m.params.subscription);
    const handler = this.#subscriptions.get(subscription);
    if (handler === undefined) this.#early.push({ subscription, result: m.params.result });
    else handler(m.params.result);
  }

  call<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    if (this.#closed !== undefined) return Promise.reject(this.#closed);
    const id = this.#next++;
    return new Promise<T>((resolve, reject) => {
      this.#waiting.set(id, { resolve: resolve as (value: unknown) => void, reject, method });
      this.#socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  /** Calls a subscribing method and hands each of its notifications to `onResult`. */
  async subscribe(method: string, params: readonly unknown[], onResult: (result: unknown) => void): Promise<void> {
    const subscription = String(await this.call<string | number>(method, params));
    this.#subscriptions.set(subscription, onResult);
    const early = this.#early.filter((e) => e.subscription === subscription);
    this.#early = this.#early.filter((e) => e.subscription !== subscription);
    for (const e of early) onResult(e.result);
  }

  close(): void {
    this.#closed ??= new Error("the connection to the node was closed");
    this.#socket.close();
  }
}

/** How long the node has to answer a step that asks it something, the opening of the connection included. */
export const NODE_ANSWER_MS = 20_000;

/**
 * Opens a connection to the node at `url`, runs `body` with it, and closes it. When the node gives no answer within
 * `answerMs` the connection is closed and this throws "the node at … did not answer in N s". `body` is handed a
 * function that stops the time (a submission's first status), after which the node takes as long as it takes.
 */
export async function withNode<T>(
  openSocket: (url: string) => SocketLike,
  url: string,
  body: (node: NodeConnection, answered: () => void) => Promise<T>,
  answerMs = NODE_ANSWER_MS,
): Promise<T> {
  const words = `the node at ${url} did not answer in ${answerMs / 1000} s`;
  let socket: SocketLike | undefined;
  let node: NodeConnection | undefined;
  let silent = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silence = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      silent = true;
      // Open or still opening: the socket is closed either way.
      socket?.close();
      reject(new Error(words));
    }, answerMs);
  });
  const work = (async (): Promise<T> => {
    node = await NodeConnection.open((address) => (socket = openSocket(address)), url, answerMs);
    if (silent) throw new Error(words);
    return body(node, () => clearTimeout(timer));
  })();
  try {
    return await Promise.race([work, silence]);
  } finally {
    clearTimeout(timer);
    node?.close();
    // Past its time the work ends on its own, when the closed connection fails its calls: that is said once, above.
    work.catch(() => undefined);
  }
}

export interface BlockRef {
  readonly hash: string;
  readonly height: number;
}

async function blockRef(node: NodeConnection, hash: string): Promise<BlockRef> {
  const header = await node.call<{ number: string }>("chain_getHeader", [hash]);
  return { hash, height: parseInt(header.number, 16) };
}

/** The chain's genesis block hash, hex without `0x`. */
export async function genesisHash(node: NodeConnection): Promise<string> {
  return (await node.call<string>("chain_getBlockHash", [0])).replace(/^0x/, "");
}

/** The node's Zswap root after the block at `height`, 32 bytes little-endian; null when it has no block there yet. */
export async function zswapRootAt(node: NodeConnection, height: number): Promise<Uint8Array | null> {
  const hash = await node.call<string | null>("chain_getBlockHash", [height]);
  if (hash === null || /^0x0*$/.test(hash)) return null;
  const raw = Uint8Array.from(await node.call<number[]>("midnight_zswapStateRoot", [hash]));
  return bigIntToLe(decodeCompact(raw), 32);
}

/** One SCALE compact integer that is the whole of `bytes`. */
export function decodeCompact(bytes: Uint8Array): bigint {
  const first = bytes[0];
  if (first === undefined) throw new Error("an empty SCALE integer");
  const mode = first & 3;
  const length = mode === 0 ? 1 : mode === 1 ? 2 : mode === 2 ? 4 : 1 + (first >> 2) + 4;
  if (bytes.length !== length) throw new Error(`a SCALE integer of ${length} bytes in ${bytes.length}`);
  return mode === 3 ? leToBigInt(bytes.subarray(1)) : leToBigInt(bytes) >> 2n;
}

/** The unsigned extrinsic that carries `transaction`, with the indexes the node's metadata gives the call. */
export async function extrinsicFor(node: NodeConnection, transaction: Uint8Array): Promise<Uint8Array> {
  const metadata = unifyMetadata(decAnyMetadata(await node.call<string>("state_getMetadata")));
  if (!metadata.extrinsic.version.includes(4)) throw new Error(`the node takes extrinsics of version ${metadata.extrinsic.version.join(", ")}, not 4`);
  const pallet = metadata.pallets.find((p) => p.name === "Midnight");
  if (pallet?.calls === undefined) throw new Error("the node's runtime has no Midnight pallet with calls");
  const calls = metadata.lookup[pallet.calls.type]?.def;
  const call = calls?.tag === "variant" ? calls.value.find((v) => v.name === "send_mn_transaction") : undefined;
  if (call === undefined || call.fields.length !== 1) throw new Error("the node's Midnight pallet has no send_mn_transaction(bytes) call");
  // Version 4, unsigned; the call's indexes; its one argument, a byte vector.
  const body = concatBytes([Uint8Array.of(4, pallet.index, call.index), scaleCompact(BigInt(transaction.length)), transaction]);
  return concatBytes([scaleCompact(BigInt(body.length)), body]);
}

/** The ledger's refusals a pool validation names, by their number in `sp_runtime`'s `InvalidTransaction`. */
const INVALID = ["Call", "Payment", "Future", "Stale", "BadProof", "AncientBirthBlock", "ExhaustsResources", "Custom", "BadMandatory", "MandatoryValidation", "BadSigner"];
const UNKNOWN = ["CannotLookup", "NoUnsignedValidator", "Custom"];

/**
 * Asks the node whether its pool would take `transaction` now, at its best block; nothing is submitted. Returns
 * undefined when it would, or the refusal in the runtime's words.
 */
export async function nodeVerdict(node: NodeConnection, transaction: Uint8Array): Promise<string | undefined> {
  const extrinsic = await extrinsicFor(node, transaction);
  const at = await node.call<string>("chain_getBlockHash");
  // The source (2: external, as a submission from outside), the extrinsic, the block validated at.
  const input = concatBytes([Uint8Array.of(2), extrinsic, fromHex(at.replace(/^0x/, ""), 32)]);
  const answer = fromHex((await node.call<string>("state_call", ["TaggedTransactionQueue_validate_transaction", `0x${toHex(input)}`, at])).replace(/^0x/, ""));
  if (answer[0] === 0) return undefined;
  const names = answer[1] === 0 ? INVALID : UNKNOWN;
  const name = names[answer[2] ?? -1] ?? `error ${answer[2]}`;
  return `${answer[1] === 0 ? "invalid" : "unknown"}: ${name}${name === "Custom" ? ` ${answer[3]}` : ""}`;
}

/** The node's verdict on a finished transaction, when it is a refusal: thrown by the step that asks for it. */
export class WouldRefuse extends Error {
  override readonly name = "WouldRefuse";
  constructor(readonly verdict: string) {
    super(`the node would refuse the transaction (${verdict})`);
  }
}

/**
 * The ledger's refusals that mean the transfer was built against a state the chain has moved past, by the number the
 * node gives them as `Custom` (the node's ledger error table): 241 an unknown Merkle root, 171 a Dust spend outside
 * its validity window, 242 and 228 an intent whose time to live has passed. (170, an invalid Dust spend proof, is a
 * refusal of the transfer itself.)
 */
const EXPIRED: Readonly<Record<number, string>> = {
  241: "the Zswap root its coins' paths lead to is not one the chain still takes",
  171: "its Dust spend is outside the time the chain takes it",
  242: "its intent's time to live has passed",
  228: "its intent's time to live has passed",
};

/** Why a verdict (`nodeVerdict`'s words) means "built against a state the chain has moved past"; undefined for any other. */
export function expiredReason(verdict: string): string | undefined {
  const match = /^invalid: Custom (\d+)$/.exec(verdict.trim());
  return match === null ? undefined : EXPIRED[Number(match[1])];
}

export interface Submission {
  readonly inBlock: BlockRef | null;
  readonly finalized: BlockRef | null;
  /** Milliseconds from the submission. */
  readonly toInBlockMs: number | null;
  readonly toFinalizedMs: number | null;
}

/**
 * Submits `transaction` and follows it to finality. Throws the node's refusal (an invalid transaction is refused at
 * once and nothing is spent), or when the node drops it from its pool. A transaction in a block whose finality does
 * not come within `finalityMs` is returned with `finalized: null`.
 */
export async function submitTransaction(
  node: NodeConnection,
  transaction: Uint8Array,
  options: { readonly now: () => number; readonly onStatus?: (status: string) => void; readonly finalityMs?: number },
): Promise<Submission> {
  const extrinsic = await extrinsicFor(node, transaction);
  const started = options.now();
  let inBlock: BlockRef | null = null;
  let toInBlockMs: number | null = null;
  return new Promise<Submission>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (finalized: BlockRef | null) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve({ inBlock, finalized, toInBlockMs, toFinalizedMs: finalized === null ? null : options.now() - started });
    };
    const fail = (error: Error) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      reject(error);
    };
    const onStatus = (result: unknown) => {
      if (done) return;
      const [name, value] = typeof result === "string" ? [result, undefined] : (Object.entries(result as Record<string, unknown>)[0] ?? ["unknown", undefined]);
      options.onStatus?.(name);
      if (name === "inBlock" && typeof value === "string") {
        toInBlockMs = options.now() - started;
        blockRef(node, value).then(
          (ref) => {
            inBlock = ref;
            options.onStatus?.(`in block ${ref.height}`);
            timer ??= setTimeout(() => finish(null), options.finalityMs ?? 180_000);
          },
          (error: Error) => fail(error),
        );
      } else if (name === "finalized" && typeof value === "string") {
        blockRef(node, value).then(
          (ref) => {
            inBlock ??= ref;
            finish(ref);
          },
          (error: Error) => fail(error),
        );
      } else if (name === "retracted") {
        inBlock = null;
      } else if (name === "invalid" || name === "dropped" || name === "usurped" || name === "finalityTimeout") {
        fail(new Error(`the node reports the transaction as ${name}`));
      }
    };
    node.subscribe("author_submitAndWatchExtrinsic", [`0x${toHex(extrinsic)}`], onStatus).catch(fail);
  });
}
