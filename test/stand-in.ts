/**
 * A stand-in for a sync module's file route, answering as UmbraDB's binary routes do (RFC 9110): a range from its first
 * byte on, cut to the route's limit with the `Content-Range` of what is sent; `416` with the file's size in its
 * `Content-Range` for a range past the end, before any precondition; `412` for an `If-Match` that is not the file's `ETag`.
 */

import { sha256Hex } from "../src/lib/bytes.js";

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
}

/** The answer of a file route to `range` and `ifMatch`, for a file whose bytes are `content`. */
export async function fileAnswer(content: Uint8Array, range: string | null, ifMatch: string | null, options: StandInOptions = {}): Promise<Response> {
  const etag = await (options.etag ?? sha256Hex)(content);
  const headers = { etag: `"${etag}"`, "accept-ranges": "bytes" };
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

/** A `fetch` that serves one file, whatever the path, from `content()` as it is at each request. */
export function standInFile(content: () => Uint8Array, options: StandInOptions = {}): StandInFile {
  const file: StandInFile = {
    requests: [],
    statuses: [],
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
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
