/**
 * A wallet's keys, derived on the device from its mnemonic: the BIP-39 seed (no passphrase), the wallet SDK's HD
 * derivation at `m/44'/2400'/0'/role/0` (role 3 Zswap, role 2 Dust, role 0 Night), then the ledger's
 * `ZswapSecretKeys.fromSeed` and `DustSecretKey.fromSeed`; the Night seed is the BIP-340 signing key of the unshielded
 * address. A 32-byte Zswap seed in hex is taken too (shielded only, as the iOS app takes one).
 *
 * Nothing here is logged, stored or sent. The scan's secret, the encryption secret key's scalar, is read from the
 * ledger package's explicit serialization and checked against the package's own encryption public key.
 */

import { WalletSeeds } from "@midnightntwrk/wallet-sdk-hd";
import { bech32m } from "@scure/base";
import { mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

import type { Kernel } from "../vendor/universal-client/scan/web/kernel.ts";
import { encryptionSecretKeyScalar } from "../vendor/universal-client/scan/web/secret-key.ts";
import { bigIntToLe, equalBytes, fromHex, sha256Hex, toHex } from "./lib/bytes.js";
import type { DustSecretKey, ZswapSecretKeys } from "@midnightntwrk/ledger-v9";

import type { Ledger } from "./platform/types.js";

export interface WalletKeys {
  /** The ledger's shielded keys. */
  readonly zswap: ZswapSecretKeys;
  /** The coin public key, hex. */
  readonly coinPublicKey: string;
  /** The encryption public key, hex. */
  readonly encryptionPublicKey: string;
  /** The encryption secret key's scalar, 32 bytes little-endian: for the scan and the pads only. */
  readonly scanSecret: Uint8Array;
  /** The ledger's Dust secret key; absent for a wallet opened from a Zswap seed alone. */
  readonly dust?: DustSecretKey;
  /** The Dust public key, a field element; with `dust`. */
  readonly dustPublicKey?: bigint;
  /**
   * The unshielded (Night) address, 32 bytes in hex: the ledger's `addressFromKey` of the verifying key of the Night
   * seed's signing key. Absent for a wallet opened from a Zswap seed alone.
   */
  readonly unshieldedAddress?: string;
  /** The verifying key of the unshielded address, hex: the owner an unshielded spend names. With `unshieldedAddress`. */
  readonly unshieldedVerifyingKey?: string;
  /** The Night seed, 32 bytes: the BIP-340 signing key of the unshielded address, for a spend's signature only. */
  readonly unshieldedSigningKey?: Uint8Array;
  /** A name for the wallet's stored data: a digest of its public keys, never a secret. */
  readonly walletId: string;
}

/** A mnemonic's words joined by single spaces, or a refusal. */
function normalized(mnemonic: string): string {
  const words = mnemonic.trim().toLowerCase().split(/\s+/).join(" ");
  if (!validateMnemonic(words, wordlist)) throw new Error("the mnemonic is not a valid BIP-39 phrase");
  return words;
}

/**
 * The keys of a secret the user typed: a BIP-39 mnemonic (12 to 24 words), or a 32-byte Zswap seed in hex. A mistyped
 * word is refused before anything is derived.
 */
export async function keysFromSecret(ledger: Ledger, kernel: Kernel, secret: string): Promise<WalletKeys> {
  const text = secret.trim();
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(text)) {
    const seed = fromHex(text.replace(/^0x/, ""), 32);
    try {
      return await walletKeys(ledger, kernel, seed, undefined, undefined);
    } finally {
      seed.fill(0);
    }
  }
  const master = mnemonicToSeedSync(normalized(text));
  let seeds: ReturnType<typeof WalletSeeds.fromMasterSeed> | undefined;
  try {
    seeds = WalletSeeds.fromMasterSeed(master);
    return await walletKeys(ledger, kernel, seeds.shielded, seeds.dust, seeds.unshielded);
  } finally {
    master.fill(0);
    seeds?.shielded.fill(0);
    seeds?.dust.fill(0);
    seeds?.unshielded.fill(0);
  }
}

