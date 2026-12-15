/**
 * What the transactions the wallet built and handed out unsubmitted hold: the shielded coins and the Dust chain each
 * spends. Held coins are left out of later selections, so two transactions handed out at once never spend the same
 * coin. A hold ends when its transaction is seen on chain (a coin it spends seen spent by a sync, or its Dust chain
 * walked past the coin it spends), when the chain can no longer take it (its time to live, or its Dust spend's grace
 * period, passed), or when its holder lets go. Holds live in memory only: a reload frees everything.
 */

import type { DustChain } from "../sync/dust.js";
import { isSpent, type ShieldedCoin } from "../sync/shielded.js";

export interface Hold {
  /** The Dust chain whose last coin pays the fee, by generation index, with that coin's nonce. */
  readonly chain?: { readonly index: number; readonly nonce: bigint };
  /** The shielded coins spent, by position. */
  readonly positions: readonly number[];
  /** Milliseconds since 1970 after which the chain cannot take the transaction. */
  readonly until: number;
}

export class Holds {
  readonly #holds = new Map<string, Hold>();

  get size(): number {
    return this.#holds.size;
  }

  has(id: string): boolean {
    return this.#holds.has(id);
  }

  add(id: string, hold: Hold): void {
    this.#holds.set(id, hold);
  }

  release(id: string): void {
    this.#holds.delete(id);
  }

  releaseAll(): void {
    this.#holds.clear();
  }

  /** The Dust chains held, by generation index. */
  chains(): Set<number> {
    return new Set([...this.#holds.values()].flatMap((h) => (h.chain === undefined ? [] : [h.chain.index])));
  }

  /** The shielded coins held, by position. */
  positions(): Set<number> {
    return new Set([...this.#holds.values()].flatMap((h) => h.positions));
  }

  /**
   * Ends every hold whose transaction the wallet's last sync saw on chain, or that the chain can no longer take at
   * `now`. Returns the ids it ended.
   */
  settle(coins: readonly ShieldedCoin[], chains: readonly DustChain[], now: number): string[] {
    const ended: string[] = [];
    for (const [id, hold] of this.#holds) {
      const chain = hold.chain === undefined ? undefined : chains.find((c) => c.index === hold.chain!.index);
      // A Dust coin is spent once only: a chain whose last coin is another one walked past this transaction's spend.
      const dustSeen = chain !== undefined && chain.last.nonce !== hold.chain!.nonce;
      const coinSeen = coins.some((c) => hold.positions.includes(c.position) && isSpent(c));
      if (dustSeen || coinSeen || now > hold.until) {
        this.#holds.delete(id);
        ended.push(id);
      }
    }
    return ended;
  }
}
