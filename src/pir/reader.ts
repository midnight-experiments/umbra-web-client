/**
 * Reading records by PIR: the masks a wallet keeps of a module's tables, and a call to a name at the height of a
 * manifest. A call's requests are the wallet's rows and, in a full call, dummies; nothing in a request, in the route or
 * in the list of masks downloaded depends on which records the wallet reads.
 */

import {
  blocksToDownload,
  callLayout,
  countsParameter,
  cryptoRandom,
  type IpirRequestState,
  type IpirTableClient,
  type Manifest,
  type MaskPart,
  placeKey,
  type PlannedCall,
  type PlannedRequest,
  recordOfRow,
  type RowRead,
  setupInputs,
  splitAnswers,
  tablesOf,
} from "../lib/umbradb.js";
import type { ModuleClient } from "../net/http.js";
import type { Platform } from "../platform/types.js";
import { BLOCK_MASKS_BYTES, masksFile } from "./masks.js";

/** The masks a wallet holds of one module's tables, by name, table and block. */
export type MaskStore = Map<string, Uint8Array>;

export const maskKey = (name: string, table: number, block: number): string => `${name}/${table}/${block}`;

/** Runs `tasks` with at most `limit` running at once, keeping their order. */
export async function pooled<T>(tasks: readonly (() => Promise<T>)[], limit = 6): Promise<T[]> {
  const out = new Array<T>(tasks.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= tasks.length) return;
        out[i] = await tasks[i]!();
      }
    }),
  );
  return out;
}

/** Downloads the masks of `parts` at the manifest's height into `store`. */
export async function downloadMasks(client: ModuleClient, manifest: Manifest, parts: readonly MaskPart[], store: MaskStore): Promise<void> {
  const blocks = await pooled(parts.map((p) => () => client.masks(manifest.height, p.name, p.table, p.block, manifest.genesis)));
  parts.forEach((p, i) => {
    const bytes = blocks[i]!;
    if (bytes.length !== BLOCK_MASKS_BYTES) throw new Error(`the masks of ${p.name} ${p.table}/${p.block} are ${bytes.length} bytes`);
    store.set(maskKey(p.name, p.table, p.block), bytes);
  });
}

/**
 * How many requests a call sends to each table, for the n rows of it the wallet reads (R is the most a call sends to
 * one table, 32 with one table). Whatever the policy, a dummy is built as a request for a row is, so the server sees
 * the count and never which requests are the wallet's.
 *
 * - `full`: always R. Every call is the size of every other; the server learns nothing from sizes.
 * - `pad8`: 8 when n is 8 or fewer, R otherwise. The server learns only "8 or fewer".
 * - `pad4`: 4, 16 or R, the first that holds n. The server learns only which of the three.
 * - `pow2`: the next power of two, at least 1. The server learns n to within a power of two (1 for none or one row,
 *   2 for two, 4 for three or four, …), and cannot tell a table with nothing to read from one with a single row.
 * - `none`: n itself, and no call to a name with nothing to read. The server learns the exact counts, and which
 *   names had nothing.
 */
export type Padding = "full" | "pad8" | "pad4" | "pow2" | "none";

export const PADDINGS: readonly Padding[] = ["full", "pad8", "pad4", "pow2", "none"];

/** The requests a call sends to a table of which the wallet reads `n` rows, under `padding`; never above `r`. */
export function paddedCount(padding: Padding, n: number, r: number): number {
  switch (padding) {
    case "full":
      return r;
    case "pad8":
      return n <= 8 ? Math.min(8, r) : r;
    case "pad4":
      return n <= 4 ? Math.min(4, r) : n <= 16 ? Math.min(16, r) : r;
    case "pow2": {
      let count = 1;
      while (count < n) count *= 2;
      return Math.min(count, r);
    }
    case "none":
      return n;
  }
}

/**
 * The calls that read `reads` under `padding`: each table and row once, at most R rows of a table a call, each
 * table's share the wallet's rows first, then dummies up to the policy's count, each a row drawn uniformly by the
 * platform's cryptographic source. Every policy but `none` sends at least one call, also with nothing to read.
 */
