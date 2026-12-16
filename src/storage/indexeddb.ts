import { deleteUnder, type Storage, type StorageChange } from "./storage.js";

const STORE = "values";

/** The browser's store: one IndexedDB database, one object store of values by key. */
export class IndexedDbStorage implements Storage {
  readonly #db: IDBDatabase;

  private constructor(db: IDBDatabase) {
    this.#db = db;
  }

  static open(name = "umbra-web-wallet"): Promise<IndexedDbStorage> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(new IndexedDbStorage(request.result));
      request.onerror = () => reject(request.error ?? new Error("IndexedDB did not open"));
    });
  }

  /** Closes the connection: for a store opened for one task. */
  close(): void {
    this.#db.close();
  }

  #run<T>(mode: IDBTransactionMode, body: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const request = body(this.#db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("an IndexedDB request failed"));
    });
  }

  get<T>(key: string): Promise<T | undefined> {
    return this.#run("readonly", (s) => s.get(key) as IDBRequest<T | undefined>);
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.#run("readwrite", (s) => s.put(value, key));
  }

  async delete(key: string): Promise<void> {
    await this.#run("readwrite", (s) => s.delete(key));
  }

  async keys(prefix: string): Promise<string[]> {
    const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
    const keys = await this.#run("readonly", (s) => s.getAllKeys(range));
    return keys.map(String);
  }

  /** One transaction for all the changes: it commits whole, or an error in any of them aborts it. */
  apply(changes: readonly StorageChange[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const transaction = this.#db.transaction(STORE, "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error("an IndexedDB transaction was aborted"));
      try {
        const store = transaction.objectStore(STORE);
        for (const change of changes) {
          if ("deleted" in change) store.delete(change.key);
          else store.put(change.value, change.key);
        }
      } catch (error) {
        // A value the store cannot copy: nothing of this save is kept.
        reject(error);
        try {
          transaction.abort();
        } catch {
          // Already aborted.
        }
      }
    });
  }
}

/** Deletes everything stored for a wallet in this browser, from every server it was synced from. */
export async function deleteStoredWallet(walletId: string): Promise<void> {
  // A browser with no IndexedDB stored nothing of it.
  if (typeof indexedDB === "undefined") return;
  const storage = await IndexedDbStorage.open();
  try {
    await deleteUnder(storage, `wallet/${walletId}/`);
  } finally {
    storage.close();
  }
}
