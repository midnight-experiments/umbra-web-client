/**
 * A Merkle path as the collapsed updates the ledger's one-use local states take (`docs/private-sync/common/
 * merkle-path.md`, "Assembling a path"; the earlier proof of concept's `client/tree.ts`, whose serialization was
 * compared byte for byte with the ledger's over 11,484 ranges).
 *
 * A local state that holds one leaf at position i with its path is built from the 32 siblings alone:
 *
 * 1. one update over the positions 0 … i − 1, whose hashes are the path's left siblings, highest first;
 * 2. the leaf inserted, which lands at i;
 * 3. one single-hash update per right sibling that is not empty, lowest first.
 *
 * An update is `"midnight:merkle-tree-collapsed-update[v1]:" compact(start) compact(end) compact(count) compact(hash)…`
 * with `end` inclusive and every integer in SCALE compact form.
 */

import { scaleCompact } from "../keys.js";
import { concatBytes, leToBigInt } from "../lib/bytes.js";
import { TREE_DEPTH } from "../../vendor/umbradb/src/private-sync/merkle/index.js";

const PREFIX = new TextEncoder().encode("midnight:merkle-tree-collapsed-update[v1]:");

export interface CollapsedUpdate {
  readonly start: bigint;
  /** Inclusive. */
  readonly end: bigint;
  readonly hashes: readonly bigint[];
}

export function serializeCollapsedUpdate(update: CollapsedUpdate): Uint8Array {
  return concatBytes([PREFIX, scaleCompact(update.start), scaleCompact(update.end), scaleCompact(BigInt(update.hashes.length)), ...update.hashes.map(scaleCompact)]);
}

/** The updates around leaf `position` from its 32 siblings (bottom up, 32 bytes little-endian each). */
export function updatesAround(position: number, siblings: readonly Uint8Array[]): { readonly left: CollapsedUpdate | null; readonly right: readonly CollapsedUpdate[] } {
  if (siblings.length !== TREE_DEPTH) throw new Error(`a path has ${TREE_DEPTH} siblings, not ${siblings.length}`);
  const index = BigInt(position);
  const values = siblings.map(leToBigInt);
  const leftHashes: bigint[] = [];
  const right: CollapsedUpdate[] = [];
  for (let level = TREE_DEPTH - 1; level >= 0; level--) if (((index >> BigInt(level)) & 1n) === 1n) leftHashes.push(values[level]!);
  for (let level = 0; level < TREE_DEPTH; level++) {
    if (((index >> BigInt(level)) & 1n) === 0n && values[level] !== 0n) {
      const start = ((index >> BigInt(level)) ^ 1n) << BigInt(level);
      right.push({ start, end: start + (1n << BigInt(level)) - 1n, hashes: [values[level]!] });
    }
  }
  return { left: index > 0n ? { start: 0n, end: index - 1n, hashes: leftHashes } : null, right };
}
