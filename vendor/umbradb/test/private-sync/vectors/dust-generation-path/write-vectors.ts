/**
 * Writes `groups.json` and `refresh.json` beside it, from the generation chain of
 * `test/features/mod-dust-generation-paths/vectors.ts` (leaves and roots the ledger's), served by `mod-dust`'s core with
 * `mod-dust-generation-paths` and the first coins on the stand-in engine at `ipir-sp-1`. The chain is the same at every
 * run, so the files change only when the format or the chain does. Run by hand:
 * `npx tsx test/private-sync/vectors/dust-generation-path/write-vectors.ts`. The test that reads them is
 * `test/features/mod-dust-generation-paths/vectors.test.ts`.
 */

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { generationVectors } from "../../../features/mod-dust-generation-paths/vectors.js";

const { groups, refresh } = await generationVectors();
writeFileSync(fileURLToPath(new URL("./groups.json", import.meta.url)), `${JSON.stringify(groups, null, 2)}\n`);
writeFileSync(fileURLToPath(new URL("./refresh.json", import.meta.url)), `${JSON.stringify(refresh, null, 2)}\n`);
