/**
 * A table's masks as the IPIR+SP client loads them (`ipir-sp/request-and-answer.md`, "The masks"): the magic `RNP3`,
 * the table's setup identifier, every served block's first mask in block order, then every block's second mask. The
 * server publishes one block's masks at a time, with no header, so the wallet computes the identifier itself
 * (`ipir-sp/setup-identifier.md`): the SHA-256 of 283 bytes that depend on the profile and the rows alone.
 */

import { concatBytes, sha256 } from "../lib/bytes.js";

const ASCII = (text: string): Uint8Array => new TextEncoder().encode(text);

function u64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
}

/** Bytes of one column block's masks under `ipir-sp-1`: two masks of 2,048 words of 29 bits. */
export const BLOCK_MASKS_BYTES = 14_848;
const HALF = BLOCK_MASKS_BYTES / 2;

const identifiers = new Map<number, Promise<Uint8Array>>();

/** The setup identifier of an `ipir-sp-1` table of `rows` rows, without the column count: 32 bytes. */
export function setupIdentifier(rows: number): Promise<Uint8Array> {
  let id = identifiers.get(rows);
  if (id === undefined) {
    const input = concatBytes([
      ASCII("ipir-sp/native/v1/setup"),
      ASCII("/umbradb-without-columns-v1/"),
      ASCII("reinspiring-native-experimental-v1"),
      // d, q, p, gadget bits, digits, dropped bits, sampler (Gaussian).
      ...[2048n, 1n << 54n, 1n << 16n, 19n, 2n, 16n, 0n].map(u64),
      ASCII("/two-mask-one-key-v1/"),
      ASCII("/rounded-public-masks-v1/"),
      u64(29n),
      u64(BigInt(rows)),
      u64(49n),
      u64(22n),
      new Uint8Array(32),
      new Uint8Array(32),
    ]);
    if (input.length !== 283) throw new Error(`the setup identifier hashes 283 bytes, built ${input.length}`);
    id = sha256(input);
    identifiers.set(rows, id);
  }
  return id;
}

/** The masks file of a table of `rows` rows from its served blocks' masks, block 0 first. */
export async function masksFile(rows: number, blocks: readonly Uint8Array[]): Promise<Uint8Array> {
  for (const [b, block] of blocks.entries()) {
    if (block.length !== BLOCK_MASKS_BYTES) throw new Error(`block ${b}'s masks are ${block.length} bytes, not ${BLOCK_MASKS_BYTES}`);
  }
  return concatBytes([ASCII("RNP3"), await setupIdentifier(rows), ...blocks.map((b) => b.subarray(0, HALF)), ...blocks.map((b) => b.subarray(HALF))]);
}
