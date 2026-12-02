/**
 * The proving material: the public files a prover needs to make a transfer's proofs. 12 files, 29,947,618 bytes: the
 * Zswap spend and output circuits and the Dust spend circuit (each a prover key, a verifier key and the circuit's
 * description), and the public parameters for 2^13, 2^14 and 2^15 rows.
 *
 * The files and their SHA-256 are the ledger's own for ledger 9 (key generation 10), as the wallet SDK's prover names
 * them (`@midnightntwrk/wallet-sdk-prover-client` 2.0.1, `V9KeyMaterial`). They are public and the same for every
 * wallet, so a Logout leaves them.
 *
 * - **Download**: each file is read from the source, checked (status, size, SHA-256) and only then stored, with where
 *   it came from. A file that fails a check is named and nothing of it is kept.
 * - **Use**: a file is read and checked again each time a prover asks for it; one whose hash fails is deleted, so the
 *   next download fetches it.
 */

import type { Storage } from "../storage/storage.js";

export interface MaterialFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export const MATERIAL_FILES: readonly MaterialFile[] = [
  { path: "zswap/10/spend.prover", bytes: 11_020_001, sha256: "19d234b5c68b7212ad6b0ec9334a95594748154128f3704eb576bcc843cc5c45" },
  { path: "zswap/10/spend.verifier", bytes: 2311, sha256: "544554effd7ae9fb9063be52a9ec2a986756301071fcd97bb4598fb45a335658" },
  { path: "zswap/10/spend.bzkir", bytes: 1294, sha256: "7cb5bbcf67cb212a3336fb439a77e8f32f0aa8a56185c8e1247d6cbfc7300205" },
  { path: "zswap/10/output.prover", bytes: 5_730_182, sha256: "d992b04f13c3fd432f55fb8bfe6466d87bc181f1a2acf233ec228030bbdd4ed8" },
  { path: "zswap/10/output.verifier", bytes: 2311, sha256: "72e8074856f2f5c504ade25a86a2b8902c64aeb9497c4c8e6b26dea842a0ab08" },
  { path: "zswap/10/output.bzkir", bytes: 494, sha256: "91dc8b401dd8385e8d29eaac018c70b578505f48c7952452ef319bc397fa1f1b" },
  { path: "dust/10/spend.prover", bytes: 2_175_878, sha256: "3dff9f54add761350ad02621a425d67fe3d656c8145fef8ef147870489ffdc81" },
  { path: "dust/10/spend.verifier", bytes: 1351, sha256: "d15a1295780549f534287a39c938005e1faa3232be21861573bd0cdb148949cb" },
  { path: "dust/10/spend.bzkir", bytes: 2584, sha256: "d211cacb22391b9db60f945787d98c16d344cbb4790246132117084c080399c1" },
  { path: "bls_midnight_2p13", bytes: 1_573_252, sha256: "d3324910969c4cc54143b8045b649e5c3a4bd5fb7b8f85fe1b770f640ce1c803" },
  { path: "bls_midnight_2p14", bytes: 3_146_116, sha256: "fc253016885ec830e97808c9ec920bb5cab5c21af590380a6cb5eb0538e2b244" },
  { path: "bls_midnight_2p15", bytes: 6_291_844, sha256: "724c7c3d779148bb113c7ee9c034b2f27db16e6bdf315fde90105a9bad00b1de" },
];

export const MATERIAL_BYTES = MATERIAL_FILES.reduce((n, f) => n + f.bytes, 0);

/** The ledger's key locations of a transfer's circuits, each with its files' path less the kind. */
export const CIRCUITS: Readonly<Record<string, string>> = {
  "midnight/zswap/spend": "zswap/10/spend",
  "midnight/zswap/output": "zswap/10/output",
  "midnight/dust/spend": "dust/10/spend",
};

/** What is held of the material, and the download under way. */
export interface MaterialStatus {
  /** Files held, of `MATERIAL_FILES.length`, and their bytes. */
  readonly files: number;
  readonly bytes: number;
  /** Where the held files came from: one source, or several; null when none is held. */
  readonly source: string | null;
  readonly downloading: { readonly source: string; readonly file: string; readonly done: number; readonly total: number } | null;
  /** Why the last download or read ended early; empty for none. */
  readonly problem: string;
}

const FILE = "material/file/";
const SOURCES = "material/sources";

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (bytes: Uint8Array): Promise<string> => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)));

/** `path` under the base address `source`, whatever its last character. */
export function materialUrl(source: string, path: string): string {
  return `${source.trim().replace(/\/+$/, "")}/${path}`;
}

export class MaterialStore {
  readonly #storage: Storage;
  readonly #fetch: typeof fetch;
  #status: MaterialStatus = { files: 0, bytes: 0, source: null, downloading: null, problem: "" };
  #stopped = false;
  #downloading: Promise<MaterialStatus> | undefined;
  /** The files it holds: the ledger's, or a test's own. */
  readonly files: readonly MaterialFile[];
  readonly bytes: number;

  constructor(storage: Storage, fetcher: typeof fetch, files: readonly MaterialFile[] = MATERIAL_FILES) {
    this.#storage = storage;
    this.#fetch = fetcher;
    this.files = files;
    this.bytes = files.reduce((n, f) => n + f.bytes, 0);
  }

  /** The status as last read: `refresh` reads it from the store. */
  get status(): MaterialStatus {
    return this.#status;
  }

  get complete(): boolean {
    return this.#status.files === this.files.length;
  }

