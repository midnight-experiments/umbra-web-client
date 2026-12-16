/**
 * Makes a build of the page (`dist/`, from `vite build`) stand alone on a host that only serves files, so the page's
 * prover works there with no dev server:
 *
 *   npm run build:static
 *
 * - `dist/srs/`: the proving material, where the page looks for it by default (its own `/srs` path): the wallet's 12
 *   public files (29.95 MB) and the 15 other public parameters (39.33 MB) a dApp's circuits may ask for, one size a
 *   file from 2^0 to 2^17 rows. Read from PROVING_MATERIAL, by default the ledger's own source, each file checked against the size
 *   and SHA-256 the ledger expects (`src/prove/material.ts`); the page checks them again when it downloads them.
 *   Checked files are kept in `.material/` and reused by the next build, each checked again.
 * - `dist/_headers`: the two headers that make the page cross-origin isolated, which the prover's threads need, and
 *   the one that lets a dApp's isolated page on another origin frame the connector page (`connector.html`), in the
 *   form Cloudflare Pages and Netlify read. Another host needs the same three headers on every answer, set its own
 *   way: they are the ones the dev server sends (`vite.config.ts`).
 *
 * `--dist DIR` and `--cache DIR` name other directories; `--no-cache` reads every file from the source.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { collectMaterial, fileOfProblem, STATIC_BYTES, STATIC_FILES } from "../src/prove/material-collect.js";
import { materialUrl } from "../src/prove/material.js";

/**
 * What makes a page cross-origin isolated, and what lets a dApp's isolated page frame the connector page: on every
 * path, as Cloudflare Pages and Netlify read a `_headers` file.
 */
const ISOLATION_HEADERS = `/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: cross-origin
`;

const { values } = parseArgs({
  options: {
    dist: { type: "string", default: "dist" },
    cache: { type: "string", default: ".material" },
    "no-cache": { type: "boolean", default: false },
  },
});

const out = process.stdout;
const dist = resolve(values.dist);
const cache = resolve(values.cache);
const source = process.env.PROVING_MATERIAL ?? "https://srs.midnight.network";
if (!existsSync(join(dist, "index.html"))) {
  process.stderr.write(`${dist} holds no build of the page: run \`vite build\` first (npm run build:static does both)\n`);
  process.exit(2);
}

// A file kept by an earlier build answers in place of the source; the checks are the same for both.
const fromCache = new Set<string>();
const fetcher: typeof fetch = async (input) => {
  const url = String(input);
  const file = STATIC_FILES.find((f) => materialUrl(source, f.path) === url);
  const kept = file === undefined || values["no-cache"] ? undefined : join(cache, file.path);
  if (file !== undefined && kept !== undefined && existsSync(kept)) {
    fromCache.add(file.path);
    return new Response(new Uint8Array(readFileSync(kept)));
  }
  return fetch(url);
};

let material: Map<string, Uint8Array>;
try {
  material = await collectMaterial(fetcher, source, STATIC_FILES).catch(async (error: Error) => {
    // A kept file that no longer passes its checks is deleted and read from the source, once.
    const failed = fileOfProblem(error.message, STATIC_FILES);
    if (failed === undefined || !fromCache.has(failed.path)) throw error;
    out.write(`${failed.path} kept in ${values.cache} failed its check: read from ${source} instead\n`);
    rmSync(join(cache, failed.path), { force: true });
    fromCache.clear();
    return collectMaterial(fetcher, source, STATIC_FILES);
  });
} catch (error) {
  process.stderr.write(`the proving material could not be collected: ${(error as Error).message}\n`);
  process.exit(1);
}

for (const [path, bytes] of material) {
  for (const directory of values["no-cache"] ? [join(dist, "srs")] : [join(dist, "srs"), cache]) {
    const to = join(directory, path);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, bytes);
  }
}
writeFileSync(join(dist, "_headers"), ISOLATION_HEADERS);

const kept = STATIC_FILES.filter((f) => fromCache.has(f.path)).length;
out.write(`${join(values.dist, "srs")}: ${material.size} files, ${STATIC_BYTES.toLocaleString("en-US")} bytes, each checked`);
out.write(` (${material.size - kept} from ${source}${kept === 0 ? "" : `, ${kept} kept in ${values.cache}`})\n`);
out.write(`${join(values.dist, "_headers")}: the headers of a cross-origin isolated page that a dApp can frame, for Cloudflare Pages or Netlify\n`);
