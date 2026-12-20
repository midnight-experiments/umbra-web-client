/**
 * How far a first sync has come, for a screen that has nothing else to show while it runs: the phases a first sync
 * runs (the meter's names, as `updateShielded`, `updateDust` and `Wallet.sync` start them), how many of them have
 * ended, and the phases under way in words a person reads.
 *
 * The shielded and the Dust halves run at the same time, each on a lane of the meter, so their phases interleave. The
 * count takes each name once (a sync that starts again, or reads its files again at a newer height, repeats its
 * phases), so it never goes back while a sync runs. A wallet with no Dust half runs no Dust phase, and none is counted.
 * A phase that is not in the list (the server's height, the date map, the spends and group roots a topic message's
 * update reads) is named while it runs and counts nothing.
 */

import type { PhaseCost } from "../net/meter.js";

export interface SyncProgress {
  /** The phases ended, of `total`. */
  readonly done: number;
  /** The phases a first sync runs. */
  readonly total: number;
  /** The phases under way, in words; "Starting" before the first. */
  readonly step: string;
}

const SHIELDED_PHASES = ["files", "scan", "manifest", "check", "masks", "read coins", "spends", "paths", "save"].map((name) => `shielded · ${name}`);
const DUST_PHASES = ["files", "scan", "manifest", "check", "generation roots", "masks", "read first coins", "walk", "check chains", "generation paths", "save"].map((name) => `dust · ${name}`);

/** The phases a first sync runs, in order: the shielded half, the Dust half when the wallet has one, the parameters. */
export const firstSyncPhases = (dust: boolean): string[] => [...SHIELDED_PHASES, ...(dust ? DUST_PHASES : []), "parameters"];

const WORDS: Readonly<Record<string, string>> = {
  height: "Asking the server its height",
  "shielded · date map": "Finding where the start date begins",
  "shielded · files": "Reading the commitments file",
  "shielded · scan": "Scanning for this wallet's coins",
  "shielded · group roots": "Reading the shielded group roots",
  "shielded · manifest": "Asking the server what it holds",
  "shielded · check": "Checking the files read",
  "shielded · masks": "Preparing the private reads",
  "shielded · read coins": "Reading the coins",
  "shielded · spends": "Finding the coins that were spent",
  "shielded · paths": "Reading the coins' paths in the tree",
  "shielded · save": "Saving the coins",
  "dust · date map": "Finding where the start date begins in the Dust",
  "dust · files": "Reading the Dust files",
  "dust · scan": "Finding this wallet's Dust",
  "dust · spends": "Reading the Dust's spends and group roots",
  "dust · manifest": "Asking the server what it holds of the Dust",
  "dust · check": "Checking the Dust files read",
  "dust · generation roots": "Reading the Dust's generation roots",
  "dust · masks": "Preparing the private reads of the Dust",
  "dust · read first coins": "Reading the Dust's first coins",
  "dust · walk": "Following the Dust chains",
  "dust · check chains": "Checking the Dust chains",
  "dust · generation paths": "Reading the Dust's paths in the tree",
  "dust · save": "Saving the Dust",
  parameters: "Reading the ledger's parameters",
};

/** A phase in the words a person reads; a phase not known here by its own name. */
export const phaseWords = (phase: string): string => WORDS[phase] ?? phase;

/** The meter's lane a phase belongs to: a lane's phases run one after the other. */
const laneOf = (phase: string): string => (phase.startsWith("shielded") ? "shielded" : phase.startsWith("dust") ? "dust" : "wallet");

/**
 * Where a sync whose phases so far are `phases`, in the order they started, has come. A phase is under way while it is
 * the last of its lane and its time is not set: a phase that ended within the clock's resolution has a time of 0, and
 * the next phase of its lane shows that it ended.
 */
export function syncProgress(phases: readonly PhaseCost[], dust: boolean): SyncProgress {
  const list = new Set(firstSyncPhases(dust));
  const last = new Map<string, PhaseCost>();
  for (const phase of phases) last.set(laneOf(phase.phase), phase);
  const running = phases.filter((phase) => phase.ms === 0 && last.get(laneOf(phase.phase)) === phase);
  const ended = new Set(phases.filter((phase) => !running.includes(phase) && list.has(phase.phase)).map((phase) => phase.phase));
  const named = running.length === 0 ? phases.slice(-1) : [...running.filter((p) => laneOf(p.phase) === "shielded"), ...running.filter((p) => laneOf(p.phase) !== "shielded")];
  return { done: ended.size, total: list.size, step: named.length === 0 ? "Starting" : named.map((p) => phaseWords(p.phase)).join("; ") };
}
