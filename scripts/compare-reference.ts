/**
 * Compares what the web wallet synced through private sync with a reference reading of the same wallet made with the
 * ordinary wallet sync (the official wallet SDK through the official indexer).
 *
 *   node --import tsx scripts/compare-reference.ts --wallet results/wallet.json --reference <classic-sync.json>
 *
 * `--wallet` is the file `scripts/headless-sync.ts --history --out` (or `scripts/browser-sync.ts --out`) writes. The
 * two readings are compared at the reference's height H:
 *
 * - **Shielded.** The Zswap tree only grows, so the wallet's coins at H are those at positions below the tree's size
 *   at H (the reference's `chainTreeEnds.zswapEndIndex`). A coin is spent at H when the wallet read its spend's height
 *   (the nullifier record) and it is at or below H. For each coin: commitment, position, token, value, nullifier,
 *   spent or not; then the balance of each token over the unspent ones.
 * - **Dust.** For each chain, by its Night's initial nonce: the generation index, the Night's value and spent time,
 *   the chain's current coin (position, commitment, sequence, initial value, creation time, nonce), and its value at
 *   the reference's block time by the ledger's `updatedValue`; then the Dust balance at that time. A chain that paid a
 *   fee between the two heights is reported, not projected back.
 *
 * Exits 0 when nothing differs, 1 otherwise; `--out` writes every check as JSON.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import * as ledger from "@midnightntwrk/ledger-v9";

const { values } = parseArgs({
  options: {
    wallet: { type: "string", default: "results/wallet.json" },
    reference: { type: "string" },
    out: { type: "string" },
  },
});
if (values.reference === undefined) {
  process.stderr.write("--reference <classic-sync.json> is needed: the reference reading of the same wallet\n");
  process.exit(2);
}

interface Check {
  readonly what: string;
  readonly reference: unknown;
  readonly wallet: unknown;
  readonly equal: boolean;
  readonly note?: string;
}

const checks: Check[] = [];
const check = (what: string, reference: unknown, wallet: unknown, note?: string): void => {
  checks.push({ what, reference, wallet, equal: JSON.stringify(reference) === JSON.stringify(wallet), ...(note === undefined ? {} : { note }) });
};

const file = JSON.parse(readFileSync(values.wallet, "utf8"));
const view = file.view;
const ref = JSON.parse(readFileSync(values.reference, "utf8"));
const H: number = ref.reading.height;
const refTime = new Date(ref.reading.blockTimestamp);
const zswapEnd = Number(ref.reading.chainTreeEnds.zswapEndIndex);
const dustEnd = Number(ref.reading.chainTreeEnds.dustCommitmentEndIndex);

const notes: string[] = [];
if (view.shielded.height < H) notes.push(`the wallet's shielded height ${view.shielded.height} is below the reference's ${H}: sync again and compare again`);
if (view.dust !== null && view.dust.height < H) notes.push(`the wallet's Dust height ${view.dust.height} is below the reference's ${H}: sync again and compare again`);

// ── The addresses: the keys' derivation from the mnemonic ───────────────────────────────────────────────────────
check("the shielded address", ref.addresses.shielded, view.addresses.shielded);
check("the unshielded address", ref.addresses.unshielded, view.addresses.unshielded ?? null);
check("the Dust address", ref.addresses.dust, view.addresses.dust);

// ── Shielded ─────────────────────────────────────────────────────────────────────────────────────────────────────
interface Row {
  commitment: string;
  position: number;
  token: string;
  value: string;
  nullifier: string;
  spent: boolean;
}
const refCoins: Row[] = (ref.shielded.coins as any[]).map((c) => ({
  commitment: c.commitment,
  position: Number(c.mtIndex),
  token: c.tokenType,
  value: c.value,
  nullifier: c.nullifier,
  spent: c.spent,
}));
let unreadSpends = 0;
const walletCoins: Row[] = (view.shielded.coins as any[])
  .filter((c) => c.position < zswapEnd)
  .map((c) => {
    // Spent at H: the spend's height, read from the nullifier record, is at or below H.
    let spent: boolean = c.spent;
    if (c.spent && c.spentHeight === undefined) unreadSpends++;
    else if (c.spent) spent = c.spentHeight <= H;
    return { commitment: c.commitment, position: c.position, token: c.type, value: c.value, nullifier: c.nullifier, spent };
  });
if (unreadSpends > 0) notes.push(`${unreadSpends} spent coin(s) have no spend height read (run the sync with --history): taken as spent at ${H}`);
const later = (view.shielded.coins as any[]).filter((c) => c.position >= zswapEnd).length;
if (later > 0) notes.push(`${later} coin(s) of the wallet lie at or past the tree's size at ${H} (${zswapEnd}): received after the reference, left out`);

const byCommitment = (rows: Row[]): Map<string, Row> => new Map(rows.map((r) => [r.commitment, r]));
const refBy = byCommitment(refCoins);
const walletBy = byCommitment(walletCoins);
check("shielded: the number of coins", refCoins.length, walletCoins.length);
// Where each spent coin was spent: the height the wallet read from the nullifier record against the reference's history.
{
  const refHeights = Object.fromEntries((ref.shielded.coins as any[]).filter((c) => c.spent && c.spentBy?.height != null).map((c) => [c.commitment, c.spentBy.height]));
  const walletHeights = Object.fromEntries(
    (view.shielded.coins as any[]).filter((c) => c.position < zswapEnd && c.spent && c.spentHeight !== undefined && c.spentHeight <= H).map((c) => [c.commitment, c.spentHeight]),
  );
  const sortedBy = (o: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  check("shielded: the height each spent coin was spent at", sortedBy(refHeights), sortedBy(walletHeights), "the wallet's heights come from the nullifier table, read on demand");
}
for (const [commitment, r] of refBy) {
  const w = walletBy.get(commitment);
  if (w === undefined) check(`shielded coin ${commitment.slice(0, 16)}… at position ${r.position}`, r, null, "the wallet did not find this coin");
  else check(`shielded coin ${commitment.slice(0, 16)}… at position ${r.position}`, r, w);
}
for (const [commitment, w] of walletBy) {
  if (!refBy.has(commitment)) check(`shielded coin ${commitment.slice(0, 16)}… at position ${w.position}`, null, w, "the reference does not have this coin");
}
const balances = (rows: Row[]): Record<string, string> => {
  const sums = new Map<string, bigint>();
  for (const r of rows) if (!r.spent) sums.set(r.token, (sums.get(r.token) ?? 0n) + BigInt(r.value));
  return Object.fromEntries([...sums].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v.toString()]));
};
const sorted = (o: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
check("shielded: the balance of each token over the unspent coins", sorted(ref.shielded.balancesOverUnspent), balances(walletCoins));
check("shielded: the reference's own balances (the SDK's)", sorted(ref.shielded.sdkBalances ?? ref.shielded.balancesOverUnspent), balances(walletCoins), "the SDK's balance counts available coins; a pending coin would differ here and not above");

// ── Dust ─────────────────────────────────────────────────────────────────────────────────────────────────────────
if (view.dust === null) notes.push("the wallet synced no Dust");
else {
  const p = ref.dust.parameters;
  const parameters = new ledger.DustParameters(BigInt(p.nightDustRatio), BigInt(p.generationDecayRate), BigInt(p.dustGracePeriodSeconds));
  const owner = BigInt(ref.addresses.dustPublicKey);
  const refChains = ref.dust.chains as any[];
  const walletChains = view.dust.chains as any[];
  check("dust: the number of chains", refChains.length, walletChains.length);
  let walletSum = 0n;
  for (const r of refChains) {
    const w = walletChains.find((c) => c.backingNight === r.backingNight);
    const label = `dust chain of Night ${String(r.backingNight).slice(0, 16)}…`;
    if (w === undefined) {
      check(label, r.currentCoin, null, "the wallet did not find this chain");
      continue;
    }
    const refRow = {
      generationIndex: r.generationIndex === null ? null : Number(r.generationIndex),
      nightValue: r.generation?.value ?? null,
      nightSpent: r.generation?.dtime ?? null,
      position: Number(r.currentCoin.commitmentMtIndex),
      commitment: r.currentCoin.commitment,
      seq: r.currentCoin.seq,
      initialValue: r.currentCoin.initialValue,
      ctime: r.currentCoin.ctime,
      nonce: r.currentCoin.nonce,
    };
    const walletRow = {
      generationIndex: r.generationIndex === null ? null : w.index,
      nightValue: w.nightValue,
      nightSpent: w.nightSpentTime === null ? null : new Date(Number(w.nightSpentTime) * 1000).toISOString(),
      position: w.position,
      commitment: w.commitment,
      seq: w.seq,
      initialValue: w.initialValue,
      ctime: w.ctime,
      nonce: w.nonce,
    };
    const moved = w.position >= dustEnd;
    check(label, refRow, walletRow, moved ? `the wallet's coin is at position ${w.position}, past the tree's size at ${H} (${dustEnd}): the chain paid a fee after the reference` : undefined);
    const dtime = w.nightSpentTime === null ? undefined : new Date(Number(w.nightSpentTime) * 1000);
    const value = ledger.updatedValue(new Date(w.ctime), BigInt(w.initialValue), { value: BigInt(w.nightValue), owner, nonce: w.backingNight, dtime }, refTime, parameters);
    walletSum += value;
    check(`${label}: its value at the reference's block time`, r.valueAtReadingBlockTime, value.toString());
  }
  for (const w of walletChains) {
    if (!refChains.some((r) => r.backingNight === w.backingNight)) check(`dust chain of Night ${String(w.backingNight).slice(0, 16)}…`, null, { index: w.index, position: w.position }, "the reference does not have this chain");
  }
  check(`dust: the balance at the reference's block time (${refTime.toISOString()}), in specks`, ref.dust.balance.atReadingBlockTime.sdk, walletSum.toString());
  check("dust: the parameters", { nightDustRatio: p.nightDustRatio, generationDecayRate: p.generationDecayRate, dustGracePeriodSeconds: p.dustGracePeriodSeconds }, file.view.parameters?.dust ?? null);
}

const different = checks.filter((c) => !c.equal);
const out = process.stdout;
out.write(`reference: height ${H} (${ref.reading.blockTimestamp}), ${refCoins.length} shielded coins, ${(ref.dust.chains as unknown[]).length} Dust chains\n`);
out.write(`wallet:    shielded height ${view.shielded.height}, Dust height ${view.dust?.height ?? "–"}; server ${view.server}\n`);
for (const c of checks) out.write(`${c.equal ? "  equal " : "  DIFFERS"}  ${c.what}${c.note !== undefined && !c.equal ? `  (${c.note})` : ""}\n`);
for (const c of different) out.write(`\n${c.what}\n  reference: ${JSON.stringify(c.reference)}\n  wallet:    ${JSON.stringify(c.wallet)}\n`);
for (const n of notes) out.write(`note: ${n}\n`);
out.write(`\n${checks.length - different.length} of ${checks.length} checks equal${different.length === 0 ? "" : `; ${different.length} differ`}\n`);
if (values.out !== undefined) writeFileSync(values.out, `${JSON.stringify({ reference: { height: H, time: ref.reading.blockTimestamp }, wallet: { shieldedHeight: view.shielded.height, dustHeight: view.dust?.height ?? null }, checks, notes }, null, 2)}\n`);
process.exit(different.length === 0 && !notes.some((n) => n.includes("sync again")) ? 0 : 1);