  async #held(): Promise<Set<string>> {
    const keys = await this.#storage.keys(FILE);
    return new Set(keys.map((key) => key.slice(FILE.length)));
  }

  async refresh(): Promise<MaterialStatus> {
    const held = await this.#held();
    const files = this.files.filter((f) => held.has(f.path));
    const sources = (await this.#storage.get<Record<string, string>>(SOURCES)) ?? {};
    const from = [...new Set(files.map((f) => sources[f.path]).filter((s): s is string => s !== undefined))];
    this.#status = { ...this.#status, files: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0), source: from.length === 0 ? null : from.join(", ") };
    return this.#status;
  }

  /**
   * Downloads every file not held from `source`, in the list's order, and tells of its progress. Ends at the first
   * file that fails a check: the status's `problem` names it, and what was stored before it stays. One download at a
   * time: a second call follows the first.
   */
  download(source: string, onChange?: (status: MaterialStatus) => void): Promise<MaterialStatus> {
    this.#downloading ??= this.#download(source, onChange).finally(() => {
      this.#downloading = undefined;
    });
    return this.#downloading;
  }

  async #download(source: string, onChange?: (status: MaterialStatus) => void): Promise<MaterialStatus> {
    this.#stopped = false;
    const tell = (change: Partial<MaterialStatus>): void => {
      this.#status = { ...this.#status, ...change };
      onChange?.(this.#status);
    };
    const held = await this.#held();
    await this.refresh();
    let done = this.#status.bytes;
    tell({ problem: "", downloading: { source, file: "", done, total: this.bytes } });
    try {
      for (const file of this.files) {
        if (held.has(file.path)) continue;
        if (this.#stopped) throw new Error("the download was stopped");
        const before = done;
        const bytes = await this.#fetchFile(source, file, (read) => {
          done = before + read;
          tell({ downloading: { source, file: file.path, done, total: this.bytes } });
        });
        const sources = (await this.#storage.get<Record<string, string>>(SOURCES)) ?? {};
        await this.#storage.apply([
          { key: FILE + file.path, value: bytes },
          { key: SOURCES, value: { ...sources, [file.path]: source } },
        ]);
        done = before + file.bytes;
        await this.refresh();
        tell({ downloading: { source, file: file.path, done, total: this.bytes } });
      }
      tell({ downloading: null });
    } catch (error) {
      await this.refresh();
      tell({ downloading: null, problem: error instanceof Error ? error.message : String(error) });
    }
    return this.#status;
  }

  /** One file from the source, checked: its status, its size and its SHA-256. Nothing is stored here. */
  async #fetchFile(source: string, file: MaterialFile, onRead: (bytes: number) => void): Promise<Uint8Array> {
    const url = materialUrl(source, file.path);
    let response: Response;
    try {
      response = await this.#fetch(url);
    } catch (cause) {
      throw new Error(`${file.path} could not be read from ${source}: the source is unreachable`, { cause });
    }
    if (response.status !== 200) throw new Error(`${file.path}: ${source} answered ${response.status}`);
    const out = new Uint8Array(file.bytes);
    let read = 0;
    const reader = response.body?.getReader();
    if (reader === undefined) {
      const all = new Uint8Array(await response.arrayBuffer());
      if (all.length !== file.bytes) throw new Error(`${file.path} from ${source} is ${all.length} bytes, not ${file.bytes}`);
      out.set(all);
      read = all.length;
    } else {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (this.#stopped) {
          void reader.cancel().catch(() => undefined);
          throw new Error("the download was stopped");
        }
        if (read + value.length > file.bytes) {
          void reader.cancel().catch(() => undefined);
          throw new Error(`${file.path} from ${source} is longer than its ${file.bytes} bytes`);
        }
        out.set(value, read);
        read += value.length;
        onRead(read);
      }
      if (read !== file.bytes) throw new Error(`${file.path} from ${source} is ${read} bytes, not ${file.bytes}`);
    }
    const got = await sha256(out);
    if (got !== file.sha256) throw new Error(`${file.path} from ${source} hashes to ${got.slice(0, 16)}…, not the ${file.sha256.slice(0, 16)}… the ledger expects`);
    return out;
  }

  /** Stops the download under way before its next read; what was stored stays. */
  stop(): void {
    this.#stopped = true;
  }

  /**
   * One file for a prover, read from the store and checked again. One that is missing or fails its hash throws; the
   * one that fails is deleted first.
   */
  async read(path: string): Promise<Uint8Array> {
    const file = this.files.find((f) => f.path === path);
    if (file === undefined) throw new Error(`${path} is not a file of the proving material`);
    const bytes = await this.#storage.get<Uint8Array>(FILE + path);
    if (bytes === undefined) throw new Error(`the proving material's ${path} is not held: download the proving material`);
    if (bytes.length !== file.bytes || (await sha256(bytes)) !== file.sha256) {
      await this.#storage.delete(FILE + path);
      await this.refresh();
      this.#status = { ...this.#status, problem: `${path} no longer matched the hash the ledger expects and was deleted: download the proving material again` };
      throw new Error(this.#status.problem);
    }
    return bytes;
  }

  /** Deletes every file held. */
  async delete(): Promise<MaterialStatus> {
    this.stop();
    const keys = await this.#storage.keys(FILE);
    await this.#storage.apply([...keys.map((key) => ({ key, deleted: true as const })), { key: SOURCES, deleted: true as const }]);
    this.#status = { files: 0, bytes: 0, source: null, downloading: null, problem: "" };
    return this.#status;
  }
}
