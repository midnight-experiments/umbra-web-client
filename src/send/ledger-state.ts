/**
 * A blank ledger state that holds given unshielded outputs, each with its creation time: the reference state of the
 * check before a dApp's transaction goes back, so that the ledger counts the Dust a registration's NIGHT would have
 * generated (`generationless_fee_availability` reads each input's `UtxoMeta.ctime` from the state's UTXO set; a blank
 * state holds none and counts 0).
 *
 * The ledger package has no call that puts an output in a state (`LedgerState.utxo` is read only and `UtxoState` has no
 * serialization), so the state is written in the ledger's own storage format and read back with `LedgerState.deserialize`:
 *
 * - A state serializes as `midnight:<tag>:` and a list of nodes, each its children (indices of nodes before it) and its
 *   bytes, the root last, every count a SCALE compact integer. The ledger reads only the one list it writes itself
 *   (`serialize_to_node_list`: each node once, in one order), which `nodeList` gives.
 * - The UTXO set is a node with no bytes whose one child is a Merkle-Patricia trie keyed by the SHA-256 of each output's
 *   bytes, 64 nibbles. A leaf (`1`) holds the pair of the output and its `UtxoMeta` (the creation time in whole
 *   seconds); an extension (`3`) a path of nibbles; a branch (`2`) 16 children, an absent one the empty node (`0`); each
 *   node also the count of outputs under it and the NIGHT they hold. The ledger refuses a trie that is not canonical.
 * - Read back, the state must hold exactly the outputs given, each at its time, and the parameters given; anything else
 *   throws. A blank state of another layout is refused, not guessed at.
 *
 * Written against `@midnightntwrk/ledger-v9` 1.0.1; checked byte for byte against the tries the ledger builds itself.
 */

import type { LedgerParameters, LedgerState, Utxo } from "@midnightntwrk/ledger-v9";

import { fromHex, sha256, toHex } from "../lib/bytes.js";
import type { Ledger } from "../platform/types.js";

/** An unshielded output, and the time of the block that made it: the ledger keeps it in whole seconds, rounded down. */
export interface CreatedOutput {
  readonly utxo: Utxo;
  readonly ctime: Date;
}

/** Whole seconds since 1970, rounded down, as the ledger keeps a time. */
export const ledgerSeconds = (time: Date): bigint => BigInt(Math.floor(time.getTime() / 1000));

/** A SCALE compact integer. */
function compact(value: bigint): number[] {
  if (value < 0n) throw new RangeError("a compact integer is not negative");
  if (value < 1n << 6n) return [Number(value << 2n)];
  if (value < 1n << 14n) {
    const v = Number((value << 2n) | 1n);
    return [v & 0xff, v >> 8];
  }
  if (value < 1n << 30n) {
    const v = (value << 2n) | 2n;
    return [0, 1, 2, 3].map((i) => Number((v >> BigInt(8 * i)) & 0xffn));
  }
  const bytes: number[] = [];
  for (let v = value; v > 0n; v >>= 8n) bytes.push(Number(v & 0xffn));
  return [((bytes.length - 4) << 2) | 3, ...bytes];
}

function readCompact(bytes: Uint8Array, at: number): [bigint, number] {
  const first = bytes[at];
  if (first === undefined) throw new Error("the serialized state ends early");
  const mode = first & 3;
  const byte = (i: number): bigint => {
    const b = bytes[at + i];
    if (b === undefined) throw new Error("the serialized state ends early");
    return BigInt(b);
  };
  if (mode === 0) return [BigInt(first >> 2), at + 1];
  if (mode === 1) return [(byte(0) | (byte(1) << 8n)) >> 2n, at + 2];
  if (mode === 2) return [(byte(0) | (byte(1) << 8n) | (byte(2) << 16n) | (byte(3) << 24n)) >> 2n, at + 4];
  const length = (first >> 2) + 4;
  let value = 0n;
  for (let i = length; i >= 1; i--) value = (value << 8n) | byte(i);
  return [value, at + 1 + length];
}

/** A node of the storage graph: its bytes and its children. */
interface StorageNode {
  readonly data: Uint8Array;
  readonly kids: readonly StorageNode[];
}

