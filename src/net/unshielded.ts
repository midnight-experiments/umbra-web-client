/**
 * The wallet's requests to `mod-unshielded` of an UmbraDB server: the outputs of one address, by two routes.
 *
 * - `GET /unshielded/outputs?address=mn_addr_…&cursor=…&limit=…`: every output of the address, spent or not,
 *   in creation order.
 * - `GET /unshielded/changes?address=mn_addr_…&since=H&cursor=…&limit=…`: the address's outputs created or
 *   spent above height `since`. An output created and spent above it comes twice in one pass, the same row both times.
 *
 * Both answer `{ height, hash, outputs, nextCursor }`: the committed height and block hash the answer was read at, a
 * page of rows, and the cursor of the next page (null on the last).
 *
 * - **An address** is the unshielded address as the wallet writes it for the network: Bech32m text over the owner's 32
 *   bytes, `mn_addr1…` on Mainnet and `mn_addr_<network>1…` elsewhere, in lower case. A request's `address`, the
 *   topic's filter and a message's `address` are this text; the server refuses hex and another network's address.
 * - **Other bytes** (an intent hash, a token type, a block hash) are `0x` lower-case hex and integers are decimal
 *   strings; the wallet holds hex without the `0x`.
 *
 * Unlike the private-sync routes, these name the wallet's address: an unshielded address is public on chain, and the
 * server sees which address a wallet asks for.
 */

import type { Meter } from "./meter.js";
import { ServerError } from "./http.js";

export const UNSHIELDED_MODULE = "mod-unshielded";
/** The area the module's routes and topic are served under: `/unshielded/…`, `unshielded.changes`. */
export const UNSHIELDED_AREA = "unshielded";
/** The topic of each block's changes, filtered by address. */
export const UNSHIELDED_TOPIC = "unshielded.changes";
/** The most rows the server gives in a page. A read of a whole list asks for it: a request with no limit gets a short page. */
export const UNSHIELDED_PAGE_LIMIT = 1_000;

/** One unshielded output as the routes give it. */
export interface UnshieldedRow {
  /** 32 bytes, hex. With `outputNo`, the output's identity: a row replaces the wallet's copy of the same two. */
  readonly intentHash: string;
  readonly outputNo: number;
  /** 32 bytes, hex. */
  readonly tokenType: string;
  readonly value: bigint;
  /** The block that created it, and the transaction's index in it. */
  readonly height: number;
  readonly txIndex: number;
  /** The creating block's time, ISO 8601; null for a row a topic's frame brought, which carries none. */
  readonly blockTime: string | null;
  /** The block that spent it and the transaction's index in it; both null while unspent. */
  readonly spentHeight: number | null;
  readonly spentTxIndex: number | null;
  /**
   * Whether the output generates Dust (its nonce is in the ledger's generation index); left out where the server gives
   * null (it does not run `core-dust-generations`) or nothing.
   */
  readonly registeredForDustGeneration?: boolean;
}

/** A row of a topic's message: the output, and the index of the transaction that created or spent it in the frame's block. */
export interface UnshieldedChange {
  readonly intentHash: string;
  readonly outputNo: number;
  readonly tokenType: string;
  readonly value: bigint;
  readonly txIndex: number;
  /** Given only by a server whose messages carry whole rows. */
  readonly blockTime: string | null;
  /** As a row's. */
  readonly registeredForDustGeneration?: boolean;
}

/** A message of `unshielded.changes`: one address's changes of one block. */
export interface UnshieldedChanges {
  /** The address as the server writes it: Bech32m text of the network. */
  readonly address: string;
  /**
   * The block held more changes of the address than a message carries (256): no rows, the wallet reads `changes`.
   * The server sends the field only when it is true.
   */
  readonly incompleteResponse: boolean;
  readonly spent: readonly UnshieldedChange[];
  readonly created: readonly UnshieldedChange[];
}