export function planPadded(manifest: Manifest, name: string, reads: readonly RowRead[], padding: Padding): PlannedCall[] {
  const full = callLayout(manifest, name);
  const { tables, requestsPerTable: r, rows } = full;
  const wanted: number[][] = Array.from({ length: tables }, () => []);
  const seen = new Set<number>();
  for (const { table, row } of reads) {
    const key = table * rows + row;
    if (seen.has(key)) continue;
    seen.add(key);
    wanted[table]!.push(row);
  }
  const setups = Array.from({ length: tables }, (_, k) => setupInputs(manifest, name, k));
  const needed = Math.max(0, ...wanted.map((own) => Math.ceil(own.length / r)));
  const calls = padding === "none" ? needed : Math.max(1, needed);
  const planned: PlannedCall[] = [];
  for (let c = 0; c < calls; c++) {
    const shares = wanted.map((own) => own.slice(c * r, (c + 1) * r));
    const counts = shares.map((own) => paddedCount(padding, own.length, r));
    if (counts.every((count) => count === 0)) continue;
    const requests: PlannedRequest[] = [];
    shares.forEach((own, k) => {
      for (const row of own) requests.push({ table: k, row, real: true });
      for (let i = own.length; i < counts[k]!; i++) requests.push({ table: k, row: cryptoRandom(rows), real: false });
    });
    // R requests to every table is the full call, which the route takes without `counts`.
    const layout = counts.every((count) => count === r) ? full : callLayout(manifest, name, counts);
    planned.push({ layout, setups, requests });
  }
  return planned;
}

/** A record read: the cells of its row decoded, and the record cut from them. */
export interface ReadResult {
  /** The records, by key. A key whose row was not read (left for a later call) is absent. */
  readonly records: Map<number, Uint8Array>;
  /** Calls sent. */
  readonly calls: number;
  /** Requests sent in them, the dummies included. */
  readonly requests: number;
  /** The wallet's own rows among the requests sent. */
  readonly rows: number;
}

export interface ReadOptions {
  /** How each call is padded. */
  readonly padding: Padding;
  /** The most calls to send; rows beyond them are left out. One call by default. */
  readonly maxCalls?: number;
}

/** "1 call of 32 requests", for a phase's note. */
export const describeCalls = (read: { readonly calls: number; readonly requests: number }): string =>
  `${read.calls} call${read.calls === 1 ? "" : "s"} of ${read.requests} request${read.requests === 1 ? "" : "s"}`;

/**
 * Reads the records of `keys` of `name` at the manifest's height. Each record is `recordBytes` long and lies where
 * `placeKey` puts its key. Every padding but `none` sends at least one call, also with nothing to read.
 */
export async function readRecords(
  platform: Platform,
  client: ModuleClient,
  manifest: Manifest,
  masks: MaskStore,
  name: string,
  keys: readonly number[],
  recordBytes: number,
  options: ReadOptions,
): Promise<ReadResult> {
  const t = tablesOf(manifest, name);
  const layout = { rows: t.rows, tables: t.tables };
  const places = new Map(keys.map((key) => [key, placeKey(manifest, name, key)]));
  const reads: RowRead[] = [...places.values()].map((p) => ({ table: p.table, row: p.row }));
  const plans = planPadded(manifest, name, reads, options.padding).slice(0, options.maxCalls ?? 1);
  const records = new Map<number, Uint8Array>();
  const clients = new Map<number, IpirTableClient>();
  const served = t.cols / manifest.profile.ring;
  const held = blocksToDownload(manifest, name);
  const tableClient = async (table: number): Promise<IpirTableClient> => {
    let c = clients.get(table);
    if (c === undefined) {
      // A name with no record lists no masks: its call is dummies alone, built against masks of zeros, never decoded.
      const blocks = Array.from({ length: served }, (_, b) => {
        const bytes = held === 0 ? new Uint8Array(BLOCK_MASKS_BYTES) : masks.get(maskKey(name, table, b));
        if (bytes === undefined) throw new Error(`no masks held of ${name} ${table}/${b}`);
        return bytes;
      });
      c = platform.ipir.client({ rows: t.rows, cols: t.cols, masks: await masksFile(t.rows, blocks) });
      clients.set(table, c);
    }
    return c;
  };
  let rows = 0;
  try {
    for (const plan of plans) {
      const body = new Uint8Array(plan.layout.bodyBytes);
      const states: IpirRequestState[] = [];
      for (const [i, request] of plan.requests.entries()) {
        const built = (await tableClient(request.table)).request(request.row);
        body.set(built.bytes, i * plan.layout.requestBytes);
        states.push(built.state);
      }
      const answer = await client.query(manifest.height, name, manifest.genesis, body, countsParameter(plan.layout));
      for (const [i, a] of splitAnswers(plan, answer).entries()) {
        if (!a.real) continue;
        rows++;
        const cells = (await tableClient(a.table)).decode(states[i]!, a.answer);
        for (const [key, place] of places) {
          if (place.table === a.table && place.row === a.row) records.set(key, recordOfRow(manifest.profile, recordBytes, layout, key, cells));
        }
      }
    }
  } finally {
    // Freeing a table client frees every request state it made, the dummies' and those never answered.
    for (const c of clients.values()) c.free();
  }
  return { records, calls: plans.length, requests: plans.reduce((n, plan) => n + plan.requests.length, 0), rows };
}
