/**
 * What the Send sheet says of a transfer once its submission ended, from the record the wallet keeps of it: whether
 * the node took it, how far it got, and what that means for the coins it spends.
 */

import type { SentTransfer } from "../wallet.js";

const int = (n: number): string => n.toLocaleString("en-US");

/** A record's state as its badge and the texts name it. */
export const TRANSFER_STATE_NAME: Readonly<Record<SentTransfer["status"], string>> = {
  finalized: "finalized",
  "in block": "in block",
  submitted: "submitted",
  refused: "refused",
  unknown: "no answer",
};

/** What a transfer spends, as the texts name it: shielded coins, or unshielded outputs. */
const spends = (record: SentTransfer): string => (record.kind === "unshielded" ? "outputs" : "coins");

/** The outcome of a submission, a whole sentence or two. */
export function outcomeText(record: SentTransfer): string {
  const reason = record.error ?? "no reason given";
  const what = spends(record);
  const one = record.kind === "unshielded" ? "output" : "coin";
  switch (record.status) {
    case "finalized":
      return `Accepted: finalized in block ${int(record.finalized?.height ?? 0)}. Its ${what} show as sent until a sync sees them spent.`;
    case "in block":
      return `Accepted: in block ${int(record.inBlock?.height ?? 0)}, not finalized within 3 minutes. Its ${what} show as sent until a sync sees them spent.`;
    case "submitted":
      return record.error === undefined
        ? "Submitted: the node took it; no block yet."
        : `The node took the transaction, then stopped answering: ${reason}. Its ${what} stay marked as sent until a sync sees them spent, or until the chain can no longer take it.`;
    case "refused":
      return `The node refused the transaction: ${reason}. No ${one} is marked spent.`;
    case "unknown":
      return `The node did not answer the submission: ${reason}. It may or may not reach the chain; its ${what} are not marked, and the record says so.`;
  }
}

/** Where the record is kept, with its state and the height it reached. */
export function keptText(record: SentTransfer): string {
  const height = record.finalized?.height ?? record.inBlock?.height;
  return `Kept in Details, Transfers sent: ${TRANSFER_STATE_NAME[record.status]}${height === undefined ? "" : `, height ${int(height)}`}.`;
}
