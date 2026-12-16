/**
 * The connector page's one line about the wallet while no words field or approval is on its screen: the wallet
 * opening, the sync under way in the standalone page's words (`../ui/progress.ts`), the last sync's failure, or what
 * the last sync took. The frame is usually hidden then; the line is for whoever looks into it.
 */

import type { PhaseCost } from "../net/meter.js";
import { syncProgress } from "../ui/progress.js";
import type { SyncReport } from "../wallet.js";

export interface WalletActivity {
  readonly opening: boolean;
  readonly syncing: boolean;
  /** The phases of the sync under way so far, in the order they started. */
  readonly phases: readonly PhaseCost[];
  /** Whether the wallet has a Dust key: its sync then runs the Dust phases too. */
  readonly dust: boolean;
  /** Why the last sync failed; empty when it passed or none ran. */
  readonly failure: string;
  /** The last sync that ended, if any. */
  readonly last: Pick<SyncReport, "kind" | "wallMs" | "totals"> | undefined;
  /** The Dust chains the open wallet holds (one Dust coin at the tip of each); null without a Dust key. */
  readonly dustChains: number | null;
}

const count = (n: number): string => n.toLocaleString("en-US");

/** The line, or empty when there is nothing to say. */
export function walletStatus(activity: WalletActivity): string {
  if (activity.opening) return "Opening the wallet…";
  if (activity.syncing) {
    const p = syncProgress(activity.phases, activity.dust);
    return `Syncing: ${p.step} (step ${Math.min(p.done + 1, p.total)} of ${p.total}).`;
  }
  if (activity.failure !== "") return `The sync failed: ${activity.failure}`;
  const last = activity.last;
  if (last === undefined) return "";
  const mb = (last.totals.bytesDown / 1e6).toFixed(1);
  const chains = activity.dustChains === null ? "" : ` ${count(activity.dustChains)} Dust ${activity.dustChains === 1 ? "chain" : "chains"}.`;
  return `Synced: ${last.kind} sync in ${(last.wallMs / 1000).toFixed(1)} s, ${mb} MB received in ${count(last.totals.requests)} requests.${chains}`;
}
