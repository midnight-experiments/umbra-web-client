/**
 * The wallet's requests to one sync module of an UmbraDB server: the manifest routes, the file routes by byte range,
 * the masks route and the query route, with the refusals each gives. Every request is counted by the meter. No request
 * carries a key, a position or an index: a route names an area, a height, a name, a table and a block, and a file
 * read names a byte range that depends on the bytes the wallet holds and on the manifests alone.
 *
 * A sync module's routes are served under its area, `/shielded/…` for `mod-shielded` and `/dust/…` for `mod-dust`
 * ({@link SYNC_AREA}); the module's own name stays in its manifest's checks and in a file's `etag`.
 *
 * A file is read by its tail (`docs/private-sync/common/public-files.md`, "Reading a file's tail"): `Range:
 * bytes=<held>-` with no `If-Match`, `Content-Range` read on every `206`, again from the byte after the last received
 * until an answer reaches the file's end. `spends`, whose last chunk is rewritten, names the first answer's `ETag` in
 * `If-Match` on the further ranges of one read; `generation-paths`, changed in place, is read as of the target height
 * with the manifest's `etag` in `If-Match` (`fileRange`).
 */

import { IPIR_SP_1, type Manifest, parseManifest, type SyncModule } from "../lib/umbradb.js";
import type { Meter } from "./meter.js";

/** The area a sync module's routes and topic are served under: `/<area>/…` and `<area>.generations`. */
export const SYNC_AREA = { "mod-shielded": "shielded", "mod-dust": "dust" } as const satisfies Record<SyncModule, string>;
export type SyncArea = (typeof SYNC_AREA)[SyncModule];

/** The most bytes a file route of a sync module answers at once (`FILE_READ_BYTES`). */
export const FILE_READ_BYTES = 8 * 1024 * 1024;

/** A file read answered `412`: the file moved on since the `ETag` the read named in `If-Match`. */
export class MovedOn extends Error {
  override readonly name = "MovedOn";
  constructor(readonly file: string) {
    super(`${file} moved on since the etag the read named`);
  }
}

/**
 * A file shorter than the bytes the wallet holds: a `416` whose `Content-Range` gives a size below the byte asked, or
 * an answer that ends the file there. The file is not the one the wallet holds (another chain, a new ledger era, a
 * server behind another): nothing is appended, and the wallet reads the manifest.
 */
export class FileShrank extends Error {
  override readonly name = "FileShrank";
  constructor(
    readonly file: string,
    readonly held: number,
    readonly size: number,
    /** The server's height the answer carried (`X-Umbra-Height`). */
    readonly height?: number,
  ) {
    super(`file/${file} holds ${size} bytes, fewer than the ${held} the wallet holds`);
  }
}

/** A refusal of a sync module: `{ code, message, latest, manifest }` with its status. */
export class Refusal extends Error {
  override readonly name = "Refusal";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly latest: number | null,
    readonly manifestRoute: string | undefined,
    readonly retryAfterSeconds: number | undefined,
    /** The server's committed height the refusal carried (`X-Umbra-Height`), when it carried one. */
    readonly served?: number,
  ) {
    super(`${status} ${code}: ${message}`);
  }
}

/**
 * A read as of a height above the server's committed height (`409 height-ahead` whose `X-Umbra-Height` is below the
 * height asked), from a client that does not wait beyond it: the height was a topic message's, which may name a height
 * no server reached. The update takes the server's own height.
 */
export class TargetAhead extends Error {
  override readonly name = "TargetAhead";
  constructor(
    readonly target: number,
    /** The server's committed height. */
    readonly served: number,
  ) {
    super(`height ${target} is above the server's committed height ${served}`);
  }
}

/** The waits before a read refused `409 height-ahead` is asked again, as multiples of the first: then every tenth. */
export const HEIGHT_AHEAD_STEPS: readonly number[] = [1, 2, 4, 8, 10];

/** The wait before the `waits`-th asking again (from 0) of a read refused `409 height-ahead`, in ms. */
export const heightAheadWait = (firstMs: number, waits: number): number => firstMs * HEIGHT_AHEAD_STEPS[Math.min(waits, HEIGHT_AHEAD_STEPS.length - 1)]!;

