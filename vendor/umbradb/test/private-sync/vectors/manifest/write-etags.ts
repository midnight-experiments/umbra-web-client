/**
 * Writes the `etag`s of the example manifests in `test/private-sync/vectors/manifest/` and, beside them, `etags.json`,
 * which says what each stands for. No file lies behind an example manifest, so each of its `etag`s is that of a file
 * whose bytes are a label's ASCII bytes: `fileEtag` (`docs/private-sync/common/public-files.md`) of the label's
 * SHA-256, with the `genesis`, the `eraFirstHeight` (0 when absent) and the module of the manifest it is in, and the
 * file's name.
 *
 * A label is given, never computed: `etags.json` holds one per manifest and name (a manifest of `changes.json` by its
 * case and side, one of `refusals.json` by its case), and this script computes the content hash and the `etag` from
 * it, writes them into `etags.json`, and writes the `etag` into the manifest's text, nothing else of it changed. A
 * manifest or a name with no label is refused, naming it. `test/private-sync/tables/manifest-etags.test.ts` computes
 * every `etag` again from `etags.json` and the manifests, and fails when this script would write anything else.
 *
 *     npx tsx test/private-sync/vectors/manifest/write-etags.ts           # writes the manifests and etags.json
 *     npx tsx test/private-sync/vectors/manifest/write-etags.ts --check   # exits 1 when one is stale
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { fileEtag } from "../../../../src/private-sync/tables/files/index.js";
import type { SyncModule } from "../../../../src/private-sync/tables/manifest.js";

const REPOSITORY = fileURLToPath(new URL("../../../../", import.meta.url));

/** The example manifests' folder, relative to the repository. */
export const MANIFEST_VECTORS = "test/private-sync/vectors/manifest";
/** What each example `etag` stands for, beside them. */
export const MANIFEST_ETAGS = `${MANIFEST_VECTORS}/etags.json`;

/** The files that are one manifest each, and its module. */
const WHOLE: readonly (readonly [file: string, module: SyncModule])[] = [
  ["shielded-mainnet.json", "mod-shielded"],
  ["dust-mainnet.json", "mod-dust"],
  ["shielded-50-million.json", "mod-shielded"],
  ["shielded-table-0-ahead.json", "mod-shielded"],
];

const ABOUT =
  "What each etag of the example manifests of this folder stands for. No file lies behind an example manifest, so each etag is that of a file whose bytes are the ASCII bytes of its label: contentHash is the label's SHA-256, and etag is the file etag of docs/private-sync/common/public-files.md over it, with the genesis, era (the manifest's eraFirstHeight, 0 when absent) and module of the manifest it is in, and the name. One entry per manifest: a file of one manifest by its file name, a manifest of changes.json by its case and side (copy or now), one of refusals.json by its case. A changes.json case's recorded ifMatch is its new manifest's etag of the name. The labels name the module or the example, the file and the height where the example has more than one state of a file. Written by test/private-sync/vectors/manifest/write-etags.ts from the labels, which are given, never computed.";

/** One name's etag: the label its file's bytes are, their SHA-256, and the etag. */
export interface NameEtag {
  readonly label: string;
  readonly contentHash: string;
  readonly etag: string;
}

/** The etags of one example manifest, and what they are computed with. */
export interface ManifestEtags {
  readonly file: string;
  readonly case?: string;
  readonly side?: "copy" | "now";
  readonly module: SyncModule;
  readonly genesis: string;
  readonly era: number;
  readonly etags: Readonly<Record<string, NameEtag>>;
}

/** An example manifest's text where it lies, read and replaced. */
interface Place {
  readonly file: string;
  readonly case?: string;
  readonly side?: "copy" | "now";
  readonly module: SyncModule;
  readonly text: string;
}

const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const read = (path: string): string => readFileSync(REPOSITORY + path, "utf8");
const keyOf = (p: { file: string; case?: string; side?: string }): string => JSON.stringify([p.file, p.case ?? null, p.side ?? null]);

/** A name's entry in a manifest's text: `"<name>":{…}`, an object holding no other. */
const NAME_ENTRY = /"([a-z0-9-]+)"\s*:\s*\{([^{}]*)\}/g;
/** The `etag` field of a name's entry. */
const ETAG_FIELD = /("etag"\s*:\s*")([0-9a-f]{64})(")/;

/** Every example manifest, in the order its file holds them. */
function places(): Place[] {
  const found: Place[] = WHOLE.map(([file, module]) => ({ file, module, text: read(`${MANIFEST_VECTORS}/${file}`) }));
  const changes = JSON.parse(read(`${MANIFEST_VECTORS}/changes.json`)) as { cases: { name: string; module: SyncModule; copy: string; now: string }[] };
  for (const c of changes.cases) {
    for (const side of ["copy", "now"] as const) found.push({ file: "changes.json", case: c.name, side, module: c.module, text: c[side] });
  }
  const refusals = JSON.parse(read(`${MANIFEST_VECTORS}/refusals.json`)) as { cases: { why: string; module: SyncModule; manifest: string }[] };
  for (const c of refusals.cases) found.push({ file: "refusals.json", case: c.why, module: c.module, text: c.manifest });
  return found;
}

/** The names of a manifest's text that hold an `etag`, in its order. */
export function etagNames(text: string): string[] {
  return [...text.matchAll(NAME_ENTRY)].filter((m) => ETAG_FIELD.test(m[2]!)).map((m) => m[1]!);
}

