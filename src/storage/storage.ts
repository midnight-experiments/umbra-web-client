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
  /** Every change or none: a save of several values that fails part way leaves the store as it was. */
  apply(changes: readonly StorageChange[]): Promise<void>;
}

/** One change of {@link Storage.apply}: a value written under a key, or the key deleted. */
export type StorageChange = { readonly key: string; readonly value: unknown } | { readonly key: string; readonly deleted: true };

/**
 * Saves `values` under `prefix` (`<prefix>/<name>`) in one {@link Storage.apply}. With `dropRest`, every other key
 * under the prefix is deleted in the same change: what was stored was of another chain or ledger era.
 */
export async function saveUnder(storage: Storage, prefix: string, values: Readonly<Record<string, unknown>>, dropRest = false): Promise<void> {
  const changes: StorageChange[] = Object.entries(values).map(([name, value]) => ({ key: `${prefix}/${name}`, value }));
  if (dropRest) {
    const written = new Set(changes.map((c) => c.key));
    for (const key of await storage.keys(`${prefix}/`)) if (!written.has(key)) changes.push({ key, deleted: true });
  }
  await storage.apply(changes);
}

/** Deletes every key that starts with `prefix`, in one {@link Storage.apply}. */
export async function deleteUnder(storage: Storage, prefix: string): Promise<void> {
  const keys = await storage.keys(prefix);
  if (keys.length > 0) await storage.apply(keys.map((key) => ({ key, deleted: true })));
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

  async apply(changes: readonly StorageChange[]): Promise<void> {
    // Every value copied before any is kept: one that cannot be copied leaves the store as it was.
    const copies = changes.map((change) => ("deleted" in change ? change : { key: change.key, value: structuredClone(change.value) }));
    for (const change of copies) {
      if ("deleted" in change) this.#values.delete(change.key);
      else this.#values.set(change.key, change.value);
    }
  }
}
