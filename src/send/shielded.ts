/**
 * The shielded part of a transfer (`docs/private-sync/shielded/path.md`, "The root a spend states"): the coins to
 * spend, each with its path to the root of the wallet's last sync, the payment and the change.
 *
 * - **A coin's path** comes from what the sync holds, with no request: the last manifest (its root, its `openRoot`,
 *   the tree's size), the full groups' roots of `file/paths`, and the coin's group record. It must lead to that
 *   manifest's root, or the coin is not spent.
 * - **An input** is made by the ledger package from a one-use `ZswapLocalState` built from that path alone
 *   (`./updates.ts`): its root must be the manifest's, and the spend's nullifier the coin's.
 * - **The outputs**: the payment, encrypted to the recipient's key, and the change back to this wallet.
 */

import type { UnprovenInput, UnprovenOffer } from "@midnightntwrk/ledger-v9";
import { bech32m } from "@scure/base";

import type { Kernel } from "../../vendor/universal-client/scan/web/kernel.ts";
import { shieldedAddressPrefix, type WalletKeys } from "../keys.js";
import { equalBytes, fromHex, leToBigInt, toHex } from "../lib/bytes.js";
import { GROUP_SIZE, groupsOf, type MerklePath, merklePath, NODE_BYTES } from "../lib/umbradb.js";
import type { Ledger } from "../platform/types.js";
import { kernelTreeHash } from "../sync/common.js";
import { isSpent, type ShieldedCoin, type ShieldedWallet } from "../sync/shielded.js";
import { serializeCollapsedUpdate, updatesAround } from "./updates.js";

/** A shielded address's two keys, hex. */
export interface Recipient {
  readonly coinPublicKey: string;
  readonly encryptionPublicKey: string;
}

/** The keys of a shielded address of `network`; throws on any other text. */
export function decodeShieldedAddress(address: string, network: string): Recipient {
  const decoded = bech32m.decode(address.trim() as `${string}1${string}`, false);
  const prefix = shieldedAddressPrefix(network);
  if (decoded.prefix !== prefix) throw new Error(`the address starts with ${decoded.prefix}, not ${prefix}`);
  const bytes = bech32m.fromWords(decoded.words);
  if (bytes.length !== 64) throw new Error("the address does not hold a shielded address's two keys");
  return { coinPublicKey: toHex(bytes.subarray(0, 32)), encryptionPublicKey: toHex(bytes.subarray(32)) };
}

/** A coin's path to the root of the wallet's last sync, from what that sync holds. */
export function coinPath(kernel: Kernel, wallet: ShieldedWallet, coin: ShieldedCoin): MerklePath {
  const m = wallet.state.manifest;
  if (m === null || m.names.paths === undefined) throw new Error("the wallet holds no manifest with the paths: sync first");
  const size = groupsOf(m, "paths").treeSize;
  if (coin.position >= size) throw new Error(`the coin at position ${coin.position} is past the tree of the last sync`);
  const group = Math.floor(coin.position / GROUP_SIZE);
  const held = wallet.groups.get(group);
  if (held === undefined) throw new Error(`the wallet has not read the group of position ${coin.position} yet: sync again`);
  if (!held.full && held.height !== m.height) throw new Error(`the group of position ${coin.position} was read while filling, at height ${held.height}: sync again`);
  const slot = coin.position % GROUP_SIZE;
  if (!equalBytes(held.record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES), fromHex(coin.commitment, 32))) {
    throw new Error("the group's slot does not hold the coin's commitment");
  }
  const roots = { size, closedRoots: wallet.roots, openRoot: fromHex(m.names.paths.openRoot!, 32) };
  return merklePath(kernelTreeHash(kernel), roots, coin.position, held.record, { expectedRoot: fromHex(m.names.paths.root!, 32), memo: wallet.memo, tree: wallet.tree });
}

/**
 * The coins a transfer may spend once synced: unspent, not in a transfer already sent, not held by a transaction
 * handed out (`held`, by position). A coin whose path waits for a sync is among them: the wallet syncs the coins it
 * chooses before the draft (`coinNotSynced`, Decision 8 of spec 00105), so the wait is no reason to leave one out.
 */
export function spendable(wallet: ShieldedWallet, type: string, held: ReadonlySet<number> = new Set()): ShieldedCoin[] {
  return wallet.state.coins.filter((c) => c.type === type && !isSpent(c) && c.sentIn === undefined && !held.has(c.position));
}

/**
 * Why a coin is not synced, or undefined when it is: synced, its path leads to the root of the last sync (its
 * `pathHeight` is that sync's height) and its group's record is held as `shieldedPath` takes it (a full group, or the
 * open group read at that height; a record whose answer failed its check is dropped). A draft spends only synced coins.
 */
export function coinNotSynced(wallet: ShieldedWallet, coin: ShieldedCoin): string | undefined {
  const height = wallet.state.manifest?.height;
  if (height === undefined) return "the wallet has not synced yet";
  if (coin.pathHeight === undefined) return "its group was not read yet";
  if (coin.pathHeight !== height) return `its path leads to the root of height ${coin.pathHeight}, not to the last sync's (${height})`;
  const held = wallet.groups.get(Math.floor(coin.position / GROUP_SIZE));
  if (held === undefined) return "its group's record was dropped: an answer failed its check";
  if (!held.full && held.height !== height) return `its group was read while filling, at height ${held.height}`;
  return undefined;
}

