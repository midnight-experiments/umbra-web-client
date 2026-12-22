/**
 * A transfer from the command line: sync, prepare (coins, paths, fee, proofs, check), and, only with `--submit`, send
 * it to the node and follow it to finality. With `--unshielded` the transfer spends unshielded outputs, to an
 * unshielded address (`--token` is then an unshielded token type: 64 zeros for Night).
 *
 *   node --env-file=<file with the mnemonic> --import tsx scripts/send.ts --to ADDRESS --token HEX --amount UNITS
 *        [--unshielded] [--env NAME] [--server URL] [--prover URL] [--node WS-URL] [--submit] [--out FILE]
 *
 * `--amount` is in base units. Without `--submit` nothing reaches the chain. The mnemonic is read from the environment
 * variable `--env` names and handed to the wallet code in memory; only public values are written.
 */

import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { nodePlatform } from "../src/platform/node.js";
import { PREPROD_GENESIS, Wallet } from "../src/wallet.js";

const { values } = parseArgs({
  options: {
    server: { type: "string", default: "http://127.0.0.1:10540" },
    prover: { type: "string", default: "http://127.0.0.1:10573" },
    node: { type: "string" },
    env: { type: "string", default: "PSS_MNEMONIC_A" },
    genesis: { type: "string", default: PREPROD_GENESIS },
    network: { type: "string", default: "preprod" },
    to: { type: "string" },
    token: { type: "string" },
    amount: { type: "string" },
    unshielded: { type: "boolean", default: false },
    submit: { type: "boolean", default: false },
    out: { type: "string" },
  },
});

const secret = process.env[values.env];
if (secret === undefined || secret.trim() === "") {
  process.stderr.write(`the environment variable ${values.env} holds no mnemonic\n`);
  process.exit(2);
}
if (values.to === undefined || values.token === undefined || values.amount === undefined || !/^\d+$/.test(values.amount)) {
  process.stderr.write("--to ADDRESS --token HEX --amount UNITS (base units) are needed\n");
  process.exit(2);
}
if (values.submit && values.node === undefined) {
  process.stderr.write("--submit needs --node\n");
  process.exit(2);
}

const out = process.stdout;
const platform = await nodePlatform();
const wallet = await Wallet.open(platform, values.server, secret, {
  ...(values.genesis === "any" ? {} : { expectedGenesis: values.genesis }),
  network: values.network,
  prover: values.prover,
  ...(values.node === undefined ? {} : { node: values.node }),
});

let code = 0;
const record: Record<string, unknown> = {};
try {
  const sync = await wallet.sync();
  if (sync.error !== undefined) throw new Error(`the sync failed: ${sync.error}`);
  out.write(`synced: shielded height ${sync.shielded?.height}, Dust height ${sync.dust?.height}, ${sync.totals.ms.toFixed(0)} ms\n`);
  if (values.unshielded) {
    const u = sync.unshielded;
    if (u?.served !== true || u.error !== undefined) throw new Error(u?.served === false ? "the server does not serve mod-unshielded" : `the unshielded outputs could not be read: ${u?.error ?? "no unshielded key"}`);
    out.write(`unshielded outputs at height ${u.read?.height}: ${wallet.view().unshielded?.outputs.filter((o) => !o.spent).length} unspent\n`);
  }
  const review = await wallet.prepareSend({ ...(values.unshielded ? { kind: "unshielded" as const } : {}), type: values.token, amount: BigInt(values.amount), to: values.to });
  record.review = review;
  out.write(`\nprepared ${review.hash}\n`);
  for (const s of review.steps) out.write(`  ${s.step.padEnd(24)}${`${s.ms.toFixed(0)} ms`.padStart(10)}  ${s.note}\n`);
  for (const p of review.proofs) out.write(`  proof ${p.circuit.padEnd(24)}${`${p.ms.toFixed(0)} ms`.padStart(10)}  ${p.up} bytes up, ${p.down} down\n`);
  const inputs = review.kind === "unshielded" ? review.outputs.map((o) => `${o.value} of ${o.intentHash.slice(0, 16)}…/${o.outputNo}`) : review.inputs.map((i) => `${i.value} at ${i.position}`);
  out.write(`  inputs ${inputs.join(", ")}; pays ${review.amount}; change ${review.change ?? "none"}\n`);
  out.write(`  fee ${review.fee} specks from ${review.feeChains.map((c) => `chain ${c.chain} (${c.pays})`).join(", ")}; ${review.bytes} bytes; good until ${review.goodUntil}\n`);
  if (values.submit) {
    out.write("\nsubmitting\n");
    const sent = await wallet.submitSend((status) => out.write(`  node: ${status}\n`));
    record.sent = sent;
    out.write(`  ${sent.status}${sent.finalized === undefined ? "" : ` in block ${sent.finalized.height} (${sent.finalized.hash})`}${sent.error === undefined ? "" : `: ${sent.error}`}\n`);
    if (sent.status !== "finalized" && sent.status !== "in block") code = 1;
  } else {
    wallet.cancelSend();
    out.write("\nnot submitted (no --submit): nothing reached the chain\n");
  }
} catch (error) {
  record.error = error instanceof Error ? error.message : String(error);
  process.stderr.write(`\nfailed: ${record.error}\n`);
  if (error instanceof Error && error.cause !== undefined) process.stderr.write(`  cause: ${String(error.cause)}\n`);
  code = 1;
}
if (values.out !== undefined) writeFileSync(values.out, `${JSON.stringify(record, null, 2)}\n`);
wallet.close();
process.exit(code);
