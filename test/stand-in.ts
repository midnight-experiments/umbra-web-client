/**
 * A stand-in for a sync module's file route, answering as UmbraDB's binary routes do (RFC 9110): a range from its first
 * byte on, cut to the route's limit with the `Content-Range` of what is sent; `416` with the file's size in its
 * `Content-Range` for a range past the end, before any precondition; `412` for an `If-Match` that is not the file's `ETag`.
 */

import { sha256Hex, toHex } from "../src/lib/bytes.js";
import { etagOfBytes } from "../src/lib/etag.js";
import { answerBytes, IPIR_SP_1, type IpirClient, requestBytes } from "../src/lib/umbradb.js";

/**
 * The IPIR+SP client with its decode replaced: requests are built by the real client (their bytes and count are what a
 * server receives), and every answer decodes to a row of zeros, which is no record. The stand-in server cannot make an
 * answer the real decode takes (an answer is bound to its request), and these tests count requests, not records.
 */
export function zeroDecodes(real: IpirClient): IpirClient {
  return {
    client: (table: { readonly rows: number; readonly cols: number; readonly masks: Uint8Array }) => {
      const c = real.client(table);
      return { request: (row: number) => c.request(row), decode: () => new Uint16Array(table.cols), free: () => c.free() };
    },
    sizes: (rows: number, cols: number) => real.sizes(rows, cols),
  } as unknown as IpirClient;
}

export interface StandInFile {
  readonly fetch: typeof fetch;
  /** Every request's `Range` and `If-Match`, in order. */
  readonly requests: { readonly range: string | null; readonly ifMatch: string | null }[];
  readonly statuses: number[];
  /** Called after each answer with the count of answers so far: a test changes the file there. */
  afterAnswer?: (answers: number) => void;
}

export interface StandInOptions {
  /** The most bytes one answer holds (the route's `maxAnswerBytes`). */
  readonly limit?: number;
  /** Answers every request `200` with the whole file, as a cache that ignores ranges does. */
  readonly ignoreRange?: boolean;
  /** Sends this many bytes fewer than the `Content-Range` says. */
  readonly cut?: number;
  /** Gives a `Content-Range` that begins this many bytes after the byte asked. */
  readonly shift?: number;
  /** The file's `ETag` (unquoted); by default the SHA-256 of its bytes. */
  readonly etag?: (bytes: Uint8Array) => Promise<string>;
  /** The server's height, sent as `X-Umbra-Height` on every answer. */
  readonly height?: number;
}

