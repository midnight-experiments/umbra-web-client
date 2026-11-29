/**
 * Where a wallet keeps what it synced: a flat store of named values. A value is anything the structured clone
 * algorithm copies (plain objects, `bigint`, `Uint8Array`), so the browser's IndexedDB holds it as it is.
 *
 * Nothing secret is stored: no mnemonic, seed or secret key. What is stored is what the sync found (coins, records,
 * positions) and the public files, under a wallet identifier derived from the wallet's public keys.
 */
export interface Storage {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Every key that starts with `prefix`. */
  keys(prefix: string): Promise<string[]>;
}

/** A store in memory: Node runs and tests; a browser session that keeps nothing. */
export class MemoryStorage implements Storage {
  readonly #values = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    const value = this.#values.get(key);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }

  async set(key: string, value: unknown): Promise<void> {
    this.#values.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<void> {
    this.#values.delete(key);
  }

  async keys(prefix: string): Promise<string[]> {
    return [...this.#values.keys()].filter((k) => k.startsWith(prefix));
  }
}
