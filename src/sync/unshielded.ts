/**
 * The wallet's unshielded half: the outputs of its unshielded address, as `mod-unshielded` serves them.
 *
 * Unshielded tokens (Night and others) are plain outputs: a value, an owner address, a token type, the hash of the
 * intent that made it and its number among that intent's outputs. There is no commitment, nullifier or tree, so there
 * is nothing to scan and nothing to read privately: the wallet asks for the rows of its address, which is public on
 * chain, and the server sees which address it asks for.
 *
 * - **First read**: every page of `outputs`. The first page's height is the height the rows are of. Then `changes`
 *   since that height, for what changed while the pages were read.
 * - **Later reads**: `changes` since the height the wallet is synced to. Each row replaces the wallet's copy of the
 *   same intent hash and output number, which also drops a row the server gives twice in one pass.
 * - **The topic** (`unshielded.changes`, filtered by the address): a frame of the next height applies with no
 *   request: its created rows are added, its spent rows marked. A frame that is not the next height, one whose message
 *   is incomplete (`incompleteResponse`), or a spend of an output the wallet does not hold, applies nothing: `changes`
 *   is read.
 * - **Balances** are the sums, by token type, of the rows with no spent height. An output used in a transfer this
 *   wallet sent is marked with that transfer's hash until a row shows it spent: it stays in the balance and is left out
 *   of what can be spent.
 */

import { SinceAhead, UNSHIELDED_PAGE_LIMIT, type UnshieldedChanges, type UnshieldedClient, type UnshieldedPage, type UnshieldedRow } from "../net/unshielded.js";
import { saveUnder, type Storage } from "../storage/storage.js";

/** A row the wallet holds: the server's, and the wallet's own mark. */
export interface UnshieldedOutput extends UnshieldedRow {
  /** The hash of a transfer this wallet sent that spends it, until a row shows it spent. */
  sentIn?: string;
}

export interface UnshieldedState {
  readonly format: 1;
  /** The address the rows are of, 32 bytes in hex. */
  readonly address: string;
  /** The height the rows are synced to, and its block hash; null before the first read. */
  height: number | null;
  hash: string | null;
  /** In creation order. */
  outputs: UnshieldedOutput[];
}

/** What one read of the routes did. */
export interface UnshieldedRead {
  /** `outputs`: every row, then the changes since; `changes`: the changes since the synced height. */
  readonly kind: "outputs" | "changes";
  readonly pages: number;
  /** Rows the answers held, and how many of them were new or differed from the wallet's copy. */
  readonly rows: number;
  readonly changed: number;
  readonly height: number;
}

/** What became of a frame's height: see {@link UnshieldedWallet.applyFrame}. */
export type FrameOutcome = "applied" | "already held" | "gap" | "incomplete" | "out of step";

/** An output's name in the wallet: its intent hash and output number. */
export const outputKey = (output: { readonly intentHash: string; readonly outputNo: number }): string => `${output.intentHash}/${output.outputNo}`;

const sameRow = (a: UnshieldedRow, b: UnshieldedRow): boolean =>
  a.tokenType === b.tokenType &&
  a.value === b.value &&
  a.height === b.height &&
  a.txIndex === b.txIndex &&
  a.blockTime === b.blockTime &&
  a.spentHeight === b.spentHeight &&
  a.spentTxIndex === b.spentTxIndex &&
  a.registeredForDustGeneration === b.registeredForDustGeneration;

const emptyState = (address: string): UnshieldedState => ({ format: 1, address, height: null, hash: null, outputs: [] });

export class UnshieldedWallet {
  state: UnshieldedState;
  /** Whether the server serves the module: null until a read was answered or refused `404`. Not stored. */
  served: boolean | null = null;
  /** Why the last read failed; null when it passed, and when the server does not serve the module. */
  problem: string | null = null;
  /** The last read that passed, and when it ended. */
  lastRead: (UnshieldedRead & { readonly at: string }) | null = null;