/** The answer of a file route to `range` and `ifMatch`, for a file whose bytes are `content`. */
export async function fileAnswer(content: Uint8Array, range: string | null, ifMatch: string | null, options: StandInOptions = {}): Promise<Response> {
  const etag = await (options.etag ?? sha256Hex)(content);
  const headers = { etag: `"${etag}"`, "accept-ranges": "bytes", ...(options.height === undefined ? {} : { "x-umbra-height": String(options.height) }) };
  if (options.ignoreRange === true) return new Response(content.slice() as Uint8Array<ArrayBuffer>, { status: 200, headers });
  const match = range === null ? null : /^bytes=(\d+)-(\d*)$/.exec(range);
  if (match === null) {
    if (ifMatch !== null && ifMatch !== `"${etag}"`) return new Response(null, { status: 412, headers });
    return new Response(content.slice() as Uint8Array<ArrayBuffer>, { status: 200, headers });
  }
  const first = Number(match[1]);
  if (first >= content.length) return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${content.length}` } });
  if (ifMatch !== null && ifMatch !== `"${etag}"`) return new Response(null, { status: 412, headers });
  let last = match[2] === "" ? content.length - 1 : Math.min(Number(match[2]), content.length - 1);
  if (options.limit !== undefined) last = Math.min(last, first + options.limit - 1);
  const shift = options.shift ?? 0;
  const body = content.slice(first, last + 1 - (options.cut ?? 0));
  return new Response(body as Uint8Array<ArrayBuffer>, { status: 206, headers: { ...headers, "content-range": `bytes ${first + shift}-${last + shift}/${content.length}` } });
}

/**
 * A `fetch` that serves one file from `content()` as it is at each request, at a file route of `/shielded` or `/dust`
 * (the latest, or as of a height), whatever the file's name; any other path is answered `404`.
 */
export function standInFile(content: () => Uint8Array, options: StandInOptions = {}): StandInFile {
  const file: StandInFile = {
    requests: [],
    statuses: [],
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (!/^\/(shielded|dust)\/(\d+\/)?file\/[a-z-]+$/.test(path)) return new Response(JSON.stringify({ error: { code: "not-found", message: path } }), { status: 404 });
      const headers = new Headers(init?.headers);
      const range = headers.get("range");
      const ifMatch = headers.get("if-match");
      file.requests.push({ range, ifMatch });
      const answer = await fileAnswer(content(), range, ifMatch, options);
      file.statuses.push(answer.status);
      file.afterAnswer?.(file.statuses.length);
      return answer;
    }) as typeof fetch,
  };
  return file;
}

/** A request a stand-in server received, and its answer's status. */
export interface StandInRequest {
  readonly path: string;
  readonly range: string | null;
  readonly ifMatch: string | null;
  status: number;
}

/**
 * A stand-in for one sync module of a server at a height that a test moves: its manifest (`manifest(height)`, as JSON)
 * and its files at that height (`files[name](height)`), each answered as the core's binary route answers, with the
 * height as `X-Umbra-Height`. The masks route answers a block of zeros and a call one answer of zeros a request, of the
 * lengths the manifest's table gives: what a wallet sends is real, what it decodes is no record. Every request is
 * kept. `manifestHeight` lets the manifest lag behind the files, as a second server behind one address does.
 */
export class StandInModule {
  height: number;
  manifestHeight: number | undefined;
  /** The heights served as of a height: the last `window` up to `height`. */
  window = 20;
  /** Files served as of a height only while their bytes are the current ones (`spends`, `generation-paths`). */
  currentOnly = new Set<string>();
  /** Called at each `409 height-ahead` with how many so far: a test moves the server's height there. */
  onAhead?: (count: number) => void;
  #ahead = 0;
  readonly requests: StandInRequest[] = [];
  /** Called after each file answer with the count of file answers so far. */
  afterFileAnswer?: (answers: number) => void;
  #fileAnswers = 0;

  constructor(
    /** The area its routes are served under: `shielded` or `dust`. */
    readonly area: string,
    height: number,
    readonly files: Record<string, (height: number) => Uint8Array>,
    readonly manifest: (height: number) => Promise<Record<string, unknown>>,
    /** Each file's `ETag`: the file etag of the chain's genesis and era, the module and the name. */
    readonly etagOf: (name: string, bytes: Uint8Array) => Promise<string>,
    readonly options: StandInOptions = {},
  ) {
    this.height = height;
  }

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/+/, "");
    const headers = new Headers(init?.headers);
    const request: StandInRequest = { path, range: headers.get("range"), ifMatch: headers.get("if-match"), status: 0 };
    this.requests.push(request);
    let answer: Response;
    const asOf = new RegExp(`^${this.area}/(\\d+)/(manifest|file/([a-z-]+))$`).exec(path);
    const refuse = (status: number, code: string, message: string) =>
      new Response(JSON.stringify({ code, message, latest: this.height, manifest: `/${this.area}/manifest` }), { status, headers: { "content-type": "application/json", "x-umbra-height": String(this.height) } });
    if (asOf !== null) {
      // As of a height: the height manifest's refusals, then the manifest or the file of that height.
      const at = Number(asOf[1]);
      const name = asOf[3];
      if (at > this.height) {
        answer = refuse(409, "height-ahead", `height ${at} is ahead of ${this.height}`);
        this.onAhead?.(++this.#ahead);
      } else if (at <= this.height - this.window) answer = refuse(410, "height-gone", `height ${at} left the window`);
      else if (name === undefined) answer = new Response(JSON.stringify(await this.manifest(at)), { status: 200, headers: { "content-type": "application/json" } });
      else if (this.files[name] === undefined) answer = new Response(JSON.stringify({ error: { code: "not-found", message: path } }), { status: 404 });
      else if (this.currentOnly.has(name) && !sameBytes(this.files[name]!(at), this.files[name]!(this.height))) {
        answer = refuse(410, "file-changed", `file/${name} was rewritten since height ${at}, and its bytes of it are not kept`);
      } else {
        answer = await fileAnswer(this.files[name]!(at), request.range, request.ifMatch, { ...this.options, etag: (b) => this.etagOf(name, b), height: this.height });
        this.afterFileAnswer?.(++this.#fileAnswers);
      }
    } else if (path === `${this.area}/manifest`) {
      answer = new Response(JSON.stringify(await this.manifest(this.manifestHeight ?? this.height)), { status: 200, headers: { "content-type": "application/json" } });
    } else if (path.startsWith(`${this.area}/file/`) && this.files[path.slice(`${this.area}/file/`.length)] !== undefined) {
      const name = path.slice(`${this.area}/file/`.length);
      const bytes = this.files[name]!(this.height);
      answer = await fileAnswer(bytes, request.range, request.ifMatch, { ...this.options, etag: (b) => this.etagOf(name, b), height: this.height });
      this.afterFileAnswer?.(++this.#fileAnswers);
    } else if (new RegExp(`^${this.area}/\\d+/masks/`).test(path)) {
      answer = new Response(new Uint8Array(14_848), { status: 200 });
    } else if (new RegExp(`^${this.area}/\\d+/query/`).test(path)) {
      const [, at, name] = new RegExp(`^${this.area}/(\\d+)/query/([a-z-]+)$`).exec(path)!;
      const table = (await this.manifest(Number(at)))[name!] as { rows: number; cols: number };
      const body = new Uint8Array(init?.body as Uint8Array);
      const requests = body.length / requestBytes(IPIR_SP_1, table.rows);
      answer = new Response(new Uint8Array(requests * answerBytes(IPIR_SP_1, table.cols)), { status: 200 });
    } else answer = new Response(JSON.stringify({ error: { code: "not-found", message: path } }), { status: 404 });
    request.status = answer.status;
    return answer;
  }) as typeof fetch;

  /** The requests since the `from`-th, as `GET path range` lines. */
  lines(from = 0): string[] {
    return this.requests.slice(from).map((r) => `${r.path}${r.range === null ? "" : ` ${r.range}`}${r.ifMatch === null ? "" : " if-match"} ${r.status}`);
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** A deterministic byte string: `length` bytes drawn from `seed`. */
export function drawn(seed: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

/** The manifest of height h of a chain of `genesis` whose files are `of`, in the ipir-sp-1 profile's shapes. */
export async function shieldedManifest(genesis: string, h: number, of: Record<string, (h: number) => Uint8Array>, withPaths = true): Promise<Record<string, unknown>> {
  const etag = (name: string) => etagOfBytes({ genesis, era: 0, module: "mod-shielded", name }, of[name]!(h));
  return {
    format: 1,
    genesis,
    height: h,
    blockHash: toHex(drawn(h + 7, 32)),
    blockTime: "2026-12-01T00:00:00Z",
    oldestHeight: h,
    globalTtl: 1209600,
    profile: { name: "ipir-sp-1", ring: 2048, cellBytes: 2, maxRows: 32768, maxCells: 1073741824, callRequests: 32 },
    commitments: { fileBytes: 36, tableBytes: 98, entries: of.commitments!(h).length / 36, tables: 1, rows: 2048, cols: 2048, etag: await etag("commitments") },
    nullifiers: { fileBytes: 7, tableBytes: 33, entries: of.nullifiers!(h).length / 7, tables: 1, rows: 2048, cols: 2048, etag: await etag("nullifiers") },
    ...(withPaths
      ? { paths: { fileBytes: 32, tableBytes: 8192, tables: 1, rows: 2048, cols: 4096, root: toHex(drawn(h + 11, 32)), openRoot: toHex(drawn(h + 13, 32)), etag: await etag("paths") } }
      : {}),
  };
}
