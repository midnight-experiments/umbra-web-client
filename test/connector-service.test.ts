import { bech32m } from "@scure/base";
import { afterEach, describe, expect, it, vi } from "vitest";

// The wallet's settings module reads the page's location when it loads: the connector page's, here.
vi.hoisted(() => {
  (globalThis as { location?: unknown }).location = new URL("http://127.0.0.1:10610/connector.html");
});

import { ApprovalQueue, type ApprovalRequest, type Approvals, type Shown } from "../src/connector/approvals.js";
import { ConnectorError } from "../src/connector/bridge.js";
import { connectorMethods } from "../src/connector/methods.js";
import { type Configuration, type KeyMaterialProvider, notImplementedReason, tag } from "../src/connector/protocol.js";
import { type ConnectorConfig, ConnectorService } from "../src/connector/service.js";
import { type AskWords, WorkerWallet } from "../src/connector/worker-wallet.js";
import type { Config } from "../src/ui/config.js";
import { type Answer, type WalletWorker, WorkerError } from "../src/ui/worker-client.js";
import type { WalletView } from "../src/wallet.js";
import type { Request, State } from "../src/worker.js";
import * as L from "@midnightntwrk/ledger-v9";

import { fromHex, toHex } from "../src/lib/bytes.js";
import { BalanceRefusal, Balances, dustText } from "../src/send/balance.js";
import { Holds } from "../src/send/holds.js";
import { CircuitProver, type ServerProver } from "../src/prove/circuits.js";
import type { PageProver } from "../src/prove/page-prover.js";
import { answerTo, DAPP, deferred, pages, rejection, settle, WALLET } from "./connector-harness.js";
import { LedgerWorld, mockProver, NETWORK, prove } from "./ledger-world.js";

// ── the wallet's stand-ins ──────────────────────────────────────────────────────────────────────────────────────

const words = (data: Uint8Array): number[] => bech32m.toWords(data);
const fill = (length: number, from: number): Uint8Array => Uint8Array.from({ length }, (_, i) => (from + i) & 0xff);
const COIN_KEY = fill(32, 1);
const ENCRYPTION_KEY = fill(32, 101);
const SHIELDED = bech32m.encode("mn_shield-addr_preprod", words(Uint8Array.of(...COIN_KEY, ...ENCRYPTION_KEY)), false);
const UNSHIELDED = bech32m.encode("mn_addr_preprod", words(fill(32, 50)), false);
const DUST = bech32m.encode("mn_dust_preprod", words(fill(9, 7)), false);
const TOKEN = "a5c902be8fff1a0c3f10a926b24c3eaa8a93215535915b5af47d2c6a59febab5";
const OTHER = "087d1d5d35316e7e25a1b069ac302742547d784f46410deb4d20266fd3ea9f1f";
const RECIPIENT = bech32m.encode("mn_shield-addr_preprod", words(fill(64, 200)), false);
/** Not a mnemonic: the stand-in worker opens a wallet from any text. */
const TYPED = "the words a user typed";

const view = (change: { addresses?: Partial<WalletView["addresses"]>; dust?: WalletView["dust"] } = {}): WalletView =>
  ({
    walletId: "stand-in",
    network: "preprod",
    addresses: { shielded: SHIELDED, unshielded: UNSHIELDED, dust: DUST, ...change.addresses },
    shielded: { balances: [{ type: TOKEN, value: "1500000" }, { type: OTHER, value: "7" }] },
    dust: "dust" in change ? change.dust : { balance: "123456789", cap: "5000000000000000", at: "2026-12-14T00:00:00.000Z" },
  }) as unknown as WalletView;

const state = (synced: boolean, v: WalletView = view(), error?: string): State =>
  ({ view: v, synced, reports: [{ kind: "first", ...(error === undefined ? {} : { error }) }] }) as unknown as State;

/** The wallet's worker, answering each request as `answers` says: synced at once by default. */
class StandInWorker implements WalletWorker {
  readonly requests: Request[] = [];
  stopped: string | undefined;
  current: State = state(false);
  readonly answers: Partial<Record<Request["method"], (request: Request) => Answer | Promise<Answer>>> = {
    open: () => ({ state: this.current }),
    sync: () => {
      this.current = state(true, this.current.view);
      return { state: this.current };
    },
    view: () => ({ state: this.current }),
  };
  ask(request: Request): Promise<Answer> {
    if (this.stopped !== undefined) return Promise.reject(new Error(this.stopped));
    this.requests.push(request);
    return Promise.resolve().then(() => this.answers[request.method]?.(request) ?? {});
  }
  stop(reason: string): void {
    this.stopped = reason;
  }
  methods(): string[] {
    return this.requests.map((r) => r.method);
  }
}

const SETTINGS: Config = {
  server: "http://127.0.0.1:10620",
  network: "preprod",
  genesis: "",
  startDate: "",
  padding: "pow2",
  scanner: "auto",
  persist: false,
  follow: false,
  delay: 0,
  proving: "page",
  prover: "",
  material: "",
  threads: 0,
  pageRows: 17,
  node: "ws://127.0.0.1:10619",
};

/** Answers each approval as scripted: `answer`, or held until the test settles it. */
class ScriptedApprovals implements Approvals {
  readonly asked: ApprovalRequest[] = [];
  readonly held: { resolve(approve: boolean): void; reject(error: Error): void }[] = [];
  answer: boolean | "hold" = true;
  ask(request: ApprovalRequest): Promise<boolean> {
    this.asked.push(request);
    if (this.answer !== "hold") return Promise.resolve(this.answer);
    return new Promise((resolve, reject) => this.held.push({ resolve, reject }));
  }
  clear(code: "Disconnected" | "InternalError", reason: string): void {
    for (const entry of this.held.splice(0)) entry.reject(new ConnectorError(code, reason));
  }
}

/** The dApp's page with the shim, and the connector page with the service over a stand-in worker. */
function connector(options: { approvals?: Approvals; config?: Partial<ConnectorConfig>; askWords?: AskWords } = {}) {
  const joined = pages();
  const workers: StandInWorker[] = [];
  const typedWhileShown: boolean[] = [];
  const askWords: AskWords =
    options.askWords ??
    (async () => {
      await settle();
      typedWhileShown.push(!joined.frame.hidden);
      return TYPED;
    });
  const wallet = new WorkerWallet({
    start: () => {
      const worker = new StandInWorker();
      workers.push(worker);
      return worker;
    },
    config: () => SETTINGS,
    askWords,
  });
  const approvals = options.approvals ?? new ScriptedApprovals();
  const service = new ConnectorService({
    wallet,
    approvals,
    config: () => ({ server: "http://127.0.0.1:10620", network: "preprod", node: "ws://127.0.0.1:10619", ...options.config }),
  });
  const bridge = joined.start(connectorMethods(service));
  /** The connector page's logout. */
  const logout = async () => {
    service.disconnect("the wallet was logged out");
    bridge.notify("disconnected");
    await wallet.logout();
  };
  return { ...joined, workers, worker: () => workers.at(-1)!, wallet, service, bridge, approvals, typedWhileShown, logout };
}

