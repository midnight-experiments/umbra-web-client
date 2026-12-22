/**
 * The wallet's settings, as the Config tab holds them and the connector page reads them: kept in the browser's local
 * storage, nothing of them secret.
 */

import { defaultAddress, PUBLIC_NODE, PUBLIC_SERVER } from "../net/public.js";
import type { Padding } from "../pir/reader.js";
import type { CircuitSettings } from "../prove/circuits.js";
import { MAX_ROWS } from "../prove/material.js";
import type { WalletOptions } from "../wallet.js";

/** The networks the page knows: the address prefix, and the genesis a manifest must name (empty: the server's is taken). */
export const NETWORKS: Record<string, { label: string; genesis: string }> = {
  preprod: { label: "Preprod", genesis: "df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b" },
  preview: { label: "Preview", genesis: "" },
  mainnet: { label: "Mainnet", genesis: "" },
  undeployed: { label: "Undeployed (local)", genesis: "" },
};

export type ScannerChoice = "auto" | "cpu" | "webgpu";

/** What the Config tab holds. Nothing of it is secret; it is kept in the browser's local storage. */
export interface Config {
  server: string;
  network: string;
  genesis: string;
  startDate: string;
  padding: Padding;
  scanner: ScannerChoice;
  persist: boolean;
  follow: boolean;
  /** Blocks to wait before reading what the scan found (the manifest, the masks, the calls); 0: at once. */
  delay: number;
  /**
   * Where a transfer is proved: `page`, the prover inside this page (the default), or `server`, the proof server at
   * `prover`. `material` is where the page's prover downloads its proving material from, and `threads` its pool's
   * size (0: as many as the page allows).
   */
  proving: "page" | "server";
  prover: string;
  material: string;
  threads: number;
  /**
   * The largest dApp circuit the page's prover takes, as a power of two of rows: a larger one goes to the proof server
   * at `prover`, as does one the page cannot prove.
   */
  pageRows: number;
  /** The node a transfer is submitted to. */
  node: string;
}

// The addresses the dev server was started with (`vite.config.ts`), empty when it was given none.
declare const __UMBRA_SERVER__: string;
declare const __PROOF_SERVER__: string;
declare const __MIDNIGHT_NODE__: string;
/** The network a build was made for (`UMBRA_NETWORK`), empty for Preprod. */
declare const __NETWORK__: string;
/** A build for a host that only serves files (`npm run build:static`): it has no proxy paths for the addresses given. */
declare const __STATIC__: boolean;
/** This page's own paths to the three, which the dev server forwards: for a server that does not answer a page on another origin. */
export const PROXY = {
  server: `${location.origin}/umbra`,
  prover: `${location.origin}/prover`,
  material: `${location.origin}/srs`,
  node: `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/midnight-node`,
};

const CONFIG_KEY = "umbra-wallet-config";
/** The network a wallet starts on: the one the build names when the page knows it, else Preprod. */
export const defaultNetwork = (named: string): string => (Object.hasOwn(NETWORKS, named) ? named : "preprod");

export const defaultConfig = (): Config => ({
  server: defaultAddress(__UMBRA_SERVER__, PROXY.server, PUBLIC_SERVER, __STATIC__),
  network: defaultNetwork(__NETWORK__),
  genesis: NETWORKS[defaultNetwork(__NETWORK__)]!.genesis,
  startDate: "",
  padding: "pow2",
  scanner: "auto",
  persist: true,
  follow: true,
  // 0: what the scan finds is read at once.
  delay: 0,
  // A transfer is proved in this page. A proof server is a second choice: there is no public one, so its default is
  // the page's own path to the user's.
  proving: "page",
  prover: defaultAddress(__PROOF_SERVER__, PROXY.prover, undefined, __STATIC__),
  // The public source of the proving material answers no page on another origin: this page's own path to it.
  material: PROXY.material,
  threads: 0,
  pageRows: MAX_ROWS,
  node: defaultAddress(__MIDNIGHT_NODE__, PROXY.node, PUBLIC_NODE, __STATIC__),
});

export function loadConfig(): Config {
  try {
    const stored = JSON.parse(localStorage.getItem(CONFIG_KEY) ?? "{}") as Partial<Config>;
    return { ...defaultConfig(), ...stored };
  } catch {
    return defaultConfig();
  }
}

export function storeConfig(config: Config): void {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  } catch {
    // A browser that refuses local storage keeps the configuration for this session only.
  }
}

/** Where a dApp's circuits are proved, as Config says: the proof server is the page's fallback whatever the choice. */
export function circuitSettings(config: Config): CircuitSettings {
  const rows = Math.round(Number(config.pageRows));
  return { choice: config.proving, server: config.prover.trim(), pageRows: Number.isFinite(rows) ? Math.max(0, Math.min(MAX_ROWS, rows)) : MAX_ROWS };
}

/** The wallet's options as the Config tab holds them. */
export function walletOptions(config: Config): WalletOptions {
  return {
    network: config.network,
    ...(config.genesis.trim() === "" ? {} : { expectedGenesis: config.genesis.trim() }),
    ...(config.startDate === "" ? {} : { startDate: Math.floor(Date.parse(`${config.startDate}T00:00:00Z`) / 1000) }),
    padding: config.padding,
    maxCalls: 4,
    delayBlocks: config.delay,
    ...(config.proving !== "server" || config.prover.trim() === "" ? {} : { prover: config.prover.trim() }),
    ...(config.threads > 0 ? { threads: config.threads } : {}),
    ...(config.node.trim() === "" ? {} : { node: config.node.trim() }),
  };
}