  constructor(
    readonly storage: Storage,
    readonly prefix: string,
    /** The wallet's unshielded address, 32 bytes in hex: what its stored rows are kept under. */
    readonly address: string,
    /** The same address as the server takes and gives it: Bech32m text of the wallet's network. */
    readonly addressText: string,
  ) {
    this.state = emptyState(address);
  }

  async load(): Promise<void> {
    const state = await this.storage.get<UnshieldedState>(`${this.prefix}/state`);
    // A value of another format or another address counts as none.
    if (state?.format === 1 && state.address === this.address) this.state = state;
  }

  async save(): Promise<void> {
    await saveUnder(this.storage, this.prefix, { state: this.state });
  }

  /** Drops everything held, in memory and in storage. */
  async drop(): Promise<void> {
    this.state = emptyState(this.address);
    this.lastRead = null;
    this.problem = null;
    for (const key of await this.storage.keys(`${this.prefix}/`)) await this.storage.delete(key);
  }

  /** The sum of the rows with no spent height, by token type. */
  balances(): Map<string, bigint> {
    const out = new Map<string, bigint>();
    for (const o of this.state.outputs) if (o.spentHeight === null) out.set(o.tokenType, (out.get(o.tokenType) ?? 0n) + o.value);
    return out;
  }

  /** The keys of the outputs whose block time the outputs route was asked for and did not give: not asked again. */
  readonly timeAsked = new Set<string>();

  /**
   * The unspent outputs with no block time: a topic's frame brought them, and `changes` does not give a row again
   * once the synced height is past it. The Dust an output would have generated is counted from that time.
   */
  timeless(): UnshieldedOutput[] {
    return this.state.outputs.filter((o) => o.blockTime === null && o.spentHeight === null && !this.timeAsked.has(outputKey(o)));
  }

  /** The outputs of `type` a transfer may spend: unspent, and not in a transfer this wallet already sent. */
  spendable(type: string): UnshieldedOutput[] {
    return this.state.outputs.filter((o) => o.tokenType === type && o.spentHeight === null && o.sentIn === undefined);
  }

  /**
   * Each row replaces the wallet's copy of the same intent hash and output number, which keeps its mark; a row it did
   * not hold is added, in creation order. Returns how many rows were new or differed.
   */
  apply(rows: readonly UnshieldedRow[]): number {
    const at = new Map(this.state.outputs.map((o, i) => [outputKey(o), i]));
    let changed = 0;
    let added = false;
    for (const row of rows) {
      const index = at.get(outputKey(row));
      if (index === undefined) {
        at.set(outputKey(row), this.state.outputs.length);
        this.state.outputs.push({ ...row });
        changed++;
        added = true;
        continue;
      }
      const held = this.state.outputs[index]!;
      if (sameRow(held, row)) continue;
      // A row a frame brought has no block time: a route's row never takes one away, nor whether it generates Dust.
      const generates = row.registeredForDustGeneration ?? held.registeredForDustGeneration;
      this.state.outputs[index] = {
        ...row,
        blockTime: row.blockTime ?? held.blockTime,
        ...(generates === undefined ? {} : { registeredForDustGeneration: generates }),
        ...(held.sentIn === undefined ? {} : { sentIn: held.sentIn }),
      };
      changed++;
    }
    // By the block and the transaction that created them; rows of one transaction stay in the order they came in.
    if (added) this.state.outputs = this.state.outputs.map((o, i) => ({ o, i })).sort((a, b) => a.o.height - b.o.height || a.o.txIndex - b.o.txIndex || a.i - b.i).map(({ o }) => o);
    return changed;
  }