/**
 * A call the server refused `503 server-busy` every time it was sent: once, then {@link BUSY_RETRIES} times more. No
 * other height would be answered sooner, so nothing is read again for it: the update ends with it.
 */
export class ServerBusy extends Error {
  override readonly name = "ServerBusy";
  constructor(
    /** What was asked: "a call to commitments". */
    readonly what: string,
    readonly refusals: number,
  ) {
    super(`the server is busy: it refused ${what} ${refusals} times (503 server-busy); try again later`);
  }
}

/** The times a call refused `503 server-busy` is sent again: 20 to 40 seconds of waits at the server's 2 seconds. */
export const BUSY_RETRIES = 10;

/**
 * The wait before a call refused `503 server-busy` is sent again, in ms: the answer's `Retry-After` (2 seconds without
 * one, 10 at most) and up to as much again at random, so wallets refused at one moment do not all come back at one.
 */
export const busyWait = (retryAfterSeconds: number | undefined, random: () => number = Math.random): number => Math.min(10, retryAfterSeconds ?? 2) * 1000 * (1 + random());

/** A read as of a height: the height, and how it waits while the server has not reached it. */
export interface AsOf {
  readonly height: number;
  /** Called with what the read waits for (`409 height-ahead`). */
  readonly onWait?: (text: string) => void;
  /** The first wait after a `409 height-ahead`, in ms (1,000 by default). */
  readonly waitMs?: number;
}

export interface ModuleClientOptions {
  /**
   * Whether a read as of a height above the server's committed height is asked again until served (the default: a
   * height the server itself gave, or the files' own). False for a missed topic message's height: such a `409` throws
   * {@link TargetAhead} at once.
   */
  readonly waitsBeyondCommitted?: boolean;
  /** Told of each wait of a call the server refused `503 server-busy`, for the sync's log. */
  readonly onBusy?: (text: string) => void;
}

/** An error of UmbraDB's own, `{ error: { code, message } }`, or an answer the wallet cannot read. */
export class ServerError extends Error {
  override readonly name = "ServerError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(`${status} ${code}: ${message}`);
  }
}

/** What a tail read brought. */
export interface Tail {
  /** The byte of the file the read began at. */
  readonly from: number;
  /** The bytes from `from` to the file's end (or to `to` for a closed read); none when there was nothing new. */
  readonly bytes: Uint8Array;
  /** The file's size, from the last answer's `Content-Range`, or the length of a `200`. */
  readonly size: number;
  /** The last answer's `ETag`, without its quotes; undefined when it gave none, or a weak one. */
  readonly etag: string | undefined;
  /** Whether the last answer reached the file's end: then `etag` is the `ETag` of the file as the wallet's copy ends. */
  readonly reachedEnd: boolean;
  /** The requests it took. */
  readonly answers: number;
  /** The highest `X-Umbra-Height` of its answers: the server's height, the wallet's block clock off the topic. */
  readonly height: number | undefined;
}

export interface TailOptions {
  /**
   * The target height T: the file as of T (`GET /<area>/<T>/file/<name>`), every answer with T's size and `etag`.
   * Absent: the latest state (`GET /<area>/file/<name>`). A height the server has not reached (`409
   * height-ahead`) is asked again until served, after 1, 2, 4 and 8 seconds, then every 10.
   */
  readonly height?: number;
  /** Called with what a read as of a height waits for (`409 height-ahead`). */
  readonly onWait?: (text: string) => void;
  /** The first wait after a `409 height-ahead`, in ms (1,000 by default). */
  readonly waitMs?: number;
  /** The file's entry size: the bytes a read brings, all its answers together, are whole entries or none is kept. */
  readonly align?: number;
  /** A closed read: the bytes up to `to` (excluded) and no further, for a file brought to a manifest's counts. */
  readonly to?: number;
  /** `spends`: each range after the first names the first answer's `ETag` in `If-Match`; a `412` throws {@link MovedOn}. */
  readonly pinAfterFirst?: boolean;
}

/** An entity tag as a header gives it: the opaque tag of a strong one, undefined for a weak one or none. */
export function strongTag(header: string | null): string | undefined {
  const match = header === null ? null : /^\s*"([^"]*)"\s*$/.exec(header);
  return match === null ? undefined : match[1];
}