/** midnight-js 5.0.1's checks of a wallet's configuration (`dappConnectorNetwork`), as it applies them. */
function midnightJsAccepts(c: Configuration): void {
  const walletURL = (field: string, value: string, schemes: readonly string[]): void => {
    const url = value.trim() === value && URL.canParse(value) ? new URL(value) : undefined;
    if (url === undefined || !schemes.includes(url.protocol) || url.hostname === "") throw new Error(`The wallet's ${field} must be a ${schemes.join(" or ")} URL with a host.`);
  };
  if (c.networkId === "" || c.networkId.trim() !== c.networkId) throw new Error("The wallet's networkId must be a non-empty string without whitespace around it.");
  walletURL("indexerUri", c.indexerUri, ["http:", "https:"]);
  walletURL("indexerWsUri", c.indexerWsUri, ["ws:", "wss:"]);
  walletURL("substrateNodeUri", c.substrateNodeUri, ["http:", "https:", "ws:", "wss:"]);
}

const reasonOf = async (promise: Promise<unknown>) => {
  const error = await rejection(promise);
  return { type: error.type, code: error.code, reason: error.reason };
};

afterEach(() => {
  vi.useRealTimers();
});

// ── the tests ───────────────────────────────────────────────────────────────────────────────────────────────────

describe("connect", () => {
  it("shows the words field in the frame, opens the wallet, starts a sync, asks an approval naming the dApp and the network, and hides the frame after", async () => {
    const { api, frame, worker, approvals, typedWhileShown } = connector();
    const connected = await api.connect("preprod");
    expect(typedWhileShown).toEqual([true]);
    expect(worker().methods().slice(0, 2)).toEqual(["open", "sync"]);
    expect(worker().requests[0]).toMatchObject({ method: "open", secret: TYPED, server: SETTINGS.server });
    expect((approvals as ScriptedApprovals).asked).toEqual([
      { origin: DAPP, title: "Connect", lines: [`${DAPP} asks to connect to this wallet on preprod.`, expect.any(String)] },
    ]);
    await settle();
    expect(frame.hidden).toBe(true);
    expect(await connected.getConnectionStatus()).toEqual({ status: "connected", networkId: "preprod" });
    expect(await connected.hintUsage(["getShieldedBalances", "submitTransaction"])).toBeUndefined();
  });

  it("asks the words again after a failed opening, and a second connect asks no words of an open wallet", async () => {
    const problems: string[] = [];
    const { api, worker } = connector({
      askWords: async (problem) => {
        problems.push(problem);
        return TYPED;
      },
    });
    let first = true;
    worker().answers.open = () => {
      if (first) {
        first = false;
        throw new Error("the mnemonic is not a valid BIP-39 phrase");
      }
      return { state: worker().current };
    };
    await api.connect("preprod");
    expect(problems).toEqual(["", "the mnemonic is not a valid BIP-39 phrase"]);
    await api.connect("preprod");
    expect(problems.length).toBe(2);
    expect(worker().methods().filter((m) => m === "open")).toEqual(["open", "open"]);
  });

  it("fails Rejected when the user refuses the connection or closes the words field, and no connection is made", async () => {
    const approvals = new ScriptedApprovals();
    approvals.answer = false;
    const { api, dapp, frame, walletSeenByDapp } = connector({ approvals });
    expect(await reasonOf(api.connect("preprod"))).toEqual({ type: "DAppConnectorAPIError", code: "Rejected", reason: "the user refused: connect" });
    await settle();
    expect(frame.hidden).toBe(true);
    const status = answerTo(dapp, 900);
    walletSeenByDapp.postMessage({ ...tag(), id: 900, method: "getConnectionStatus", args: [] }, WALLET);
    expect((await status).result).toEqual({ status: "disconnected" });
    const read = answerTo(dapp, 901);
    walletSeenByDapp.postMessage({ ...tag(), id: 901, method: "getShieldedAddresses", args: [] }, WALLET);
    expect(((await read).error as { code: string }).code).toBe("Disconnected");

    const closed = connector({ askWords: async () => undefined });
    expect(await reasonOf(closed.api.connect("preprod"))).toEqual({ type: "DAppConnectorAPIError", code: "Rejected", reason: "the user closed the wallet without opening it" });
    expect((closed.approvals as ScriptedApprovals).asked).toEqual([]);
  });

  it("refuses a network other than Config's InvalidRequest naming both, before any words or approval", async () => {
    const { api, worker, approvals, typedWhileShown } = connector();
    expect(await reasonOf(api.connect("mainnet"))).toEqual({
      type: "DAppConnectorAPIError",
      code: "InvalidRequest",
      reason: "the dApp asks for the network mainnet, and the wallet is set to preprod",
    });
    expect(typedWhileShown).toEqual([]);
    expect(worker().requests).toEqual([]);
    expect((approvals as ScriptedApprovals).asked).toEqual([]);
  });
});