  /**
   * A frame of the topic at `height`, with the message of this wallet's address when the block changed something of
   * it. Every subscriber gets one frame a committed height, so a frame with no message is a height with no change.
   *
   * - `applied`: the height follows the synced one; its created rows are added and its spent rows marked.
   * - `already held`: a height at or below the synced one.
   * - `out of step`: nothing was read yet. `gap`: a height was missed, or the message spends an output the wallet
   *   does not hold. `incomplete`: the message says its rows are not in it. For these three nothing is applied and
   *   the wallet reads `changes`.
   */
  applyFrame(height: number, hash: string | null, message: UnshieldedChanges | undefined): { readonly outcome: FrameOutcome; readonly changed: number } {
    const held = this.state.height;
    if (held === null) return { outcome: "out of step", changed: 0 };
    if (height <= held) return { outcome: "already held", changed: 0 };
    if (height > held + 1) return { outcome: "gap", changed: 0 };
    if (message?.incompleteResponse === true) return { outcome: "incomplete", changed: 0 };
    let changed = 0;
    if (message !== undefined) {
      const created = message.created.map(
        (c): UnshieldedRow => ({
          intentHash: c.intentHash,
          outputNo: c.outputNo,
          tokenType: c.tokenType,
          value: c.value,
          height,
          txIndex: c.txIndex,
          blockTime: c.blockTime,
          spentHeight: null,
          spentTxIndex: null,
          ...(c.registeredForDustGeneration === undefined ? {} : { registeredForDustGeneration: c.registeredForDustGeneration }),
        }),
      );
      const known = new Map([...this.state.outputs, ...created].map((o) => [outputKey(o), o]));
      const spent: UnshieldedRow[] = [];
      for (const s of message.spent) {
        const output = known.get(outputKey(s));
        // The ledger took the spend, so the output exists: the wallet's rows are behind.
        if (output === undefined || output.tokenType !== s.tokenType || output.value !== s.value) return { outcome: "gap", changed: 0 };
        spent.push({ ...output, spentHeight: height, spentTxIndex: s.txIndex });
      }
      // The created rows first: an output created and spent in one block is added, then marked.
      changed = this.apply(created) + this.apply(spent);
    }
    this.state.height = height;
    this.state.hash = hash;
    return { outcome: "applied", changed };
  }
}

/** Every page of a pass, from the first to the one with no cursor, each asked for at the longest the server gives. */
async function everyPage(page: (cursor: string | undefined, limit: number) => Promise<UnshieldedPage>): Promise<{ readonly height: number; readonly hash: string; readonly rows: UnshieldedRow[]; readonly pages: number }> {
  const first = await page(undefined, UNSHIELDED_PAGE_LIMIT);
  const rows = [...first.outputs];
  const seen = new Set<string>();
  let pages = 1;
  for (let cursor = first.nextCursor; cursor !== null; pages++) {
    if (seen.has(cursor)) throw new Error("the server gave the same cursor twice: the pages do not end");
    seen.add(cursor);
    const next = await page(cursor, UNSHIELDED_PAGE_LIMIT);
    rows.push(...next.outputs);
    cursor = next.nextCursor;
  }
  // The first page's height: the cursor carries it, and every later page is read at it.
  return { height: first.height, hash: first.hash, rows, pages };
}

/**
 * One read of the routes: every page of `outputs` and the changes since for a wallet that holds nothing, the changes
 * since the synced height otherwise. Nothing is kept of a read that fails part way. A wallet synced above the server's
 * committed height (`since-above-height`: another server behind the same address) keeps its rows and throws
 * {@link SinceAhead}.
 */
