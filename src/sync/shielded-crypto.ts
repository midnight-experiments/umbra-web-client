/**
 * The wallet's half of a shielded output (`shielded/read-record.md`): the six pads of the entry's point, elements 1 to
 * 5 rebuilt from the read record, the coin decrypted as the ledger does, and its commitment recomputed with the
 * wallet's own coin public key. A match of the commitments file is settled when the commitment's first 16 bytes are
 * the record's.
 */

import type { Kernel } from "../../vendor/universal-client/scan/web/kernel.ts";
import { bigIntToLe, equalBytes, fromHex, leToBigInt, toHex } from "../lib/bytes.js";
import { COMMITMENT_POINT_BYTES, readRecordParts, rebuildElements, SCALAR_FIELD_PRIME } from "../lib/umbradb.js";
import type { Ledger } from "../platform/types.js";

/** A shielded coin as the ledger's package takes it. */
export interface Coin {
  /** 32 bytes, hex. */
  readonly nonce: string;
  /** The token type, 32 bytes, hex. */
  readonly type: string;
  readonly value: bigint;
}

const BYTE = 1n << 8n;
const BYTES_31 = 1n << 248n;
const U128 = 1n << 128n;

/** The 32 bytes the ledger encodes as (last byte, bytes 0 to 30): hex. */
const bytes32 = (last: bigint, rest: bigint): string => toHex(bigIntToLe(rest, 31)) + toHex(Uint8Array.of(Number(last)));

/** The coin elements 1 to 5 (5 × 32 bytes) decrypt to under `pads` (6 × 32 bytes), or undefined when a message is out of its range. */
export function coinOf(elements: Uint8Array, pads: Uint8Array): Coin | undefined {
  const m = [1, 2, 3, 4, 5].map((i) => {
    const e = leToBigInt(elements.subarray(32 * (i - 1), 32 * i));
    const pad = leToBigInt(pads.subarray(32 * i, 32 * i + 32));
    return (((e - pad) % SCALAR_FIELD_PRIME) + SCALAR_FIELD_PRIME) % SCALAR_FIELD_PRIME;
  });
  const [m1, m2, m3, m4, m5] = m as [bigint, bigint, bigint, bigint, bigint];
  if (m1 >= BYTE || m2 >= BYTES_31 || m3 >= BYTE || m4 >= BYTES_31 || m5 >= U128) return undefined;
  return { nonce: bytes32(m1, m2), type: bytes32(m3, m4), value: m5 };
}

export interface SettledCoin {
  readonly coin: Coin;
  /** The coin's whole commitment, hex. */
  readonly commitment: string;
}

/**
 * Settles a match of the commitments file with the record read at its position. A reason when the record is not the
 * wallet's coin, or the cells are not the record's: the caller cannot tell the two apart.
 */
export function settleOutput(
  ledger: Ledger,
  kernel: Kernel,
  entry: Uint8Array,
  record: Uint8Array,
  keys: { readonly scanSecret: Uint8Array; readonly coinPublicKey: string },
): SettledCoin | { readonly reason: string } {
  const parts = readRecordParts(record);
  if (parts.elements === undefined) return { reason: "the record is of an output with no ciphertext" };
  const pads = kernel.pads(entry.subarray(0, COMMITMENT_POINT_BYTES), keys.scanSecret);
  if (pads === null) return { reason: "the entry's point is not one the ledger accepts" };
  const coin = coinOf(rebuildElements(parts.elements, pads), pads);
  if (coin === undefined) return { reason: "the record does not decrypt to a coin" };
  const commitment = ledger.coinCommitment(coin, keys.coinPublicKey);
  if (!equalBytes(fromHex(commitment).subarray(0, parts.commitment.length), parts.commitment)) return { reason: "the coin's commitment is not the record's" };
  return { coin, commitment };
}