export interface UnshieldedPage {
  readonly height: number;
  /** The block hash at `height`, hex. */
  readonly hash: string;
  readonly outputs: readonly UnshieldedRow[];
  readonly nextCursor: string | null;
}

/** The server does not serve `mod-unshielded`: its routes answer `404`. */
export class NotServed extends Error {
  override readonly name = "NotServed";
  constructor(readonly path: string) {
    super(`the server does not serve ${UNSHIELDED_MODULE} (${path} answered 404)`);
  }
}

/** `changes` refused (`400`, code `since-above-height`, of kind `out-of-range`): `since` is above the server's committed height. */
export class SinceAhead extends Error {
  override readonly name = "SinceAhead";
  constructor(
    readonly since: number,
    message: string,
  ) {
    super(`the server has not reached height ${since}, the height the wallet's unshielded outputs are synced to${message === "" ? "" : `: ${message}`}`);
  }
}

const HEX32 = /^0x[0-9a-f]{64}$/;
/** An unshielded address as text: the prefix of a network (none for Mainnet), `1`, and Bech32's lower-case characters. */
const UNSHIELDED_ADDRESS = /^mn_addr(_[a-z0-9-]+)?1[02-9ac-hj-np-z]+$/;

/** `0x` lower-case hex of 32 bytes, as the wallet holds it: without the `0x`. Undefined for anything else. */
function hex32(value: unknown): string | undefined {
  return typeof value === "string" && HEX32.test(value) ? value.slice(2) : undefined;
}

/** A non-negative integer given as a decimal string or a number, within what a number holds exactly. */
function integer(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** A non-negative integer of any size, given as a decimal string or a number. */
function amount(value: unknown): bigint | undefined {
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined;
}

const nullable = <T>(value: unknown, read: (value: unknown) => T | undefined): T | null | undefined => (value === null || value === undefined ? null : read(value));
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
/** `registeredForDustGeneration` as a row keeps it: a boolean, or nothing for null or no field; undefined for another value. */
const generates = (value: unknown): { readonly registeredForDustGeneration?: boolean } | undefined =>
  value === undefined || value === null ? {} : typeof value === "boolean" ? { registeredForDustGeneration: value } : undefined;

/** A row of a route's answer; undefined for one that is not of the routes' shape. */
export function readRow(value: unknown): UnshieldedRow | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const row = {
    intentHash: hex32(v.intentHash),
    outputNo: integer(v.outputNo),
    tokenType: hex32(v.tokenType),
    value: amount(v.value),
    height: integer(v.height),
    txIndex: integer(v.txIndex),
    blockTime: nullable(v.blockTime, text),
    spentHeight: nullable(v.spentHeight, integer),
    spentTxIndex: nullable(v.spentTxIndex, integer),
  };
  const flag = generates(v.registeredForDustGeneration);
  if (Object.values(row).some((field) => field === undefined) || flag === undefined) return undefined;
  // Spent at a height and at an index, or at neither; never before it was created.
  if ((row.spentHeight === null) !== (row.spentTxIndex === null)) return undefined;
  if (row.spentHeight !== null && row.spentHeight! < row.height!) return undefined;
  return { ...row, ...flag } as UnshieldedRow;
}

function readChange(value: unknown): UnshieldedChange | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const change = { intentHash: hex32(v.intentHash), outputNo: integer(v.outputNo), tokenType: hex32(v.tokenType), value: amount(v.value), txIndex: integer(v.txIndex), blockTime: nullable(v.blockTime, text) };
  const flag = generates(v.registeredForDustGeneration);
  return Object.values(change).some((field) => field === undefined) || flag === undefined ? undefined : ({ ...change, ...flag } as UnshieldedChange);
}

