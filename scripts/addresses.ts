/**
 * Prints the public addresses of the wallets whose mnemonics the named environment variables hold:
 *
 *   node --env-file=<file with the mnemonics> --import tsx scripts/addresses.ts [--network preprod] NAME [NAME …]
 *
 * Only the addresses are written; the mnemonic and the keys stay in this process's memory.
 */

import { parseArgs } from "node:util";

import { addressesOf, clearKeys, keysFromSecret } from "../src/keys.js";
import { nodePlatform } from "../src/platform/node.js";

const { values, positionals } = parseArgs({
  options: { network: { type: "string", default: "preprod" } },
  allowPositionals: true,
});
const names = positionals.length > 0 ? positionals : ["PSS_MNEMONIC_A"];
const platform = await nodePlatform();
let failed = false;
for (const name of names) {
  const secret = process.env[name];
  if (secret === undefined || secret.trim() === "") {
    process.stderr.write(`the environment variable ${name} holds no mnemonic\n`);
    failed = true;
    continue;
  }
  const keys = await keysFromSecret(platform.ledger, platform.kernel, secret);
  const addresses = addressesOf(keys, values.network);
  clearKeys(keys);
  process.stdout.write(`${name}\n  shielded    ${addresses.shielded}\n  unshielded  ${addresses.unshielded ?? "-"}\n  dust        ${addresses.dust ?? "-"}\n`);
}
process.exit(failed ? 1 : 0);