/** `bytes <first>-<last>/<size>` of a `206`, or undefined for any other form. */
export function partialRange(header: string | null): { first: number; last: number; size: number } | undefined {
  const match = header === null ? null : /^\s*bytes\s+(\d+)-(\d+)\/(\d+)\s*$/.exec(header);
  if (match === null) return undefined;
  const [first, last, size] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (![first, last, size].every(Number.isSafeInteger) || last < first || last >= size) return undefined;
  return { first, last, size };
}

/** The size a `416`'s `Content-Range` gives (`bytes`, a star, a slash and the size), or undefined for any other form. */
export function unsatisfiedSize(header: string | null): number | undefined {
  const match = header === null ? null : /^\s*bytes\s+\*\/(\d+)\s*$/.exec(header);
  const size = match === null ? Number.NaN : Number(match[1]);
  return Number.isSafeInteger(size) ? size : undefined;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function failure(response: Response, what: string): Promise<Error> {
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new ServerError(response.status, "unreadable", `${what}: ${text.slice(0, 200)}`);
  }
  const b = body as { code?: unknown; message?: unknown; latest?: unknown; manifest?: unknown; error?: { code?: unknown; message?: unknown } };
  if (typeof b.code === "string") {
    const retry = Number(response.headers.get("retry-after"));
    const served = Number(response.headers.get("x-umbra-height") ?? Number.NaN);
    return new Refusal(
      response.status,
      b.code,
      typeof b.message === "string" ? b.message : "",
      typeof b.latest === "number" ? b.latest : null,
      typeof b.manifest === "string" ? b.manifest : undefined,
      Number.isFinite(retry) && retry > 0 ? retry : undefined,
      Number.isSafeInteger(served) && served >= 0 ? served : undefined,
    );
  }
  return new ServerError(response.status, String(b.error?.code ?? "unknown"), `${what}: ${String(b.error?.message ?? text.slice(0, 200))}`);
}

export class ModuleClient {
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #meter: Meter;
  readonly #onBusy: ((text: string) => void) | undefined;
  /** Whether a read as of a height above the server's committed height is waited for ({@link ModuleClientOptions}). */
  readonly waitsBeyondCommitted: boolean;
  /** The area the module's routes are served under: the first part of every path but the ledger parameters'. */
  readonly area: SyncArea;

  constructor(
    base: string,
    readonly module: SyncModule,
    fetcher: typeof fetch,
    meter: Meter,
    options: ModuleClientOptions = {},
  ) {
    this.#base = base.replace(/\/+$/, "");
    this.#fetch = fetcher;
    this.#meter = meter;
    this.area = SYNC_AREA[module];
    this.waitsBeyondCommitted = options.waitsBeyondCommitted ?? true;
    this.#onBusy = options.onBusy;
  }