describe("the connected methods", () => {
  it("reports the GraphQL paths on Config's UmbraDB server, Config's node and network, as midnight-js accepts them", async () => {
    const plain = connector({ config: { server: "http://127.0.0.1:10610/umbra/" } });
    const configuration = await (await plain.api.connect("preprod")).getConfiguration();
    expect(configuration).toEqual({
      indexerUri: "http://127.0.0.1:10610/umbra/api/v4/graphql",
      indexerWsUri: "ws://127.0.0.1:10610/umbra/api/v4/graphql",
      substrateNodeUri: "ws://127.0.0.1:10619",
      networkId: "preprod",
    });
    expect("proverServerUri" in configuration).toBe(false);
    midnightJsAccepts(configuration);

    const secure = connector({ config: { server: "https://preprod-umbradb.zkdojo.com", node: "wss://preprod-rpc.zkdojo.com" } });
    const tls = await (await secure.api.connect("preprod")).getConfiguration();
    expect([tls.indexerUri, tls.indexerWsUri, tls.substrateNodeUri]).toEqual([
      "https://preprod-umbradb.zkdojo.com/api/v4/graphql",
      "wss://preprod-umbradb.zkdojo.com/api/v4/graphql",
      "wss://preprod-rpc.zkdojo.com",
    ]);
    midnightJsAccepts(tls);

    const unset = connector({ config: { node: "" } });
    expect(await reasonOf((await unset.api.connect("preprod")).getConfiguration())).toEqual({ type: "DAppConnectorAPIError", code: "InternalError", reason: "the wallet's node is not set" });
  });

  it("gives the wallet's Bech32m addresses, the coin and encryption keys as the wallet SDK writes them", async () => {
    const connected = await connector().api.connect("preprod");
    const shielded = await connected.getShieldedAddresses();
    expect(shielded.shieldedAddress).toBe(SHIELDED);
    const coin = bech32m.decode(shielded.shieldedCoinPublicKey as `${string}1${string}`, false);
    const encryption = bech32m.decode(shielded.shieldedEncryptionPublicKey as `${string}1${string}`, false);
    expect([coin.prefix, [...bech32m.fromWords(coin.words)]]).toEqual(["mn_shield-cpk_preprod", [...COIN_KEY]]);
    expect([encryption.prefix, [...bech32m.fromWords(encryption.words)]]).toEqual(["mn_shield-epk_preprod", [...ENCRYPTION_KEY]]);
    expect(await connected.getDustAddress()).toEqual({ dustAddress: DUST });
    expect(await connected.getUnshieldedAddress()).toEqual({ unshieldedAddress: UNSHIELDED });
  });

  it("refuses the addresses of keys a Zswap seed does not have InternalError, and unshielded balances as not implemented", async () => {
    const seeded = connector();
    seeded.worker().current = state(false, view({ addresses: { unshielded: null, dust: null }, dust: null }));
    const connected = await seeded.api.connect("preprod");
    expect((await reasonOf(connected.getUnshieldedAddress())).reason).toBe("the wallet was opened from a Zswap seed: it has no unshielded key");
    expect((await reasonOf(connected.getDustAddress())).code).toBe("InternalError");
    expect((await reasonOf(connected.getDustBalance())).reason).toBe("the wallet was opened from a Zswap seed: it has no Dust key");
    expect(await reasonOf(connected.getUnshieldedBalances())).toEqual({
      type: "DAppConnectorAPIError",
      code: "InvalidRequest",
      reason: "getUnshieldedBalances is not implemented by the Umbra web client yet",
    });
  });

  it("gives the balances of the last sync, waiting for the sync under way", async () => {
    const { api, worker } = connector();
    const sync = deferred<Answer>();
    worker().answers.sync = () => sync.promise;
    const connected = await api.connect("preprod");
    let read = false;
    const balances = connected.getShieldedBalances().then((value) => {
      read = true;
      return value;
    });
    const dust = connected.getDustBalance();
    await settle();
    expect(read).toBe(false);
    worker().current = state(true);
    sync.resolve({ state: worker().current });
    expect(await balances).toEqual({ [TOKEN]: 1_500_000n, [OTHER]: 7n });
    expect(await dust).toEqual({ cap: 5_000_000_000_000_000n, balance: 123_456_789n });
  });

  it("fails a balance InternalError when no sync has passed and none runs", async () => {
    const { api, worker } = connector();
    worker().answers.sync = () => ({ state: state(false, view(), "the server at http://127.0.0.1:10620 did not answer") });
    const connected = await api.connect("preprod");
    expect(await reasonOf(connected.getShieldedBalances())).toEqual({
      type: "DAppConnectorAPIError",
      code: "InternalError",
      reason: "the wallet has not synced yet: the server at http://127.0.0.1:10620 did not answer",
    });
  });

  it("refuses the methods it does not implement InvalidRequest, with the reason of example 3", async () => {
    const connected = await connector().api.connect("preprod");
    const refusals = [
      connected.getTxHistory(0, 10),
      connected.signData("00", { encoding: "hex", keyType: "unshielded" }),
      connected.balanceSealedTransaction("00"),
      connected.makeIntent([], [], { intentId: "random", payFees: true }),
    ];
    const methods = ["getTxHistory", "signData", "balanceSealedTransaction", "makeIntent"];
    for (const [at, refusal] of refusals.entries()) {
      expect(await reasonOf(refusal)).toEqual({ type: "DAppConnectorAPIError", code: "InvalidRequest", reason: `${methods[at]} is not implemented by the Umbra web client yet` });
    }
  });

});

