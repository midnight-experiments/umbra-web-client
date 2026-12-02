/**
 * The public files as the wallet keeps them (`docs/private-sync/common/public-files.md`): each file's tail read from
 * the bytes held, the copy checked against the answer's `ETag` when it is held from byte 0, and what the wallet does
 * with a read it cannot keep. The files of a module are read at the same time (FR-017): with no manifest to pin them,
 * each is read on its own.
 */

import { etagOfBytes, type FileEtagContext } from "../lib/etag.js";
import type { Manifest } from "../lib/umbradb.js";
import { FileShrank } from "../net/http.js";
import { appended, manifestOfHeight, type SyncContext } from "./common.js";

/** A copy held from byte 0 whose `etag`, computed again with the bytes a read brought, is not the answer's `ETag`. */
export class EtagMismatch extends Error {
  override readonly name = "EtagMismatch";
  constructor(
    readonly file: string,
    readonly computed: string,
    readonly given: string | undefined,
    /** The server's height the answer carried (`X-Umbra-Height`). */
    readonly height?: number,
  ) {
    super(`file/${file} as held, with the bytes read, has the etag ${computed}, not ${given ?? "(none)"}`);
  }
}

/** Whether a read failed because the copy is not the server's file: the manifest settles what happened. */
export const notTheFile = (error: unknown): error is EtagMismatch | FileShrank => error instanceof EtagMismatch || error instanceof FileShrank;

/** A file the wallet holds: its bytes from byte `offset` of the file, entries of `align` bytes. */
export interface HeldFile {
  readonly name: string;
  readonly bytes: Uint8Array;
  /** The byte of the file the copy begins at: 0, or a start date's pointer. */
  readonly offset: number;
  readonly align: number;
}

export interface FileRead {
  /** The copy with the bytes read appended. */
  readonly bytes: Uint8Array;
  /** The bytes the read brought. */
  readonly added: number;
  /** Whether the copy was checked against the `ETag` of the answer that reached the file's end. */
  readonly checked: boolean;
  /** The server's height its answers gave (`X-Umbra-Height`). */
  readonly height?: number | undefined;
  /** The `ETag` of the answer that reached the file's end, for a check made once the genesis is known. */
  readonly etag?: string | undefined;
}

/** Whether a file's `etag` can be computed: the wallet knows its chain and era (a first update learns them from its manifest). */
export const knowsContext = (context: FileEtagContext): boolean => context.genesis !== "" && context.era >= 0;

/**
 * Reads a file's missing bytes as of the target height T (`GET /<module>/<T>/file/<name>`, `Range: bytes=<held>-`),
 * and for a copy held from byte 0 computes its `etag` again over the copy with the new bytes, against T's `ETag`: a
 * difference throws {@link EtagMismatch}, a file shorter than the copy {@link FileShrank}, and nothing is returned to
 * append. A copy held from a date's pointer cannot be checked; a first update's are checked against its manifest.
 */
export async function readFile(ctx: SyncContext, held: HeldFile, context: FileEtagContext, height: number, onWait?: (text: string) => void): Promise<FileRead> {
  const tail = await ctx.client.tail(held.name, held.offset + held.bytes.length, { align: held.align, height, ...(ctx.options.heightAheadMs === undefined ? {} : { waitMs: ctx.options.heightAheadMs }), ...(onWait === undefined ? {} : { onWait }) });
  const bytes = appended(held.bytes, tail.bytes);
  let checked = false;
  // A first update knows no genesis yet: its files are checked against its manifest's etags, once it has one.
  if (held.offset === 0 && tail.reachedEnd && knowsContext(context)) {
    const mine = await etagOfBytes(context, bytes);
    if (mine !== tail.etag) throw new EtagMismatch(held.name, mine, tail.etag, tail.height);
    checked = true;
  }
  return { bytes, added: tail.bytes.length, checked, height: tail.height, etag: tail.reachedEnd ? tail.etag : undefined };
}

/**
 * Checks the files held from byte 0 against the `etag`s of a manifest they are aligned with (each holds exactly its
 * count): `files` maps a name to its bytes. Returns the names checked; throws {@link EtagMismatch} for the first that
 * differs.
 */
export async function checkAgainst(manifest: Manifest, context: (name: string) => FileEtagContext, files: Readonly<Record<string, Uint8Array | undefined>>): Promise<string[]> {
  const checked: string[] = [];
  for (const [name, bytes] of Object.entries(files)) {
    const entry = manifest.names[name];
    if (bytes === undefined || entry === undefined) continue;
    const mine = await etagOfBytes(context(name), bytes);
    if (mine !== entry.etag) throw new EtagMismatch(name, mine, `the etag of the manifest of height ${manifest.height}, ${entry.etag}`, manifest.height);
    checked.push(name);
  }
  return checked;
}

/** One file of a module's reads: `read` keeps what it read in the wallet only once it passed; `again` reads the file from where the copy begins. */
export interface FileTask {
  readonly name: string;
  read(): Promise<FileRead | number>;
  again(): Promise<FileRead | number>;
}

/** What `readFiles` did: per file the bytes (or entries) added, and the files checked against their `ETag`. */
export interface FilesRead {
  readonly added: Map<string, number>;
  readonly checked: string[];
  /** Files read again from where the copy begins, after a read that was not the file held. */
  readonly again: string[];
  /** The highest server height the answers gave (`X-Umbra-Height`): the block clock of a read off the topic. */
  height: number | undefined;
}

/**
 * Reads a module's files at the same time and keeps each read that passed. A file whose read was not the file held
 * ({@link notTheFile}) is settled after the others: the wallet reads the manifest of the target height (or of the height
 * that answer carried),
 * and `checkManifest` throws a `Restart` for another chain or ledger era; otherwise the file is read again from where
 * the copy begins and checked again, and a second failure is an error. Any other failure is thrown once every read has
 * ended.
 */
export async function readFiles(ctx: SyncContext, tasks: readonly FileTask[], checkManifest: (manifest: Manifest) => void, target?: number): Promise<FilesRead> {
  const out: FilesRead = { added: new Map(), checked: [], again: [], height: undefined };
  const keep = (name: string, read: FileRead | number): void => {
    if (typeof read === "number") out.added.set(name, read);
    else {
      out.added.set(name, read.added);
      if (read.checked) out.checked.push(name);
      if (read.height !== undefined) out.height = Math.max(out.height ?? 0, read.height);
    }
  };
  const results = await Promise.allSettled(tasks.map((t) => t.read()));
  const failed: { task: FileTask; error: unknown }[] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") keep(tasks[i]!.name, result.value);
    else failed.push({ task: tasks[i]!, error: result.reason });
  });
  if (failed.length === 0) return out;
  const other = failed.find((f) => !notTheFile(f.error));
  if (other !== undefined) throw other.error;
  const height = target ?? Math.max(...failed.map((f) => (f.error as EtagMismatch | FileShrank).height ?? 0), out.height ?? 0);
  if (height === 0) throw new Error(`${(failed[0]!.error as Error).message}, and the server gave no height to read its manifest at`);
  ctx.log(`${failed.map((f) => (f.error as Error).message).join("; ")}: nothing of it kept, reading the manifest of height ${height}`);
  checkManifest(await manifestOfHeight(ctx, height, () => undefined));
  for (const { task } of failed) {
    try {
      keep(task.name, await task.again());
      out.again.push(task.name);
    } catch (error) {
      if (notTheFile(error)) throw new Error(`file/${task.name} read again from where the copy begins is still not the file its ETag names: ${error.message}`);
      throw error;
    }
  }
  return out;
}