/** The serialized state's tag and its graph, the root last. */
function readGraph(bytes: Uint8Array): { readonly tag: Uint8Array; readonly root: StorageNode } {
  let at = 0;
  for (let colons = 0; colons < 2; at++) {
    if (at >= bytes.length) throw new Error("the serialized state has no tag");
    if (bytes[at] === 0x3a) colons++;
  }
  const tag = bytes.slice(0, at);
  let count: bigint;
  [count, at] = readCompact(bytes, at);
  const nodes: StorageNode[] = [];
  for (let n = 0n; n < count; n++) {
    let kidCount: bigint;
    [kidCount, at] = readCompact(bytes, at);
    const kids: StorageNode[] = [];
    for (let k = 0n; k < kidCount; k++) {
      let index: bigint;
      [index, at] = readCompact(bytes, at);
      const kid = nodes[Number(index)];
      if (kid === undefined) throw new Error("a node of the serialized state names a child after it");
      kids.push(kid);
    }
    let length: bigint;
    [length, at] = readCompact(bytes, at);
    nodes.push({ data: bytes.slice(at, at + Number(length)), kids });
    at += Number(length);
  }
  const root = nodes.at(-1);
  if (root === undefined || at !== bytes.length) throw new Error("the serialized state is not one list of nodes");
  return { tag, root };
}

/** A node's key in the storage: SHA-256 of its length (4 bytes, little-endian), its bytes and its children's keys. */
async function keysOf(root: StorageNode): Promise<Map<StorageNode, string>> {
  const keys = new Map<StorageNode, string>();
  const keyOf = async (node: StorageNode): Promise<string> => {
    const known = keys.get(node);
    if (known !== undefined) return known;
    const kids: Uint8Array[] = [];
    for (const kid of node.kids) kids.push(fromHex(await keyOf(kid)));
    const input = new Uint8Array(4 + node.data.length + 32 * kids.length);
    new DataView(input.buffer).setUint32(0, node.data.length, true);
    input.set(node.data, 4);
    kids.forEach((k, i) => input.set(k, 4 + node.data.length + 32 * i));
    const key = toHex(await sha256(input));
    keys.set(node, key);
    return key;
  };
  await keyOf(root);
  return keys;
}

/**
 * The graph as the ledger lists it (`serialize_to_node_list`): each node once, by its key; in-edges counted from a
 * walk that takes the last node pushed first; then Kahn's order from the root, the last node pushed first; the list is
 * that order reversed, so that every child comes before its parents.
 */
function nodeList(root: StorageNode, keys: ReadonlyMap<StorageNode, string>): { readonly data: Uint8Array; readonly kids: number[] }[] {
  const key = (node: StorageNode): string => keys.get(node)!;
  const incoming = new Map<string, number>();
  const byKey = new Map<string, StorageNode>();
  const walk = [root];
  for (let node = walk.pop(); node !== undefined; node = walk.pop()) {
    if (byKey.has(key(node))) continue;
    for (const kid of node.kids) {
      incoming.set(key(kid), (incoming.get(key(kid)) ?? 0) + 1);
      walk.push(kid);
    }
    byKey.set(key(node), node);
  }
  const order = new Map<string, number>();
  const ready = [root];
  for (let node = ready.pop(); node !== undefined; node = ready.pop()) {
    if (order.has(key(node))) continue;
    order.set(key(node), order.size);
    for (const kid of node.kids) {
      const left = incoming.get(key(kid))! - 1;
      incoming.set(key(kid), left);
      if (left === 0) ready.push(kid);
    }
  }
  const last = order.size - 1;
  const list = new Array<{ readonly data: Uint8Array; readonly kids: number[] }>(order.size);
  for (const [k, i] of order) {
    const node = byKey.get(k)!;
    list[last - i] = { data: node.data, kids: node.kids.map((kid) => last - order.get(key(kid))!) };
  }
  return list;
}

function writeGraph(tag: Uint8Array, list: readonly { readonly data: Uint8Array; readonly kids: readonly number[] }[]): Uint8Array {
  const out: number[] = [...tag, ...compact(BigInt(list.length))];
  for (const node of list) {
    out.push(...compact(BigInt(node.kids.length)));
    for (const kid of node.kids) out.push(...compact(BigInt(kid)));
    out.push(...compact(BigInt(node.data.length)), ...node.data);
  }
  return Uint8Array.from(out);
}

/** An output's bytes (`Utxo`'s serialization): its value, owner, token type, intent hash and output number. */
const outputBytes = (utxo: Utxo): Uint8Array =>
  Uint8Array.from([...compact(utxo.value), ...fromHex(utxo.owner, 32), ...fromHex(utxo.type, 32), ...fromHex(utxo.intentHash, 32), ...compact(BigInt(utxo.outputNo))]);

const outputName = (utxo: Utxo): string => `${utxo.intentHash.toLowerCase()}/${utxo.outputNo}`;

/** A trie node's count of outputs and the NIGHT they hold (the ledger's `NightAnn`). */
const annotation = (count: bigint, night: bigint): number[] => [...compact(count), ...compact(night)];