export async function readUnshielded(client: UnshieldedClient, wallet: UnshieldedWallet): Promise<UnshieldedRead> {
  const address = wallet.addressText;
  const since = wallet.state.height;
  let read: UnshieldedRead;
  if (since === null) {
    const all = await everyPage((cursor, limit) => client.outputs(address, cursor, limit));
    const after = await everyPage((cursor, limit) => client.changes(address, all.height, cursor, limit));
    // The rows of a first read are the wallet's rows: marks of an earlier state are kept by their key.
    const marks = new Map(wallet.state.outputs.flatMap((o) => (o.sentIn === undefined ? [] : [[outputKey(o), o.sentIn] as const])));
    wallet.state.outputs = [];
    const changed = wallet.apply(all.rows) + wallet.apply(after.rows);
    for (const o of wallet.state.outputs) {
      const mark = marks.get(outputKey(o));
      if (mark !== undefined) o.sentIn = mark;
    }
    wallet.state.height = after.height;
    wallet.state.hash = after.hash;
    read = { kind: "outputs", pages: all.pages + after.pages, rows: all.rows.length + after.rows.length, changed, height: after.height };
  } else {
    const got = await everyPage((cursor, limit) => client.changes(address, since, cursor, limit));
    // A frame may have moved the synced height past this answer's while it was read: its rows are still applied.
    let changed = wallet.apply(got.rows);
    if (got.height >= (wallet.state.height ?? 0)) {
      wallet.state.height = got.height;
      wallet.state.hash = got.hash;
    }
    let pages = got.pages;
    // The block times a frame's rows came without: only the outputs route gives them. Nothing else of its rows is taken.
    const timeless = wallet.timeless();
    if (timeless.length > 0) {
      const all = await everyPage((cursor, limit) => client.outputs(address, cursor, limit));
      pages += all.pages;
      const times = new Map(all.rows.map((row) => [outputKey(row), row.blockTime]));
      const wanted = new Set(timeless.map(outputKey));
      wallet.state.outputs = wallet.state.outputs.map((o) => {
        if (!wanted.has(outputKey(o))) return o;
        const time = times.get(outputKey(o)) ?? null;
        if (time === null) {
          wallet.timeAsked.add(outputKey(o));
          return o;
        }
        changed++;
        return { ...o, blockTime: time };
      });
    }
    read = { kind: "changes", pages, rows: got.rows.length, changed, height: got.height };
  }
  await wallet.save();
  wallet.lastRead = { ...read, at: new Date().toISOString() };
  return read;
}

/**
 * The block times of `wanted` rows the wallet holds without one, and whether they generate Dust where it does not know:
 * a topic's message carries no block time, a row stored before the wallet kept the flag has none, and the changes
 * since the synced height do not give such rows again. Read from `changes` above the height before the lowest of them
 * (every output from genesis when that is 0), every page; only those two fields are taken. Returns how many rows it
 * filled.
 */
export async function readBlockTimes(client: UnshieldedClient, wallet: UnshieldedWallet, wanted: readonly { readonly intentHash: string; readonly outputNo: number }[]): Promise<number> {
  const keys = new Set(wanted.map(outputKey));
  const lacks = (o: UnshieldedOutput) => keys.has(outputKey(o)) && (o.blockTime === null || o.registeredForDustGeneration === undefined);
  const missing = wallet.state.outputs.filter(lacks);
  if (missing.length === 0) return 0;
  const address = wallet.addressText;
  const lowest = Math.min(...missing.map((o) => o.height));
  const got = await everyPage((cursor, limit) => (lowest === 0 ? client.outputs(address, cursor, limit) : client.changes(address, lowest - 1, cursor, limit)));
  const given = new Map(got.rows.map((r) => [outputKey(r), r]));
  let filled = 0;
  wallet.state.outputs = wallet.state.outputs.map((o) => {
    const row = lacks(o) ? given.get(outputKey(o)) : undefined;
    const blockTime = o.blockTime ?? row?.blockTime ?? null;
    const generates = o.registeredForDustGeneration ?? row?.registeredForDustGeneration;
    if (blockTime === o.blockTime && generates === o.registeredForDustGeneration) return o;
    filled++;
    return { ...o, blockTime, ...(generates === undefined ? {} : { registeredForDustGeneration: generates }) };
  });
  if (filled > 0) await wallet.save();
  return filled;
}

export { SinceAhead };