/** A message's value of `unshielded.changes`; undefined for one that is not of the topic's shape. */
export function readChanges(value: unknown): UnshieldedChanges | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const address = typeof v.address === "string" && UNSHIELDED_ADDRESS.test(v.address) ? v.address : undefined;
  // The field is in a message only when it is true.
  const incompleteResponse = v.incompleteResponse === undefined ? false : v.incompleteResponse;
  if (address === undefined || typeof incompleteResponse !== "boolean" || !Array.isArray(v.spent) || !Array.isArray(v.created)) return undefined;
  const spent = v.spent.map(readChange);
  const created = v.created.map(readChange);
  if ([...spent, ...created].some((change) => change === undefined)) return undefined;
  return { address, incompleteResponse, spent: spent as UnshieldedChange[], created: created as UnshieldedChange[] };
}

export class UnshieldedClient {
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #meter: Meter | undefined;

  constructor(base: string, fetcher: typeof fetch, meter?: Meter) {
    this.#base = base.replace(/\/+$/, "");
    this.#fetch = fetcher;
    this.#meter = meter;
  }

  /** A page of every output of `address` (Bech32m text of the server's network), in creation order. */
  outputs(address: string, cursor?: string, limit?: number): Promise<UnshieldedPage> {
    return this.#page("outputs", { address, cursor, limit: limit?.toString() }, undefined);
  }

  /** A page of the outputs of `address` created or spent above height `since`. */
  changes(address: string, since: number, cursor?: string, limit?: number): Promise<UnshieldedPage> {
    return this.#page("changes", { address, since: String(since), cursor, limit: limit?.toString() }, since);
  }

  async #page(route: "outputs" | "changes", parameters: Record<string, string | undefined>, since: number | undefined): Promise<UnshieldedPage> {
    const query = new URLSearchParams(Object.entries(parameters).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const path = `${UNSHIELDED_AREA}/${route}`;
    const started = performance.now();
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await this.#fetch(`${this.#base}/${path}?${query.toString()}`, { method: "GET", cache: "no-store" });
        break;
      } catch (error) {
        // A connection the server closed while it sat idle fails the first request sent on it: sent again, twice at most.
        if (attempt >= 2 || !(error instanceof TypeError)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
      }
    }
    const body = await response.text();
    // What the log keeps of the request: the route and its parameters' names, the address by its prefix and first characters.
    const given = parameters.address!;
    const shown = `${path}?address=${given.slice(0, given.indexOf("1") + 7)}…${since === undefined ? "" : `&since=${since}`}${parameters.cursor === undefined ? "" : "&cursor=…"}`;
    this.#meter?.record({ method: "GET", path: shown, status: response.status, bytesUp: 0, bytesDown: body.length, ms: performance.now() - started });
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      json = undefined;
    }
    if (response.status !== 200) {
      const given = (typeof json === "object" && json !== null ? json : {}) as { code?: unknown; message?: unknown; error?: { code?: unknown; message?: unknown } };
      const code = String(given.error?.code ?? given.code ?? "unknown");
      const message = String(given.error?.message ?? given.message ?? body.slice(0, 200));
      // The module's own code, or the kind the specification names it by.
      if ((code === "since-above-height" || code === "out-of-range") && since !== undefined) throw new SinceAhead(since, message);
      if (response.status === 404) throw new NotServed(path);
      throw new ServerError(response.status, code, `${path}: ${message}`);
    }
    const page = (typeof json === "object" && json !== null ? json : {}) as { height?: unknown; hash?: unknown; outputs?: unknown; nextCursor?: unknown };
    const height = integer(page.height);
    const hash = hex32(page.hash);
    const nextCursor = page.nextCursor === null ? null : text(page.nextCursor);
    if (height === undefined || hash === undefined || nextCursor === undefined || !Array.isArray(page.outputs)) {
      throw new ServerError(200, "unreadable", `${path}: the answer is not { height, hash, outputs, nextCursor }`);
    }
    const outputs = page.outputs.map(readRow);
    if (outputs.some((row) => row === undefined)) throw new ServerError(200, "unreadable", `${path}: a row is not of the route's shape`);
    return { height, hash, outputs: outputs as UnshieldedRow[], nextCursor };
  }
}