describe("makeTransfer and submitTransaction", () => {
  const output = { kind: "shielded" as const, type: TOKEN, value: 250_000n, recipient: RECIPIENT };

  it("builds one shielded output after an approval and returns it unsubmitted; submitting it asks nothing more", async () => {
    const { api, worker, approvals } = connector();
    const scripted = approvals as ScriptedApprovals;
    const finished = Uint8Array.of(0xab, 0xcd, 0x01, 0x02);
    worker().answers["make-transfer"] = () => ({ transaction: finished });
    worker().answers["submit-transaction"] = () => ({ submission: { inBlock: null, finalized: null, toInBlockMs: null, toFinalizedMs: null } });
    const connected = await api.connect("preprod");
    const { tx } = await connected.makeTransfer([output]);
    expect(tx).toBe("abcd0102");
    expect(scripted.asked.at(-1)).toMatchObject({ origin: DAPP, title: "Transfer" });
    expect(scripted.asked.at(-1)?.lines.join(" ")).toContain(`250000 base units of the token ${TOKEN} to ${RECIPIENT}`);
    const asks = worker().requests.filter((r) => r.method === "plan-send" || r.method === "make-transfer");
    expect(asks).toEqual([
      { method: "plan-send", type: TOKEN, amount: "250000", to: RECIPIENT },
      { method: "make-transfer", type: TOKEN, amount: "250000", to: RECIPIENT },
    ]);
    expect(worker().methods()).not.toContain("submit-transaction");

    const before = scripted.asked.length;
    expect(await connected.submitTransaction(tx.toUpperCase())).toBeUndefined();
    expect(scripted.asked.length).toBe(before);
    const submitted = worker().requests.find((r) => r.method === "submit-transaction") as { transaction: Uint8Array };
    expect([...submitted.transaction]).toEqual([...finished]);
  });

  it("asks an approval for a transaction this connection was not returned, and submits nothing when refused", async () => {
    const { api, worker, approvals } = connector();
    const scripted = approvals as ScriptedApprovals;
    worker().answers["submit-transaction"] = () => ({ submission: { inBlock: null, finalized: null, toInBlockMs: null, toFinalizedMs: null } });
    const connected = await api.connect("preprod");
    await connected.submitTransaction("00112233");
    expect(scripted.asked.at(-1)).toMatchObject({ origin: DAPP, title: "Submit a transaction" });
    expect(worker().methods().filter((m) => m === "submit-transaction").length).toBe(1);

    scripted.answer = false;
    expect(await reasonOf(connected.submitTransaction("44556677"))).toEqual({ type: "DAppConnectorAPIError", code: "Rejected", reason: "the user refused: submit a transaction" });
    expect(worker().methods().filter((m) => m === "submit-transaction").length).toBe(1);
    expect((await reasonOf(connected.submitTransaction("not hex"))).code).toBe("InvalidRequest");
  });

  it("fails a node's refusal InvalidRequest in the node's words, and anything else InternalError", async () => {
    const { api, worker } = connector();
    const connected = await api.connect("preprod");
    worker().answers["submit-transaction"] = () => ({ refused: "author_submitAndWatchExtrinsic: Invalid Transaction (Custom error: 170)" });
    expect(await reasonOf(connected.submitTransaction("0011"))).toEqual({
      type: "DAppConnectorAPIError",
      code: "InvalidRequest",
      reason: "author_submitAndWatchExtrinsic: Invalid Transaction (Custom error: 170)",
    });
    worker().answers["submit-transaction"] = () => {
      throw new Error("the node at ws://127.0.0.1:10619 did not answer in 20 s");
    };
    expect(await reasonOf(connected.submitTransaction("0011"))).toEqual({ type: "DAppConnectorAPIError", code: "InternalError", reason: "the node at ws://127.0.0.1:10619 did not answer in 20 s" });
  });

  it("refuses two outputs, payFees: false and an unshielded output InvalidRequest naming the option, and a transfer the coins cannot pay InsufficientFunds, before any approval", async () => {
    const { api, worker, approvals } = connector();
    const scripted = approvals as ScriptedApprovals;
    const connected = await api.connect("preprod");
    const asked = scripted.asked.length;
    expect((await reasonOf(connected.makeTransfer([output, output]))).reason).toBe("makeTransfer with 2 outputs is not implemented by the Umbra web client yet");
    expect((await reasonOf(connected.makeTransfer([output], { payFees: false }))).reason).toBe("makeTransfer with payFees: false is not implemented by the Umbra web client yet");
    expect((await reasonOf(connected.makeTransfer([{ ...output, kind: "unshielded" }]))).reason).toBe(
      "makeTransfer with an unshielded output is not implemented by the Umbra web client yet",
    );
    const wrongNetwork = bech32m.encode("mn_shield-addr_preview", words(fill(64, 9)), false);
    const refused = await reasonOf(connected.makeTransfer([{ ...output, recipient: wrongNetwork }]));
    expect(refused.code).toBe("InvalidRequest");
    expect(refused.reason).toContain("not a shielded address of preprod");

    worker().answers["plan-send"] = () => {
      throw new Error("the wallet's coins that can be spent now do not hold that amount");
    };
    expect(await reasonOf(connected.makeTransfer([output]))).toEqual({
      type: "DAppConnectorAPIError",
      code: "InsufficientFunds",
      reason: `the wallet's coins that can be spent now do not hold 250000 of the token ${TOKEN}`,
    });
    expect(scripted.asked.length).toBe(asked);
    expect(worker().methods()).not.toContain("make-transfer");
  });
});

describe("approvals", () => {
  it("shows one approval at a time, in order, and resolves each call only after its choice", async () => {
    const shown: (Shown | undefined)[] = [];
    const approvals = new ApprovalQueue({ present: (s) => shown.push(s) });
    const { api, worker, frame } = connector({ approvals });
    worker().answers["submit-transaction"] = () => ({ submission: { inBlock: null, finalized: null, toInBlockMs: null, toFinalizedMs: null } });
    const connecting = api.connect("preprod");
    await vi.waitFor(() => expect(shown.at(-1)?.request.title).toBe("Connect"));
    shown.at(-1)!.decide(true);
    const connected = await connecting;

    let firstDone = false;
    const first = connected.submitTransaction("aa").then(() => (firstDone = true));
    const second = connected.submitTransaction("bb");
    await vi.waitFor(() => expect(shown.at(-1)?.behind).toBe(1));
    expect(shown.at(-1)?.request.lines[0]).toContain("of 1 bytes");
    expect(frame.hidden).toBe(false);
    expect(firstDone).toBe(false);
    expect(worker().methods()).not.toContain("submit-transaction");

    expect(shown.at(-1)!.decide(true)).toBe(true);
    await first;
    expect(shown.at(-1)?.behind).toBe(0);
    shown.at(-1)!.decide(false);
    expect((await reasonOf(second)).code).toBe("Rejected");
    expect(shown.at(-1)).toBeUndefined();
    expect(worker().methods().filter((m) => m === "submit-transaction").length).toBe(1);
    await settle();
    expect(frame.hidden).toBe(true);
  });

  it("makes the buttons work only once the frame has been visible and uncovered for 500 ms with that approval on it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let report: (visible: boolean) => void = () => {};
    let watching = 0;
    const shown: (Shown | undefined)[] = [];
    const queue = new ApprovalQueue({
      present: (s) => shown.push(s),
      visibility: (onChange) => {
        watching += 1;
        report = onChange;
        return () => (watching -= 1);
      },
    });
    const request = (title: string): ApprovalRequest => ({ origin: DAPP, title, lines: [] });
    const first = queue.ask(request("first"));
    const second = queue.ask(request("second"));
    expect(watching).toBe(1);
    expect(shown.at(-1)).toMatchObject({ armed: false, behind: 1 });
    // Not visible yet: a click does nothing, whatever the time.
    vi.advanceTimersByTime(5_000);
    expect(shown.at(-1)!.decide(true)).toBe(false);

    report(true);
    vi.advanceTimersByTime(499);
    expect(shown.at(-1)!.armed).toBe(false);
    expect(shown.at(-1)!.decide(true)).toBe(false);
    // Covered at 499 ms: the half second starts again once it is uncovered.
    report(false);
    report(true);
    vi.advanceTimersByTime(499);
    expect(shown.at(-1)!.armed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(shown.at(-1)!.armed).toBe(true);
    expect(shown.at(-1)!.decide(true)).toBe(true);
    await expect(first).resolves.toBe(true);

    // The next approval waits its own half second, though the frame stayed visible.
    expect(shown.at(-1)).toMatchObject({ request: { title: "second" }, armed: false, behind: 0 });
    expect(shown.at(-1)!.decide(false)).toBe(false);
    vi.advanceTimersByTime(500);
    expect(shown.at(-1)!.decide(false)).toBe(true);
    await expect(second).resolves.toBe(false);
    expect(shown.at(-1)).toBeUndefined();
    expect(watching).toBe(0);
  });

  it("makes the buttons work at once where the browser cannot tell the frame's visibility", async () => {
    const shown: (Shown | undefined)[] = [];
    const queue = new ApprovalQueue({ present: (s) => shown.push(s) });
    const answer = queue.ask({ origin: DAPP, title: "Connect", lines: [] });
    expect(shown.at(-1)!.armed).toBe(true);
    expect(shown.at(-1)!.decide(true)).toBe(true);
    await expect(answer).resolves.toBe(true);
  });
});