/** The nibbles of a path, two to a byte, after its length (a byte) and the bytes' count. */
const path = (nibbles: readonly number[]): number[] => {
  const packed: number[] = [];
  for (let i = 0; i < nibbles.length; i += 2) packed.push((nibbles[i]! << 4) | (nibbles[i + 1] ?? 0));
  return [nibbles.length, ...compact(BigInt(packed.length)), ...packed];
};

const EMPTY: StorageNode = { data: Uint8Array.of(0), kids: [] };
const isEmpty = (node: StorageNode): boolean => node.kids.length === 0 && node.data.length === 1 && node.data[0] === 0;

/** The canonical trie of `leaves` below `depth` nibbles of their paths. */
function trie(leaves: readonly { readonly nibbles: readonly number[]; readonly night: bigint; readonly pair: StorageNode }[], depth: number): StorageNode {
  const count = BigInt(leaves.length);
  const night = leaves.reduce((sum, l) => sum + l.night, 0n);
  const first = leaves[0]!;
  if (leaves.length === 1) {
    const leaf: StorageNode = { data: Uint8Array.from([1, ...annotation(1n, night)]), kids: [first.pair] };
    const rest = first.nibbles.slice(depth);
    return rest.length === 0 ? leaf : { data: Uint8Array.from([3, ...annotation(1n, night), ...path(rest)]), kids: [leaf] };
  }
  let shared = 0;
  while (depth + shared < first.nibbles.length && leaves.every((l) => l.nibbles[depth + shared] === first.nibbles[depth + shared])) shared++;
  const at = depth + shared;
  if (at >= first.nibbles.length) throw new Error("two outputs have one key");
  const kids = Array.from({ length: 16 }, (_, nibble) => {
    const under = leaves.filter((l) => l.nibbles[at] === nibble);
    return under.length === 0 ? EMPTY : trie(under, at + 1);
  });
  const branch: StorageNode = { data: Uint8Array.from([2, ...annotation(count, night)]), kids };
  return shared === 0 ? branch : { data: Uint8Array.from([3, ...annotation(count, night), ...path(first.nibbles.slice(depth, at))]), kids: [branch] };
}

/**
 * A blank ledger state of `network` under `parameters` that holds `outputs`, each created at its time (an output given
 * twice is held once, at its first time). Throws when the state the ledger reads back is not that.
 */
export async function blankStateHolding(ledger: Ledger, network: string, parameters: LedgerParameters, outputs: readonly CreatedOutput[]): Promise<LedgerState> {
  const blank = ledger.LedgerState.blank(network);
  blank.parameters = parameters;
  const { tag, root } = readGraph(blank.serialize());
  // The UTXO set of a blank state: the one child of the root with no bytes whose one child is the empty trie.
  const sets = root.kids.flatMap((kid, i) => (kid.data.length === 0 && kid.kids.length === 1 && isEmpty(kid.kids[0]!) ? [i] : []));
  if (sets.length !== 1) throw new Error("the ledger package's blank state is not of the layout this wallet writes outputs into");
  const unique = [...new Map(outputs.map((o) => [outputName(o.utxo), o])).values()];
  const NIGHT = ledger.nativeToken().raw;
  const leaves = [];
  for (const { utxo, ctime } of unique) {
    const bytes = outputBytes(utxo);
    const nibbles = [...(await sha256(bytes))].flatMap((b) => [b >> 4, b & 0x0f]);
    const meta: StorageNode = { data: Uint8Array.from(compact(ledgerSeconds(ctime))), kids: [] };
    leaves.push({ nibbles, night: utxo.type === NIGHT ? utxo.value : 0n, pair: { data: new Uint8Array(), kids: [{ data: bytes, kids: [] }, meta] } });
  }
  const set: StorageNode = { data: new Uint8Array(), kids: [leaves.length === 0 ? EMPTY : trie(leaves, 0)] };
  const next: StorageNode = { data: root.data, kids: root.kids.map((kid, i) => (i === sets[0] ? set : kid)) };
  const state = ledger.LedgerState.deserialize(writeGraph(tag, nodeList(next, await keysOf(next))));
  const held = state.utxo;
  const wrong = unique.find(({ utxo, ctime }) => held.lookupMeta(utxo)?.ctime.getTime() !== Number(ledgerSeconds(ctime)) * 1000);
  if (held.utxos.size !== unique.length || wrong !== undefined || toHex(state.parameters.serialize()) !== toHex(parameters.serialize())) {
    throw new Error(`the ledger package did not read back the outputs written into its state${wrong === undefined ? "" : `: ${outputName(wrong.utxo)}`}`);
  }
  return state;
}
