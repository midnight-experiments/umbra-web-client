/**
 * The wallet's requests to one sync module of an UmbraDB server: the manifest routes, the file routes by byte range
 * with `If-Match`, the masks route and the query route, with the refusals each gives. Every request is counted by the
 * meter. No request carries a key, a position or an index: a route names a module, a height, a name, a table and a
 * block, and a file read names a byte range that depends on the manifests alone.
 */

import { IPIR_SP_1, type Manifest, parseManifest, type SyncModule } from "../lib/umbradb.js";
import type { Meter } from "./meter.js";

/** The most bytes a file route of a sync module answers at once (`FILE_READ_BYTES`). */
export const FILE_READ_BYTES = 8 * 1024 * 1024;

/** A file read answered `412`: the file moved on since the manifest whose `etag` the read named. */
export class MovedOn extends Error {
  override readonly name = "MovedOn";
  constructor(readonly file: string) {
    super(`${file} moved on since the manifest read`);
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
  ) {
    super(`${status} ${code}: ${message}`);
  }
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
    return new Refusal(
      response.status,
      b.code,
      typeof b.message === "string" ? b.message : "",
      typeof b.latest === "number" ? b.latest : null,
      typeof b.manifest === "string" ? b.manifest : undefined,
      Number.isFinite(retry) && retry > 0 ? retry : undefined,
    );
  }
  return new ServerError(response.status, String(b.error?.code ?? "unknown"), `${what}: ${String(b.error?.message ?? text.slice(0, 200))}`);
}

export class ModuleClient {
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #meter: Meter;

  constructor(
    base: string,
    readonly module: SyncModule,
    fetcher: typeof fetch,
    meter: Meter,
  ) {
    this.#base = base.replace(/\/+$/, "");
    this.#fetch = fetcher;
    this.#meter = meter;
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

  async #bytes(method: "GET" | "POST", path: string, init: { headers?: Record<string, string>; body?: Uint8Array }, ok: readonly number[], what: string): Promise<Uint8Array> {
    const { response, started } = await this.#send(method, path, init);
    const up = init.body?.byteLength ?? 0;
    if (!ok.includes(response.status)) {
      const error = response.status === 412 ? new MovedOn(what) : await failure(response, what);
      if (response.status === 412) await response.arrayBuffer();
      this.#count(method, path, response.status, up, 0, started);
      throw error;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    this.#count(method, path, response.status, up, bytes.byteLength, started);
    return bytes;
  }

  /** The latest manifest, parsed and checked (`parseManifest`), with its text. */
  async latestManifest(): Promise<Manifest> {
    const bytes = await this.#bytes("GET", `${this.module}/manifest`, {}, [200], `${this.module}'s manifest`);
    return parseManifest(this.module, new TextDecoder().decode(bytes), [IPIR_SP_1]);
  }

  /** The manifest of a height of the window. */
  async manifestAt(height: number, genesis?: string): Promise<Manifest> {
    const query = genesis === undefined ? "" : `?genesis=${genesis}`;
    const bytes = await this.#bytes("GET", `${this.module}/${height}/manifest${query}`, {}, [200], `${this.module}'s manifest of ${height}`);
    return parseManifest(this.module, new TextDecoder().decode(bytes), [IPIR_SP_1]);
  }

  /**
   * Bytes [start, end) of `file/<name>` as the manifest whose `etag` is given describes it, in ranges of at most 8 MiB
   * that end on a multiple of `align`. Throws {@link MovedOn} on `412`.
   */
  async fileRange(name: string, start: number, end: number, etag: string | undefined, align = 1, progress?: (done: number, total: number) => void): Promise<Uint8Array> {
    if (end <= start) return new Uint8Array(0);
    const out = new Uint8Array(end - start);
    const step = Math.max(align, Math.floor(FILE_READ_BYTES / align) * align);
    for (let at = start; at < end; at += step) {
      const last = Math.min(end, at + step);
      const headers: Record<string, string> = { range: `bytes=${at}-${last - 1}` };
      if (etag !== undefined) headers["if-match"] = `"${etag}"`;
      const bytes = await this.#bytes("GET", `${this.module}/file/${name}`, { headers }, [206, 200], `file/${name}`);
      // A whole file answered `200` to a range that covers it is the same bytes; any other length is not this range.
      if (bytes.byteLength !== last - at) {
        throw new ServerError(200, "wrong-length", `file/${name}: asked bytes ${at} to ${last - 1}, got ${bytes.byteLength} bytes`);
      }
      out.set(bytes, at - start);
      progress?.(last - start, end - start);
    }
    return out;
  }

  /**
   * `file/<name>` from byte `start` to its end, for a file whose length the manifest does not give (the Dust spend
   * file): ranges of the route's limit, each with the same `If-Match`, until one comes back short or past the end.
   */
  async fileFrom(name: string, start: number, etag: string): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for (let at = start; ; at += FILE_READ_BYTES) {
      const path = `${this.module}/file/${name}`;
      const headers = { range: `bytes=${at}-${at + FILE_READ_BYTES - 1}`, "if-match": `"${etag}"` };
      const { response, started } = await this.#send("GET", path, { headers });
      if (response.status === 416) {
        await response.arrayBuffer();
        this.#count("GET", path, 416, 0, 0, started);
        break;
      }
      if (response.status !== 206 && response.status !== 200) {
        const error = response.status === 412 ? new MovedOn(`file/${name}`) : await failure(response, `file/${name}`);
        if (response.status === 412) await response.arrayBuffer();
        this.#count("GET", path, response.status, 0, 0, started);
        throw error;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      this.#count("GET", path, response.status, 0, bytes.byteLength, started);
      parts.push(bytes);
      if (bytes.byteLength < FILE_READ_BYTES) break;
    }
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  /** A whole file whose entries vary in size (the date map), as the manifest whose `etag` is given describes it. */
  fileWhole(name: string, etag: string): Promise<Uint8Array> {
    return this.#bytes("GET", `${this.module}/file/${name}`, { headers: { "if-match": `"${etag}"` } }, [200], `file/${name}`);
  }

  /** One column block's masks at a height (no `If-Match`: the route has no `ETag`). */
  masks(height: number, name: string, table: number, block: number, genesis: string): Promise<Uint8Array> {
    return this.#bytes("GET", `${this.module}/${height}/masks/${name}/${table}/${block}?genesis=${genesis}`, {}, [200], `masks of ${name} ${table}/${block}`);
  }

  /** A call to a name's tables at a height: the body is the requests, the answer one answer a request. */
  query(height: number, name: string, genesis: string, body: Uint8Array, counts?: string): Promise<Uint8Array> {
    const path = `${this.module}/${height}/query/${name}?genesis=${genesis}${counts === undefined ? "" : `&counts=${counts}`}`;
    return this.#bytes("POST", path, { headers: { "content-type": "application/octet-stream" }, body }, [200], `a call to ${name}`);
  }

  /** The core's ledger parameters route (`common/parameters.md`). */
  async parameters(): Promise<Record<string, unknown>> {
    const bytes = await this.#bytes("GET", "core-ledger-parameters/v1/parameters", {}, [200], "the ledger parameters");
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  }
}