describe("logout", () => {
  it("fails waiting calls and approvals Disconnected, then every later call of the connection, until a new connect", async () => {
    const approvals = new ScriptedApprovals();
    const { api, worker, workers, frame, typedWhileShown, logout } = connector({ approvals });
    const sync = deferred<Answer>();
    worker().answers.sync = () => sync.promise;
    const connected = await api.connect("preprod");
    const balances = connected.getShieldedBalances();
    approvals.answer = "hold";
    const submission = connected.submitTransaction("aa");
    await vi.waitFor(() => expect(approvals.held.length).toBe(1));
    expect(frame.hidden).toBe(false);

    await logout();
    expect((await reasonOf(balances)).code).toBe("Disconnected");
    expect((await reasonOf(submission)).code).toBe("Disconnected");
    expect(frame.hidden).toBe(true);
    expect(workers[0]!.stopped).toBe("the wallet was logged out");
    expect((await reasonOf(connected.getShieldedAddresses())).code).toBe("Disconnected");
    expect(await connected.getConnectionStatus()).toEqual({ status: "disconnected" });

    // A new connection opens the wallet again, from its words, on a new worker.
    approvals.answer = true;
    const again = await api.connect("preprod");
    expect(typedWhileShown.length).toBe(2);
    expect(workers.length).toBe(2);
    expect(worker().methods().slice(0, 2)).toEqual(["open", "sync"]);
    expect(await again.getConnectionStatus()).toEqual({ status: "connected", networkId: "preprod" });
    expect((await reasonOf(connected.getDustAddress())).code).toBe("Disconnected");
  });

  it("answers waiting and later calls Disconnected itself, for a shim that ignores the notice", async () => {
    const approvals = new ScriptedApprovals();
    const { api, worker, service, wallet } = connector({ approvals });
    const sync = deferred<Answer>();
    worker().answers.sync = () => sync.promise;
    const connected = await api.connect("preprod");
    const balances = connected.getShieldedBalances();
    approvals.answer = "hold";
    const submission = connected.submitTransaction("aa");
    await vi.waitFor(() => expect(approvals.held.length).toBe(1));

    // The wallet's side of a logout alone: no notice reaches the shim.
    service.disconnect("the wallet was logged out");
    await wallet.logout();
    expect(await reasonOf(balances)).toEqual({ type: "DAppConnectorAPIError", code: "Disconnected", reason: "the wallet was logged out" });
    expect(await reasonOf(submission)).toEqual({ type: "DAppConnectorAPIError", code: "Disconnected", reason: "the wallet was logged out" });
    expect((await reasonOf(connected.getShieldedAddresses())).code).toBe("Disconnected");
    expect(await connected.getConnectionStatus()).toEqual({ status: "disconnected" });
  });
});

// ── balancing ───────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The worker's balance requests answered as the wallet's worker answers them, by the wallet's balancing over a ledger
 * state with the wallet's Dust in it: drafts and holds, seals with mock proofs, refusals with their code.
 */
function balancingWorker(worker: StandInWorker, world: LedgerWorld): Balances {
  const balances = new Balances(new Holds());
  const coded = (work: () => Answer | Promise<Answer>) => async (): Promise<Answer> => {
    try {
      return await work();
    } catch (error) {
      throw error instanceof BalanceRefusal ? new WorkerError(error.message, error.code) : error;
    }
  };
  const source = { ledger: L, keys: world.keys, network: NETWORK, chains: (held: ReadonlySet<number>) => world.feeChains(held), localFor: () => world.dust, parameters: world.parameters, graceSeconds: world.parameters.dust.dustGracePeriodSeconds, outputs: [] };
  worker.answers["balance-draft"] = (request) =>
    coded(() => {
      // As the wallet does before it selects: holds whose transaction the chain took end.
      balances.holds.settle([], world.chains(), world.time.getTime());
      return { balance: balances.draft(source, (request as { transaction: Uint8Array }).transaction, world.time) };
    })();
  worker.answers["balance-finish"] = (request) => coded(async () => ({ transaction: (await balances.finish(L, (request as { id: string }).id, mockProver)).serialize() }))();
  worker.answers["balance-drop"] = (request) => (balances.drop((request as { id: string }).id), {});
  worker.answers["release-holds"] = () => (balances.releaseAll(), {});
  worker.answers["submit-transaction"] = () => ({ submission: { inBlock: null, finalized: null, toInBlockMs: null, toFinalizedMs: null } });
  return balances;
}

