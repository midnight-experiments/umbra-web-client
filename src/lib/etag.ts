/**
 * The `etag` of a public file of the private sync modules (`docs/private-sync/common/public-files.md`, "The `etag`"):
 * the SHA-256 of the file's identity and of the SHA-256 of its bytes, in lower-case hex. The manifest names it, and the
 * file route sends it as the `ETag` header. The server's own (`src/private-sync/tables/files/etag.ts`, not copied: it
 * uses Node.js's `crypto`) gives the same value; Web APIs only here.
 *
 * ```
 * etag = SHA-256( "umbradb-file-etag-1"      19 ASCII bytes
 *               ‖ 0x00
 *               ‖ genesis                    32 bytes
 *               ‖ era                        8 bytes, unsigned, little-endian
 *               ‖ length(module) ‖ module    unsigned LEB128, then ASCII
 *               ‖ length(name)   ‖ name      unsigned LEB128, then ASCII
 *               ‖ SHA-256(file bytes) )      32 bytes
 * ```
 *
 * A length is unsigned LEB128, which under 128 is one byte holding the length. A name is at most 64 characters
 * (`NAME`), so each length is written here as that one byte.
 */

import { fromHex, sha256, sha256Hex } from "./bytes.js";

export const FILE_ETAG_DOMAIN = "umbradb-file-etag-1";

/** Who a file is: what its `etag` hashes beside the hash of its bytes. */
export interface FileEtagContext {
  /** The chain's genesis hash, 64 lower-case hex digits: the manifest's `genesis`. */
  readonly genesis: string;
  /** The manifest's `eraFirstHeight`; 0 for a module whose manifest has none (`mod-shielded`). */
  readonly era: number;
  /** `mod-shielded`, `mod-dust`. */
  readonly module: string;
  /** The name the file route serves the file at: `commitments`, `spends-chunks`, … */
  readonly name: string;
}

const HEX = /^[0-9a-f]{64}$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The bytes the outer hash takes, for a file of `context` whose bytes hash to `contentHash` (32 bytes). */
export function fileEtagInput(context: FileEtagContext, contentHash: Uint8Array): Uint8Array {
  const { genesis, era, module, name } = context;
  if (!HEX.test(genesis)) throw new RangeError("a file etag's genesis is 64 lower-case hex digits");
  if (!Number.isSafeInteger(era) || era < 0) throw new RangeError(`a file etag's era is a whole number, not ${String(era)}`);
  if (!NAME.test(module)) throw new RangeError(`a file etag's module is lower-case letters, digits and dashes, not ${JSON.stringify(module)}`);
  if (!NAME.test(name)) throw new RangeError(`a file etag's name is lower-case letters, digits and dashes, not ${JSON.stringify(name)}`);
  if (contentHash.length !== 32) throw new RangeError(`a file's content hash is 32 bytes, not ${contentHash.length}`);
  const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
  const parts = [ascii(FILE_ETAG_DOMAIN), Uint8Array.of(0), fromHex(genesis, 32), new Uint8Array(8), Uint8Array.of(module.length), ascii(module), Uint8Array.of(name.length), ascii(name), contentHash];
  new DataView(parts[3]!.buffer).setBigUint64(0, BigInt(era), true);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The `etag` of a file of `context` whose bytes hash to `contentHash`, lower-case hex. */
export function fileEtag(context: FileEtagContext, contentHash: Uint8Array): Promise<string> {
  return sha256Hex(fileEtagInput(context, contentHash));
}

/** The `etag` of a file of `context` whose bytes are `bytes`: their SHA-256 once, then the outer hash. */
export async function etagOfBytes(context: FileEtagContext, bytes: Uint8Array): Promise<string> {
  return fileEtag(context, await sha256(bytes));
}