  async #send(method: "GET" | "POST", path: string, init: { headers?: Record<string, string>; body?: Uint8Array } = {}): Promise<{ response: Response; started: number }> {
    const started = performance.now();
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.#fetch(`${this.#base}/${path}`, {
          method,
          ...(init.headers === undefined ? {} : { headers: init.headers }),
          ...(init.body === undefined ? {} : { body: init.body as Uint8Array<ArrayBuffer> }),
          cache: "no-store",
        });
        return { response, started };
      } catch (error) {
        // A connection the server closed while it sat idle fails the first request sent on it: sent again, twice at most.
        if (attempt >= 2 || !(error instanceof TypeError)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
      }
    }
  }

  #count(method: string, path: string, status: number, up: number, down: number, started: number): void {
    this.#meter.record({ method, path: path.replace(/genesis=[0-9a-f]+/, "genesis=…"), status, bytesUp: up, bytesDown: down, ms: performance.now() - started });
  }

  /**
   * After a `409 height-ahead` to a read as of `asOf.height`: throws {@link TargetAhead} for a client that does not
   * wait beyond the server's committed height when the refusal's `X-Umbra-Height` is below the height asked; else waits
   * the next of {@link HEIGHT_AHEAD_STEPS}, for the same request to be sent again.
   */
  async #waitAhead(refusal: Refusal, asOf: AsOf, waits: number): Promise<void> {
    if (!this.waitsBeyondCommitted && refusal.served !== undefined && refusal.served < asOf.height) throw new TargetAhead(asOf.height, refusal.served);
    asOf.onWait?.(`waiting for the server to reach height ${asOf.height}${refusal.latest === null ? "" : ` (it serves ${refusal.latest})`}`);
    await new Promise((resolve) => setTimeout(resolve, heightAheadWait(asOf.waitMs ?? 1000, waits)));
  }

  /** The answer's bytes; with `asOf`, a read as of a height, asked again while the server has not reached it. */
  async #bytes(method: "GET" | "POST", path: string, init: { headers?: Record<string, string>; body?: Uint8Array }, ok: readonly number[], what: string, asOf?: AsOf): Promise<Uint8Array> {
    for (let waits = 0; ; waits++) {
      const { response, started } = await this.#send(method, path, init);
      const up = init.body?.byteLength ?? 0;
      if (!ok.includes(response.status)) {
        const error = response.status === 412 ? new MovedOn(what) : await failure(response, what);
        if (response.status === 412) await response.arrayBuffer();
        this.#count(method, path, response.status, up, 0, started);
        if (asOf !== undefined && error instanceof Refusal && error.code === "height-ahead") {
          await this.#waitAhead(error, asOf, waits);
          continue;
        }
        throw error;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      this.#count(method, path, response.status, up, bytes.byteLength, started);
      return bytes;
    }
  }

  /**
   * The server's height now: the `X-Umbra-Height` of a `416` to a range no file reaches, on the latest route of
   * `file/<name>`. No byte of a file is taken from it: an update takes it as its target height T, and reads every file
   * as of T.
   */
  async serverHeight(name: string): Promise<number> {
    const path = `${this.area}/file/${name}`;
    const { response, started } = await this.#send("GET", path, { headers: { range: `bytes=${2 ** 50}-` } });
    await response.arrayBuffer();
    this.#count("GET", path, response.status, 0, 0, started);
    const height = Number(response.headers.get("x-umbra-height") ?? Number.NaN);
    if (!Number.isSafeInteger(height) || height < 0) throw new ServerError(response.status, "no-height", `${path}: the answer names no X-Umbra-Height`);
    return height;
  }

  /**
   * The latest manifest, parsed and checked (`parseManifest`). An update or a sync never reads it (the files set the
   * height); only the read of where coins were spent, on demand, does.
   */
  async latestManifest(): Promise<Manifest> {
    const bytes = await this.#bytes("GET", `${this.area}/manifest`, {}, [200], `${this.module}'s manifest`);
    return parseManifest(this.module, new TextDecoder().decode(bytes), [IPIR_SP_1]);
  }

  /**
   * The manifest of a height of the window (`GET /<area>/<height>/manifest`): an update's, of the height its files
   * were read at. A height not served yet is refused `409 height-ahead`, one that left the window `410 height-gone`.
   */
  async manifestAt(height: number, genesis?: string): Promise<Manifest> {
    const query = genesis === undefined ? "" : `?genesis=${genesis}`;
    const bytes = await this.#bytes("GET", `${this.area}/${height}/manifest${query}`, {}, [200], `${this.module}'s manifest of ${height}`);
    return parseManifest(this.module, new TextDecoder().decode(bytes), [IPIR_SP_1]);
  }

  /**
   * Bytes [start, end) of `file/<name>` under the `etag` of the manifest that gave `end` (`generation-paths`, changed
   * in place), in ranges of at most 8 MiB that end on a multiple of `align`, each with that `etag` in `If-Match`.
   * With `asOf`, the file as of that height (`GET /<area>/<height>/file/<name>`), the manifest's height: a height
   * the server has not reached is asked again until served. Throws {@link MovedOn} on `412`.
   */
  async fileRange(name: string, start: number, end: number, etag: string, align = 1, asOf?: AsOf): Promise<Uint8Array> {
    if (end <= start) return new Uint8Array(0);
    const out = new Uint8Array(end - start);
    const step = Math.max(align, Math.floor(FILE_READ_BYTES / align) * align);
    const path = asOf === undefined ? `${this.area}/file/${name}` : `${this.area}/${asOf.height}/file/${name}`;
    const what = asOf === undefined ? `file/${name}` : `file/${name} of height ${asOf.height}`;
    for (let at = start; at < end; at += step) {
      const last = Math.min(end, at + step);
      const headers = { range: `bytes=${at}-${last - 1}`, "if-match": `"${etag}"` };
      const bytes = await this.#bytes("GET", path, { headers }, [206, 200], what, asOf);
      // A whole file answered `200` to a range that covers it is the same bytes; any other length is not this range.
      if (bytes.byteLength !== last - at) {
        throw new ServerError(200, "wrong-length", `file/${name}: asked bytes ${at} to ${last - 1}, got ${bytes.byteLength} bytes`);
      }
      out.set(bytes, at - start);
    }
    return out;
  }

  /**
   * The tail of `file/<name>` from byte `from`: `Range: bytes=<from>-` (or `bytes=<from>-<to − 1>` for a closed read),
   * no `If-Match`, again from the byte after the last received until an answer reaches the file's end (or `to`).
   *
   * - `206`: `Content-Range` gives what the answer holds and the file's size; an answer that does not begin where it
   *   was asked, or whose length is not its range's, is refused.
   * - `200` (a server or a cache that ignored the range): the whole file, of which the bytes from the byte asked on
   *   are taken.
   * - `416`, whose `Content-Range` gives the file's size after `bytes *` and a slash: a size equal to the byte asked is nothing new; a smaller one throws
   *   {@link FileShrank}.
   * - With `pinAfterFirst` (`spends`), each further range names the first answer's `ETag` in `If-Match`, and a `412`
   *   throws {@link MovedOn}: a block landed between two answers and rewrote the chunk still filling.
   *
   * The bytes of all answers together must be whole entries of `align` bytes; otherwise nothing is returned.
   */
  async tail(name: string, from: number, options: TailOptions = {}): Promise<Tail> {
    const align = options.align ?? 1;
    const to = options.to;
    const path = options.height === undefined ? `${this.area}/file/${name}` : `${this.area}/${options.height}/file/${name}`;
    const what = options.height === undefined ? `file/${name}` : `file/${name} of height ${options.height}`;
    let waits = 0;
    const parts: Uint8Array[] = [];
    let at = from;
    let first: string | undefined;
    let etag: string | undefined;
    let size = from;
    let reachedEnd = false;
    let answers = 0;
    let height: number | undefined;
    while (to === undefined || at < to) {
      const headers: Record<string, string> = { range: to === undefined ? `bytes=${at}-` : `bytes=${at}-${to - 1}` };
      if (options.pinAfterFirst === true && answers > 0) {
        if (first === undefined) throw new ServerError(206, "no-etag", `${what}: the first answer gave no ETag to name in If-Match`);
        headers["if-match"] = `"${first}"`;
      }
      const { response, started } = await this.#send("GET", path, { headers });
      answers++;
      const tag = strongTag(response.headers.get("etag"));
      const served = Number(response.headers.get("x-umbra-height") ?? Number.NaN);
      if (Number.isSafeInteger(served) && served >= 0) height = Math.max(height ?? 0, served);
      if (response.status === 416) {
        await response.arrayBuffer();
        this.#count("GET", path, 416, 0, 0, started);
        const s = unsatisfiedSize(response.headers.get("content-range"));
        if (s === undefined) throw new ServerError(416, "no-content-range", `${what}: a 416 to bytes ${at} on with no Content-Range: bytes */<size>`);
        if (s < at) throw new FileShrank(name, at, s, height);
        if (s > at) throw new ServerError(416, "wrong-range", `${what}: bytes ${at} on refused, though the file holds ${s} bytes`);
        // Nothing at or after the byte asked: the file ends there.
        if (to !== undefined) throw new ServerError(416, "short-file", `${what} holds ${s} bytes, fewer than the ${to} the manifest names`);
        size = s;
        etag = tag;
        reachedEnd = true;
        break;
      }
      if (response.status === 412) {
        await response.arrayBuffer();
        this.#count("GET", path, 412, 0, 0, started);
        throw new MovedOn(what);
      }
      if (response.status !== 206 && response.status !== 200) {
        const error = await failure(response, what);
        this.#count("GET", path, response.status, 0, 0, started);
        // A height the server has not reached yet: the same range asked again until it is served.
        if (options.height !== undefined && error instanceof Refusal && error.code === "height-ahead") {
          answers--;
          await this.#waitAhead(error, { height: options.height, ...(options.onWait === undefined ? {} : { onWait: options.onWait }), ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }) }, waits++);
          continue;
        }
        throw error;
      }
      const body = new Uint8Array(await response.arrayBuffer());
      this.#count("GET", path, response.status, 0, body.byteLength, started);
      first ??= tag;
      etag = tag;
      if (response.status === 200) {
        // The whole file, whatever was asked: the bytes from `at` on (to `to` for a closed read).
        size = body.length;
        if (size < at) throw new FileShrank(name, at, size, height);
        const end = to === undefined ? size : to;
        if (end > size) throw new ServerError(200, "short-file", `${what} holds ${size} bytes, fewer than the ${end} the manifest names`);
        parts.push(body.subarray(at, end));
        at = end;
        reachedEnd = end === size;
        break;
      }
      const range = partialRange(response.headers.get("content-range"));
      if (range === undefined || range.first !== at || range.last - range.first + 1 !== body.length) {
        throw new ServerError(206, "wrong-range", `${what}: asked bytes ${at} on, got ${body.length} bytes as ${response.headers.get("content-range") ?? "no Content-Range"}`);
      }
      if (to !== undefined && range.last >= to) throw new ServerError(206, "wrong-range", `${what}: asked bytes ${at} to ${to - 1}, got up to ${range.last}`);
      parts.push(body);
      size = range.size;
      at = range.last + 1;
      reachedEnd = at === range.size;
      if (reachedEnd) {
        if (to !== undefined && at < to) throw new ServerError(206, "short-file", `${what} holds ${range.size} bytes, fewer than the ${to} the manifest names`);
        break;
      }
    }
    const bytes = concat(parts);
    if (bytes.length % align !== 0) {
      throw new ServerError(206, "not-whole-entries", `${what}: ${bytes.length} bytes from byte ${from} are not whole entries of ${align} bytes`);
    }
    return { from, bytes, size, etag, reachedEnd, answers, height };
  }

  /** One column block's masks at a height (no `If-Match`: the route has no `ETag`). */
  masks(height: number, name: string, table: number, block: number, genesis: string): Promise<Uint8Array> {
    return this.#bytes("GET", `${this.area}/${height}/masks/${name}/${table}/${block}?genesis=${genesis}`, {}, [200], `masks of ${name} ${table}/${block}`);
  }

  /**
   * A call to a name's tables at a height: the body is the requests, the answer one answer a request. A call refused
   * `503 server-busy` (the server is making as many answers as it takes at a time) was not answered at all: the same
   * bytes are sent again at the same height after {@link busyWait}, {@link BUSY_RETRIES} times at most, then
   * {@link ServerBusy} is thrown.
   */
  async query(height: number, name: string, genesis: string, body: Uint8Array, counts?: string): Promise<Uint8Array> {
    const path = `${this.area}/${height}/query/${name}?genesis=${genesis}${counts === undefined ? "" : `&counts=${counts}`}`;
    const what = `a call to ${name}`;
    for (let refusals = 1; ; refusals++) {
      try {
        return await this.#bytes("POST", path, { headers: { "content-type": "application/octet-stream" }, body }, [200], what);
      } catch (error) {
        if (!(error instanceof Refusal) || error.code !== "server-busy") throw error;
        if (refusals > BUSY_RETRIES) throw new ServerBusy(what, refusals);
        const wait = busyWait(error.retryAfterSeconds);
        this.#onBusy?.(`${what}: 503 server-busy; sent again in ${(wait / 1000).toFixed(1)} s`);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  /** The ledger parameters route, `GET /chain/parameters` (`common/parameters.md`). */
  async parameters(): Promise<Record<string, unknown>> {
    const bytes = await this.#bytes("GET", "chain/parameters", {}, [200], "the ledger parameters");
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  }
}