/**
 * The coins that pay `amount`: the smallest one that holds it, or, when none does, the largest first until they do
 * (each input is one proof).
 */
export function chooseCoins(coins: readonly ShieldedCoin[], amount: bigint): ShieldedCoin[] {
  if (amount <= 0n) throw new Error("the amount must be positive");
  const byValue = [...coins].sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : a.position - b.position));
  const one = byValue.find((c) => c.value >= amount);
  if (one !== undefined) return [one];
  const chosen: ShieldedCoin[] = [];
  let sum = 0n;
  for (const coin of byValue.reverse()) {
    chosen.push(coin);
    sum += coin.value;
    if (sum >= amount) return chosen;
  }
  throw new Error(`the coins that can be spent now hold ${sum}, less than ${amount}`);
}

export interface ShieldedTransfer {
  readonly offer: UnprovenOffer;
  readonly type: string;
  readonly inputs: readonly { readonly position: number; readonly value: bigint; readonly nullifier: string }[];
  /** The height whose root every input states, and that root (32 bytes little-endian, hex). */
  readonly rootHeight: number;
  readonly root: string;
  readonly payment: { readonly commitment: string; readonly value: bigint };
  readonly change: { readonly commitment: string; readonly value: bigint } | null;
}

/** One input: the coin spent from a one-use local state built from its path. */
function inputOf(ledger: Ledger, keys: WalletKeys, coin: ShieldedCoin, path: MerklePath): UnprovenInput {
  const info = { type: coin.type, nonce: coin.nonce, value: coin.value };
  if (ledger.coinCommitment(info, keys.coinPublicKey) !== coin.commitment) throw new Error(`the coin at position ${coin.position} does not give its commitment`);
  const { left, right } = updatesAround(coin.position, path.siblings);
  const update = (u: Parameters<typeof serializeCollapsedUpdate>[0]) => ledger.MerkleTreeCollapsedUpdate.deserialize(serializeCollapsedUpdate(u));
  let local = new ledger.ZswapLocalState();
  if (left !== null) local = local.applyCollapsedUpdate(update(left));
  if (local.firstFree !== BigInt(coin.position)) throw new Error(`the local state's next position is ${local.firstFree}, not ${coin.position}`);
  local = local.insertCoin(keys.zswap, info);
  for (const u of right) local = local.applyCollapsedUpdate(update(u));
  if (local.merkleTreeRoot !== leToBigInt(path.root)) throw new Error(`the local state of position ${coin.position} does not give the path's root`);
  const [, input] = local.spend(keys.zswap, { ...info, mt_index: BigInt(coin.position) }, 0);
  if (input.nullifier !== coin.nullifier) throw new Error(`the spend of position ${coin.position} does not give the coin's nullifier`);
  return input;
}

/** The offer that spends `coins` (of one token type), pays `amount` to `recipient` and returns the rest. */
export function shieldedTransfer(
  ledger: Ledger,
  kernel: Kernel,
  keys: WalletKeys,
  wallet: ShieldedWallet,
  args: { readonly coins: readonly ShieldedCoin[]; readonly recipient: Recipient; readonly amount: bigint },
): ShieldedTransfer {
  const { coins, recipient, amount } = args;
  const first = coins[0];
  if (first === undefined) throw new Error("no coin to spend");
  if (coins.some((c) => c.type !== first.type)) throw new Error("the coins are of more than one token type");
  const total = coins.reduce((sum, c) => sum + c.value, 0n);
  if (amount <= 0n || amount > total) throw new Error(`the amount ${amount} is not between 1 and the coins' ${total}`);
  let offer: UnprovenOffer | undefined;
  let root = "";
  const inputs: { position: number; value: bigint; nullifier: string }[] = [];
  for (const coin of coins) {
    const path = coinPath(kernel, wallet, coin);
    const input = inputOf(ledger, keys, coin, path);
    const part = ledger.ZswapOffer.fromInput(input);
    offer = offer === undefined ? part : offer.merge(part);
    root = toHex(path.root);
    inputs.push({ position: coin.position, value: coin.value, nullifier: coin.nullifier });
  }
  const pay = ledger.createShieldedCoinInfo(first.type, amount);
  const payOut = ledger.ZswapOutput.new(pay, 0, recipient.coinPublicKey, recipient.encryptionPublicKey);
  offer = offer!.merge(ledger.ZswapOffer.fromOutput(payOut));
  let change: ShieldedTransfer["change"] = null;
  if (amount < total) {
    const back = ledger.createShieldedCoinInfo(first.type, total - amount);
    const backOut = ledger.ZswapOutput.new(back, 0, keys.coinPublicKey, keys.encryptionPublicKey);
    offer = offer.merge(ledger.ZswapOffer.fromOutput(backOut));
    change = { commitment: backOut.commitment, value: total - amount };
  }
  const delta = offer.deltas.get(first.type) ?? 0n;
  if (delta !== 0n) throw new Error(`the offer is not balanced in its token: ${delta}`);
  return { offer, type: first.type, inputs, rootHeight: wallet.state.manifest!.height, root, payment: { commitment: payOut.commitment, value: amount }, change };
}