describe("balanceUnsealedTransaction", () => {
  it("shows the deploy's address and the fee in DUST, returns the bound transaction as hex without 0x, and submits it without asking again", async () => {
    const { api, worker, approvals } = connector();
    const scripted = approvals as ScriptedApprovals;
    const world = LedgerWorld.withDust([5_000_000_000n]);
    balancingWorker(worker(), world);
    const connected = await api.connect("preprod");
    const { tx, address } = world.deploy();
    const unsealed = toHex((await prove(tx)).serialize());

    const { tx: balanced } = await connected.balanceUnsealedTransaction(unsealed);
    expect(balanced).toMatch(/^([0-9a-f]{2})+$/);
    const sealed = L.Transaction.deserialize("signature", "proof", "binding", fromHex(balanced));
    expect([...sealed.intents!.keys()]).toEqual([1, 2]);
    const fee = sealed.intents!.get(2)!.dustActions!.spends[0]!.vFee;
    expect(scripted.asked.at(-1)).toEqual({
      origin: DAPP,
      title: "Balance a transaction",
      lines: [
        `${DAPP} asks this wallet to pay the fee of a transaction it built, and to hand it back unsubmitted.`,
        `Deploys the contract ${address}.`,
        `The fee is ${dustText(fee)} DUST, paid from this wallet. No other token leaves this wallet or comes back to it.`,
      ],
    });
    expect(world.apply(sealed).type).toBe("success");

    const before = scripted.asked.length;
    await connected.submitTransaction(balanced);
    expect(scripted.asked.length).toBe(before);
    const submitted = worker().requests.find((r) => r.method === "submit-transaction") as { transaction: Uint8Array };
    expect(toHex(submitted.transaction)).toBe(balanced);

    // A call: its entry point and contract, its fee's intent at segment 1.
    const call = toHex((await prove(world.call(address))).serialize());
    const { tx: balancedCall } = await connected.balanceUnsealedTransaction(`0x${call}`);
    expect(scripted.asked.at(-1)?.lines[1]).toBe(`Calls increment on the contract ${address}.`);
    const sealedCall = L.Transaction.deserialize("signature", "proof", "binding", fromHex(balancedCall));
    expect(sealedCall.intents!.get(1)!.dustActions!.spends).toHaveLength(1);
    expect(world.apply(sealedCall).type).toBe("success");
  });

  it("says what the Dust the transaction carries pays of the fee and what this wallet pays, and adds no intent when it pays the whole fee", async () => {
    const { api, worker, approvals } = connector();
    const scripted = approvals as ScriptedApprovals;
    // This wallet's Dust, and another wallet's, which the dApp's deploys spend toward their fees.
    const world = LedgerWorld.withDust([5_000_000_000n], [5_000_000_000n]);
    balancingWorker(worker(), world);
    const connected = await api.connect("preprod");
    const specks = 10n ** 15n;
    const feeLine = () => scripted.asked.at(-1)!.lines.at(-1)!;

    // A part: 0.2 DUST carried, the rest from this wallet's intent at segment 2.
    const part = toHex((await prove(world.deploy(specks / 5n).tx)).serialize());
    const sealed = L.Transaction.deserialize("signature", "proof", "binding", fromHex((await connected.balanceUnsealedTransaction(part)).tx));
    const ours = sealed.intents!.get(2)!.dustActions!.spends[0]!.vFee;
    expect(scripted.asked.at(-1)!.lines[0]).toBe(`${DAPP} asks this wallet to pay the fee of a transaction it built, and to hand it back unsubmitted.`);
    expect(feeLine()).toBe(`The fee is ${dustText(specks / 5n + ours)} DUST: 0.2 DUST paid by the Dust the transaction carries, ${dustText(ours)} DUST from this wallet. No other token leaves this wallet or comes back to it.`);
    expect(world.apply(sealed).type).toBe("success");

    // The whole: 3 DUST carried, the deploy bound as it is.
    const whole = toHex((await prove(world.deploy(3n * specks).tx)).serialize());
    const alone = L.Transaction.deserialize("signature", "proof", "binding", fromHex((await connected.balanceUnsealedTransaction(whole)).tx));
    expect([...alone.intents!.keys()]).toEqual([1]);
    // Nothing of this wallet's pays: the request is not called a payment.
    expect(scripted.asked.at(-1)!.lines[0]).toBe(`${DAPP} asks this wallet to complete a transaction it built, and to hand it back unsubmitted.`);
    expect(feeLine()).toMatch(/^The fee is 1\.\d+ DUST, paid by the Dust the transaction carries: none from this wallet\. No other token leaves this wallet or comes back to it\.$/);
    expect(world.apply(alone).type).toBe("success");
  });

  it("fails Rejected when the approval is refused, proves nothing and frees the Dust for the next balance", async () => {
    const { api, worker, approvals } = connector();
    const scripted = approvals as ScriptedApprovals;
    const world = LedgerWorld.withDust([5_000_000_000n]);
    const balances = balancingWorker(worker(), world);
    const connected = await api.connect("preprod");
    const unsealed = toHex((await prove(world.deploy().tx)).serialize());

    scripted.answer = false;
    expect(await reasonOf(connected.balanceUnsealedTransaction(unsealed))).toEqual({ type: "DAppConnectorAPIError", code: "Rejected", reason: "the user refused: balance a transaction" });
    expect(worker().methods()).toContain("balance-drop");
    expect(worker().methods()).not.toContain("balance-finish");
    expect(balances.holds.size).toBe(0);

    scripted.answer = true;
    expect((await connected.balanceUnsealedTransaction(unsealed)).tx).toMatch(/^[0-9a-f]+$/);
  });

  it("balances two at once with two Dust chains, one approval at a time, and fails a third InsufficientFunds", async () => {
    const approvals = new ScriptedApprovals();
    approvals.answer = "hold";
    const { api, worker } = connector({ approvals });
    const world = LedgerWorld.withDust([5_000_000_000n, 3_000_000_000n]);
    balancingWorker(worker(), world);
    approvals.answer = true;
    const connected = await api.connect("preprod");
    approvals.answer = "hold";
    const unsealed = async () => toHex((await prove(world.deploy().tx)).serialize());

    const first = connected.balanceUnsealedTransaction(await unsealed());
    const second = connected.balanceUnsealedTransaction(await unsealed());
    await vi.waitFor(() => expect(approvals.held.length).toBe(2));
    expect(await reasonOf(connected.balanceUnsealedTransaction(await unsealed()))).toMatchObject({ code: "InsufficientFunds" });

    for (const entry of approvals.held.splice(0)) entry.resolve(true);
    const [a, b] = await Promise.all([first, second]);
    for (const { tx } of [a, b]) expect(world.apply(L.Transaction.deserialize("signature", "proof", "binding", fromHex(tx))).type).toBe("success");
  });

  it("refuses what it cannot balance with the wallet's reason and code, before any approval", async () => {
    const { api, worker, approvals } = connector();
    const scripted = approvals as ScriptedApprovals;
    const world = LedgerWorld.withDust([5_000_000_000n]);
    balancingWorker(worker(), world);
    const connected = await api.connect("preprod");
    const asked = scripted.asked.length;

    const elsewhere = toHex((await prove(L.Transaction.fromParts("preview", undefined, undefined, world.deploy().tx.intents!.get(1)!))).serialize());
    expect(await reasonOf(connected.balanceUnsealedTransaction(elsewhere))).toEqual({
      type: "DAppConnectorAPIError",
      code: "InvalidRequest",
      reason: "the transaction is for the network preview, and the wallet is set to preprod",
    });
    expect((await reasonOf(connected.balanceUnsealedTransaction("00ff"))).code).toBe("InvalidRequest");
    expect(await reasonOf(connected.balanceUnsealedTransaction("not hex"))).toMatchObject({ code: "InvalidRequest", reason: "balanceUnsealedTransaction takes a serialized transaction as hex" });
    expect((await reasonOf(connected.balanceUnsealedTransaction(elsewhere, { payFees: false }))).reason).toBe(notImplementedReason("balanceUnsealedTransaction with payFees: false"));

    worker().answers["balance-draft"] = () => {
      throw new WorkerError("the Dust paths are of 2026-12-15T00:00:00.000Z, too old for the chain to take a spend dated then: sync again", "InternalError");
    };
    expect(await reasonOf(connected.balanceUnsealedTransaction(elsewhere))).toMatchObject({ code: "InternalError", reason: expect.stringContaining("sync again") });
    expect(scripted.asked.length).toBe(asked);
  });

  it("waits for the sync under way, and fails InternalError when none has passed", async () => {
    const { api, worker } = connector();
    const sync = deferred<Answer>();
    worker().answers.sync = () => sync.promise;
    worker().answers["balance-draft"] = () => ({ balance: { id: "balance 1", fee: "1000000000000000", carried: "0", segment: 2, deploys: [], calls: [] } });
    worker().answers["balance-finish"] = () => ({ transaction: Uint8Array.of(0xab) });
    const connected = await api.connect("preprod");
    const balancing = connected.balanceUnsealedTransaction("00");
    await settle();
    expect(worker().methods()).not.toContain("balance-draft");
    worker().current = state(true);
    sync.resolve({ state: worker().current });
    expect(await balancing).toEqual({ tx: "ab" });

    const fresh = connector();
    fresh.worker().answers.sync = () => ({ state: state(false, view(), "the server at http://127.0.0.1:10620 did not answer") });
    const unsynced = await fresh.api.connect("preprod");
    expect(await reasonOf(unsynced.balanceUnsealedTransaction("00"))).toMatchObject({ code: "InternalError", reason: "the wallet has not synced yet: the server at http://127.0.0.1:10620 did not answer" });
    expect(fresh.worker().methods()).not.toContain("balance-draft");
  });

  it("fails a transfer InsufficientFunds when the coins left after those held fall short, in the coin choice's words", async () => {
    const { api, worker } = connector();
    const connected = await api.connect("preprod");
    worker().answers["plan-send"] = () => {
      throw new Error("the coins that can be spent now hold 10, less than 15");
    };
    const output = { kind: "shielded" as const, type: TOKEN, value: 15n, recipient: RECIPIENT };
    expect(await reasonOf(connected.makeTransfer([output]))).toMatchObject({ code: "InsufficientFunds" });
  });

  it("lets go of what the connection's transactions hold when it ends", async () => {
    const { api, worker, logout } = connector();
    const world = LedgerWorld.withDust([5_000_000_000n]);
    const balances = balancingWorker(worker(), world);
    const connected = await api.connect("preprod");
    await connected.balanceUnsealedTransaction(toHex((await prove(world.deploy().tx)).serialize()));
    expect(balances.holds.size).toBe(1);
    const first = worker();
    await logout();
    expect(first.methods()).toContain("release-holds");
    expect(balances.holds.size).toBe(0);
  });
});

