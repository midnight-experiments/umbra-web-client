import { readFileSync } from "node:fs";

const VECTORS = new URL("../vendor/umbradb/test/private-sync/vectors/", import.meta.url);

export const vectorJson = <T = any>(path: string): T => JSON.parse(readFileSync(new URL(path, VECTORS), "utf8")) as T;
export const vectorBytes = (path: string): Uint8Array => new Uint8Array(readFileSync(new URL(path, VECTORS)));
