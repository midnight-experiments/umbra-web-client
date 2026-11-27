/**
 * Reading records by PIR: the masks a wallet keeps of a module's tables, and a call to a name at the height of a
 * manifest. A call's requests are the wallet's rows and, in a full call, dummies; nothing in a request, in the route or
 * in the list of masks downloaded depends on which records the wallet reads.
 */

import {
  blocksToDownload,
  type CallChoice,
  countsParameter,
  type IpirRequestState,
  type IpirTableClient,
  type Manifest,
  type MaskPart,
  placeKey,
  planCalls,
  recordOfRow,
  type RowRead,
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

/** A record read: the cells of its row decoded, and the record cut from them. */
export interface ReadResult {
  /** The records, by key. A key whose row was not read (left for a later call) is absent. */
  readonly records: Map<number, Uint8Array>;
  /** Calls sent. */
  readonly calls: number;
  /** The wallet's own rows among the requests sent. */
  readonly rows: number;
}

export interface ReadOptions {
  /** `full` (padded with dummies) or `short` (the wallet's rows alone). */
  readonly call: CallChoice;
  /** The most calls to send; rows beyond them are left out. One call by default. */
  readonly maxCalls?: number;
}

/**
 * Reads the records of `keys` of `name` at the manifest's height. Each record is `recordBytes` long and lies where
 * `placeKey` puts its key. With `full`, at least one call is sent, also with nothing to read.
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
  const plans = planCalls(manifest, name, reads, options.call).slice(0, options.maxCalls ?? 1);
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
  return { records, calls: plans.length, rows };
}