// ── proving ─────────────────────────────────────────────────────────────────────────────────────────────────────

const CONTRACT = "contract:0b22/increment?vk=e5e7";
const OTHER_CONTRACT = "contract:0b22/decrement?vk=aa11";

/** A page prover that answers at once, recording what each call was given. */
function recordingPage() {
  const seen: { call: string; location: string; overwrite?: unknown; circuit?: unknown }[] = [];
  const page = {
    unavailable: undefined,
    rows: async () => 6,
    checkCircuit: async (_preimage: Uint8Array, location: string, circuit?: unknown) => {
      seen.push({ call: "check", location, circuit });
      return [1n, undefined, 3n];
    },
    proveCircuit: async (preimage: Uint8Array, location: string, overwrite: bigint | undefined, circuit?: unknown) => {
      seen.push({ call: "prove", location, overwrite, circuit });
      return { proof: Uint8Array.of(9, ...preimage), memoryBytes: 1 };
    },
  } as unknown as PageProver;
  return { page, seen };
}

/** The stand-in worker's answers to the circuit requests, from a real `CircuitProver` over `page`. */
function proveWith(worker: StandInWorker, page: PageProver): CircuitProver {
  const circuits = new CircuitProver({ page: () => page, server: {} as ServerProver, now: () => 0 });
  worker.answers["circuit-material"] = (r) => {
    const q = r as Extract<Request, { method: "circuit-material" }>;
    circuits.give(q.key, q.location, q.call, q.bytes);
    return {};
  };
  worker.answers["circuit-check"] = async (r) => ({ checked: await circuits.check(r as Extract<Request, { method: "circuit-check" }>, (r as Extract<Request, { method: "circuit-check" }>).settings) });
  worker.answers["circuit-prove"] = async (r) => ({ proof: (await circuits.prove(r as Extract<Request, { method: "circuit-prove" }>, (r as Extract<Request, { method: "circuit-prove" }>).settings)).proof });
  worker.answers["circuit-forget"] = () => {
    circuits.forget();
    return {};
  };
  return circuits;
}

/** A dApp's key material provider: a few bytes per piece and location, each call counted. */
function keyMaterial(fail: Partial<Record<keyof KeyMaterialProvider, string>> = {}) {
  const asked: string[] = [];
  const answer = (piece: keyof KeyMaterialProvider, byte: number) => async (location: string) => {
    asked.push(`${piece} ${location}`);
    if (fail[piece] !== undefined) throw new Error(fail[piece]);
    return Uint8Array.of(byte, location.length);
  };
  return { asked, provider: { getZKIR: answer("getZKIR", 1), getProverKey: answer("getProverKey", 2), getVerifierKey: answer("getVerifierKey", 3) } };
}

const count = (asked: readonly string[]) => asked.reduce<Record<string, number>>((n, a) => ({ ...n, [a]: (n[a] ?? 0) + 1 }), {});