async function walletKeys(ledger: Ledger, kernel: Kernel, zswapSeed: Uint8Array, dustSeed: Uint8Array | undefined, nightSeed: Uint8Array | undefined): Promise<WalletKeys> {
  const zswap = ledger.ZswapSecretKeys.fromSeed(zswapSeed);
  const scanSecret = encryptionSecretKeyScalar(zswap.encryptionSecretKey.yesIKnowTheSecurityImplicationsOfThis_serialize());
  if (!equalBytes(kernel.publicKey(scanSecret), fromHex(zswap.encryptionPublicKey, 32))) {
    throw new Error("the encryption secret key's scalar does not give the ledger's encryption public key");
  }
  const dust = dustSeed === undefined ? undefined : ledger.DustSecretKey.fromSeed(dustSeed);
  const dustPublicKey = dust?.publicKey;
  // The Night seed is the signing key itself (`signingKeyFromBip340` writes the same bytes as hex): a copy is kept for
  // an unshielded spend's signature, and cleared with the other keys.
  const unshieldedVerifyingKey = nightSeed === undefined ? undefined : ledger.signatureVerifyingKey({ tag: "schnorr", value: toHex(nightSeed) }).value;
  const unshieldedAddress = unshieldedVerifyingKey === undefined ? undefined : ledger.addressFromKey({ tag: "schnorr", value: unshieldedVerifyingKey });
  const publicText = `${zswap.coinPublicKey}/${zswap.encryptionPublicKey}/${dustPublicKey === undefined ? "" : dustPublicKey.toString(16)}`;
  const walletId = (await sha256Hex(new TextEncoder().encode(publicText))).slice(0, 24);
  return {
    zswap,
    coinPublicKey: zswap.coinPublicKey,
    encryptionPublicKey: zswap.encryptionPublicKey,
    scanSecret,
    ...(dust === undefined ? {} : { dust, dustPublicKey: dustPublicKey! }),
    ...(unshieldedAddress === undefined ? {} : { unshieldedAddress, unshieldedVerifyingKey: unshieldedVerifyingKey!, unshieldedSigningKey: nightSeed!.slice() }),
    walletId,
  };
}

/** Clears the secret keys held in the ledger package and the scan secret. */
export function clearKeys(keys: WalletKeys): void {
  keys.scanSecret.fill(0);
  keys.zswap.clear();
  keys.dust?.clear();
  keys.unshieldedSigningKey?.fill(0);
}

/** A non-negative integer in SCALE compact encoding, as the wallet SDK's `DustAddress` writes a Dust public key. */
export function scaleCompact(value: bigint): Uint8Array {
  if (value < 0n) throw new RangeError("a SCALE compact integer is not negative");
  if (value < 1n << 6n) return Uint8Array.of(Number(value) << 2);
  if (value < 1n << 14n) return bigIntToLe((value << 2n) | 1n, 2);
  if (value < 1n << 30n) return bigIntToLe((value << 2n) | 2n, 4);
  let length = 0;
  for (let v = value; v > 0n; v >>= 8n) length++;
  const out = new Uint8Array(1 + length);
  out[0] = ((length - 4) << 2) | 3;
  out.set(bigIntToLe(value, length), 1);
  return out;
}

/** The Bech32m prefix of a key or address of `type` (`shield-addr`, `shield-cpk`, `addr`, `dust`, …) on `network`. */
export const prefixFor = (type: string, network: string): string => (network === "mainnet" ? `mn_${type}` : `mn_${type}_${network}`);
const encode = (prefix: string, data: Uint8Array): string => bech32m.encode(prefix, bech32m.toWords(data), false);

/** The wallet's addresses on `network` (`preprod`, `preview`, `mainnet`, `undeployed`), as the wallet SDK writes them. */
export function addressesOf(keys: WalletKeys, network: string): { readonly shielded: string; readonly unshielded: string | null; readonly dust: string | null } {
  const shielded = encode(prefixFor("shield-addr", network), fromHex(keys.coinPublicKey + keys.encryptionPublicKey, 64));
  const unshielded = keys.unshieldedAddress === undefined ? null : encode(prefixFor("addr", network), fromHex(keys.unshieldedAddress, 32));
  const dust = keys.dustPublicKey === undefined ? null : encode(prefixFor("dust", network), scaleCompact(keys.dustPublicKey));
  return { shielded, unshielded, dust };
}

/** The prefix of a shielded address on `network`, for a page that checks a recipient's address. */
export const shieldedAddressPrefix = (network: string): string => prefixFor("shield-addr", network);

/** The prefix of an unshielded address on `network`. */
export const unshieldedAddressPrefix = (network: string): string => prefixFor("addr", network);

export { toHex };
