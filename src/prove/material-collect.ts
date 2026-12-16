/**
 * The whole proving material read from a source and checked, for a build that keeps it beside the page
 * (`scripts/static-dist.ts`): the same download and the same checks as the page's own (`MaterialStore`), into memory.
 */

import { MemoryStorage } from "../storage/storage.js";
import { MATERIAL_FILES, MaterialStore, PARAMETERS, type MaterialFile } from "./material.js";

/**
 * What a static build keeps beside the page: the wallet's own files, then the public parameters that are not among
 * them. A dApp's circuit asks for the parameters of its own size (2^0 to 2^17 rows), and a host that only serves
 * files has no other source to forward that request to.
 */
export const STATIC_FILES: readonly MaterialFile[] = [...MATERIAL_FILES, ...PARAMETERS.filter((p) => !MATERIAL_FILES.some((f) => f.path === p.path))];
export const STATIC_BYTES = STATIC_FILES.reduce((n, f) => n + f.bytes, 0);

/**
 * Every file of `files` from `source`, by its path. Each is checked as the page checks it (status, size, SHA-256) and
 * read back through the store's second check. Throws at the first file that fails, naming it: nothing is returned.
 */
export async function collectMaterial(fetcher: typeof fetch, source: string, files: readonly MaterialFile[] = MATERIAL_FILES): Promise<Map<string, Uint8Array>> {
  const store = new MaterialStore(new MemoryStorage(), fetcher, files);
  const status = await store.download(source);
  if (status.problem !== "") throw new Error(status.problem);
  const out = new Map<string, Uint8Array>();
  for (const file of files) out.set(file.path, await store.read(file.path));
  return out;
}

/** The file of `files` a problem of {@link collectMaterial} names, if any: its message starts with the path. */
export function fileOfProblem(problem: string, files: readonly MaterialFile[] = MATERIAL_FILES): MaterialFile | undefined {
  return files.find((f) => problem.startsWith(`${f.path} `) || problem.startsWith(`${f.path}:`));
}