describe("getProvingProvider, check and prove", () => {
  it("asks the dApp for each piece of a location's key material once per connection, and again after a reconnect", async () => {
    const { api, worker, logout } = connector();
    const { page, seen } = recordingPage();
    proveWith(worker(), page);
    const connected = await api.connect("preprod");
    const { asked, provider } = keyMaterial();
    const proving = await connected.getProvingProvider(provider);
    expect(asked).toEqual([]);

    await proving.check(Uint8Array.of(1), CONTRACT);
    expect(asked).toEqual([`getZKIR ${CONTRACT}`]);
    await proving.prove(Uint8Array.of(1), CONTRACT, 1n);
    await Promise.all([proving.prove(Uint8Array.of(2), CONTRACT, 2n), proving.prove(Uint8Array.of(3), OTHER_CONTRACT, undefined)]);
    await proving.check(Uint8Array.of(4), OTHER_CONTRACT);
    expect(count(asked)).toEqual({
      [`getZKIR ${CONTRACT}`]: 1,
      [`getProverKey ${CONTRACT}`]: 1,
      [`getVerifierKey ${CONTRACT}`]: 1,
      [`getZKIR ${OTHER_CONTRACT}`]: 1,
      [`getProverKey ${OTHER_CONTRACT}`]: 1,
      [`getVerifierKey ${OTHER_CONTRACT}`]: 1,
    });
    // The prover was given the dApp's bytes for the location it proved.
    expect(seen.find((s) => s.call === "prove" && s.location === OTHER_CONTRACT)?.circuit).toEqual({
      ir: Uint8Array.of(1, OTHER_CONTRACT.length),
      proverKey: Uint8Array.of(2, OTHER_CONTRACT.length),
      verifierKey: Uint8Array.of(3, OTHER_CONTRACT.length),
    });

    // The connection ends: the wallet drops the material, and a new connection asks the page again.
    const first = worker();
    await logout();
    expect(first.methods()).toContain("circuit-forget");
    const again = await api.connect("preprod");
    proveWith(worker(), page);
    const proving2 = await again.getProvingProvider(provider);
    asked.length = 0;
    await proving2.prove(Uint8Array.of(5), CONTRACT, undefined);
    expect(count(asked)).toEqual({ [`getZKIR ${CONTRACT}`]: 1, [`getProverKey ${CONTRACT}`]: 1, [`getVerifierKey ${CONTRACT}`]: 1 });
  });

  it("drops the dApp's material in the wallet when the connection ends", async () => {
    const { api, worker, service } = connector();
    const circuits = proveWith(worker(), recordingPage().page);
    const proving = await (await api.connect("preprod")).getProvingProvider(keyMaterial().provider);
    await proving.prove(Uint8Array.of(1), CONTRACT, undefined);
    const key = (worker().requests.find((r) => r.method === "circuit-material") as Extract<Request, { method: "circuit-material" }>).key;
    await expect(circuits.check({ key, location: CONTRACT, preimage: Uint8Array.of(1) }, { choice: "page", server: "", pageRows: 17 })).resolves.toBeDefined();
    service.disconnect("the wallet was logged out");
    await settle();
    await expect(circuits.check({ key, location: CONTRACT, preimage: Uint8Array.of(1) }, { choice: "page", server: "", pageRows: 17 })).rejects.toThrow(`the wallet holds no ZKIR of ${CONTRACT}`);
  });

  it("proves the wallet's own key locations from its own material and never asks the page for them", async () => {
    const { api, worker } = connector();
    const { page, seen } = recordingPage();
    proveWith(worker(), page);
    const { asked, provider } = keyMaterial();
    const proving = await (await api.connect("preprod")).getProvingProvider(provider);
    for (const location of ["midnight/zswap/spend", "midnight/zswap/output", "midnight/dust/spend"]) {
      await proving.check(Uint8Array.of(1), location);
      await proving.prove(Uint8Array.of(1), location, 3n);
    }
    expect(asked).toEqual([]);
    expect(worker().methods()).not.toContain("circuit-material");
    expect(seen.map((s) => s.circuit)).toEqual(Array(6).fill(undefined));
  });

  it("answers a check with the prover's entries, and passes overwriteBindingInput to the prover as a bigint or undefined", async () => {
    const { api, worker } = connector();
    const { page, seen } = recordingPage();
    proveWith(worker(), page);
    const proving = await (await api.connect("preprod")).getProvingProvider(keyMaterial().provider);
    expect(await proving.check(Uint8Array.of(7, 7), CONTRACT)).toEqual([1n, undefined, 3n]);
    const binding = 2n ** 250n + 17n;
    expect([...(await proving.prove(Uint8Array.of(4, 5), CONTRACT, binding))]).toEqual([9, 4, 5]);
    await proving.prove(Uint8Array.of(6), CONTRACT, undefined);
    const proofs = seen.filter((s) => s.call === "prove");
    expect(proofs.map((s) => s.overwrite)).toEqual([binding, undefined]);
    expect(typeof proofs[0]!.overwrite).toBe("bigint");
  });

  it("fails a missing key InvalidRequest naming the location, and asks again at the next call", async () => {
    const { api, worker } = connector();
    proveWith(worker(), recordingPage().page);
    const { asked, provider } = keyMaterial({ getProverKey: `'${CONTRACT}' is not a contract key location` });
    const proving = await (await api.connect("preprod")).getProvingProvider(provider);
    expect(await reasonOf(proving.prove(Uint8Array.of(1), CONTRACT, undefined))).toEqual({
      type: "DAppConnectorAPIError",
      code: "InvalidRequest",
      reason: `the dApp's key material provider gave no prover key for ${CONTRACT}: '${CONTRACT}' is not a contract key location`,
    });
    await rejection(proving.prove(Uint8Array.of(1), CONTRACT, undefined));
    expect(count(asked)[`getProverKey ${CONTRACT}`]).toBe(2);
  });

  it("fails a prover's failure InternalError in the prover's words, and refuses a proving provider it did not give", async () => {
    const { api, worker, dapp, walletSeenByDapp } = connector();
    proveWith(worker(), { ...recordingPage().page, proveCircuit: async () => Promise.reject(new Error("RuntimeError: unreachable")) } as PageProver);
    const proving = await (await api.connect("preprod")).getProvingProvider(keyMaterial().provider);
    expect(await reasonOf(proving.prove(Uint8Array.of(1), CONTRACT, undefined))).toEqual({
      type: "DAppConnectorAPIError",
      code: "InternalError",
      reason: `the page's prover cannot prove ${CONTRACT}: the page's prover failed: RuntimeError: unreachable; no proof server is set in Config to prove it instead`,
    });
    const answer = answerTo(dapp, 990);
    walletSeenByDapp.postMessage({ ...tag(), id: 990, method: "prove", args: ["pp-77", new Uint8Array(1), CONTRACT, undefined] }, WALLET);
    expect((await answer).error).toMatchObject({ code: "InvalidRequest", reason: "pp-77 is not a proving provider this page got from the wallet" });
  });
});