/** Each name's `etag` in a manifest's text. */
function etagValues(text: string): Map<string, string> {
  return new Map([...text.matchAll(NAME_ENTRY)].flatMap((m) => {
    const tag = ETAG_FIELD.exec(m[2]!)?.[2];
    return tag === undefined ? [] : [[m[1]!, tag] as const];
  }));
}

/** `text` with each name's `etag` replaced by `etags`'s. */
function withEtags(text: string, etags: Readonly<Record<string, NameEtag>>): string {
  return text.replace(NAME_ENTRY, (whole, name: string, body: string) =>
    ETAG_FIELD.test(body) ? whole.replace(ETAG_FIELD, (_, open: string, _old: string, close: string) => `${open}${etags[name]!.etag}${close}`) : whole,
  );
}

/** The etag a manifest of `module` with `genesis` and `era` gives a file `name` whose bytes are `label`'s. */
export function labelEtag(module: SyncModule, genesis: string, era: number, name: string, label: string): NameEtag {
  const contentHash = sha256(label);
  return { label, contentHash, etag: fileEtag({ genesis, era, module, name }, contentHash) };
}

/** What this script writes: each manifest file's text and `etags.json`'s, from the files and the labels as they are. */
export function manifestEtags(): { readonly files: ReadonlyMap<string, string>; readonly etags: string } {
  const given = new Map<string, ManifestEtags>();
  for (const m of (JSON.parse(read(MANIFEST_ETAGS)) as { manifests: ManifestEtags[] }).manifests) given.set(keyOf(m), m);
  const rows: ManifestEtags[] = [];
  const texts = new Map<string, string>();
  for (const place of places()) {
    const where = [place.file, place.case, place.side].filter((p) => p !== undefined).join(", ");
    const labels = given.get(keyOf(place));
    if (labels === undefined) throw new Error(`no label is given for the manifest ${where}: add its entry to ${MANIFEST_ETAGS}`);
    const parsed = JSON.parse(place.text) as { genesis: string; eraFirstHeight?: number };
    const era = parsed.eraFirstHeight ?? 0;
    const etags: Record<string, NameEtag> = {};
    for (const name of etagNames(place.text)) {
      const label = labels.etags[name]?.label;
      if (label === undefined) throw new Error(`no label is given for ${name} of the manifest ${where}: add it to ${MANIFEST_ETAGS}`);
      etags[name] = labelEtag(place.module, parsed.genesis, era, name, label);
    }
    rows.push({ file: place.file, ...(place.case === undefined ? {} : { case: place.case }), ...(place.side === undefined ? {} : { side: place.side }), module: place.module, genesis: parsed.genesis, era, etags });
    texts.set(keyOf(place), withEtags(place.text, etags));
  }
  const files = new Map<string, string>();
  for (const [file] of WHOLE) files.set(file, texts.get(keyOf({ file }))!);
  // The two files of cases: each manifest's string replaced where it is, the rest of the file as it is but for the
  // `ifMatch` of a case's recorded result, which is its new manifest's `etag` of the name (`changesSince`).
  for (const file of ["changes.json", "refusals.json"]) {
    let text = read(`${MANIFEST_VECTORS}/${file}`);
    let from = 0;
    let ifMatch = new Map<string, string>();
    /** `text` with each `ifMatch` of `ifMatch` replaced from `from` to `to`. */
    const replaceIfMatch = (to: number): void => {
      const span = text.slice(from, to).replace(/("ifMatch"\s*:\s*")([0-9a-f]{64})(")/g, (whole, open: string, tag: string, close: string) =>
        ifMatch.has(tag) ? `${open}${ifMatch.get(tag)}${close}` : whole,
      );
      text = text.slice(0, from) + span + text.slice(to);
    };
    for (const place of places().filter((p) => p.file === file)) {
      const old = JSON.stringify(place.text);
      const at = text.indexOf(old, from);
      if (at < 0) throw new Error(`the manifest ${place.case} (${place.side ?? "manifest"}) is not written in ${file} as JSON writes it`);
      if (place.side !== "now") {
        replaceIfMatch(at);
        ifMatch = new Map();
      }
      // An `etag` is 64 digits before and after: nothing before `at` moved.
      const replaced = texts.get(keyOf(place))!;
      const now = JSON.stringify(replaced);
      text = text.slice(0, at) + now + text.slice(at + old.length);
      from = at + now.length;
      if (place.side === "now") {
        const before = etagValues(place.text);
        const after = etagValues(replaced);
        for (const [name, tag] of before) ifMatch.set(tag, after.get(name)!);
      }
    }
    replaceIfMatch(text.length);
    files.set(file, text);
  }
  return { files, etags: `${JSON.stringify({ about: ABOUT, manifests: rows }, null, 1)}\n` };
}

/** The files this script writes that differ from the committed ones, relative to the repository. */
export function staleManifestEtags(): string[] {
  const { files, etags } = manifestEtags();
  const stale = [...files].filter(([file, text]) => read(`${MANIFEST_VECTORS}/${file}`) !== text).map(([file]) => `${MANIFEST_VECTORS}/${file}`);
  return read(MANIFEST_ETAGS) === etags ? stale : [...stale, MANIFEST_ETAGS];
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--check")) {
    const stale = staleManifestEtags();
    if (stale.length > 0) {
      console.error(`${stale.join(", ")} stale: run npx tsx test/private-sync/vectors/manifest/write-etags.ts`);
      process.exit(1);
    }
  } else {
    const { files, etags } = manifestEtags();
    for (const [file, text] of files) writeFileSync(`${REPOSITORY}${MANIFEST_VECTORS}/${file}`, text);
    writeFileSync(REPOSITORY + MANIFEST_ETAGS, etags);
  }
}
