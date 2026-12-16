import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import * as L from "@midnightntwrk/ledger-v9";
import { describe, expect, it, vi } from "vitest";

// The wallet's settings module reads the page's location when it loads: the connector page's, here.
vi.hoisted(() => {
  (globalThis as { location?: unknown }).location = new URL("http://127.0.0.1:10610/connector.html");
});

import type { Approvals } from "../src/connector/approvals.js";
import { connectorMethods } from "../src/connector/methods.js";
import type { KeyMaterialProvider, ProvingProvider } from "../src/connector/protocol.js";
import { ConnectorService } from "../src/connector/service.js";
import { WorkerWallet } from "../src/connector/worker-wallet.js";
import type { CircuitRuntime } from "../src/prove/circuit-runtime.js";
import { CircuitProver, type CircuitSettings, type ProofRecord, type ServerProver } from "../src/prove/circuits.js";
import { MaterialStore, PARAMETERS } from "../src/prove/material.js";
import { ProofStopped, type ProverWorker, ThreadedProver } from "../src/prove/page-prover.js";
import { type FromProver, serveProver, type ToProver } from "../src/prove/prover-loop.js";
import { loadZkirV3 } from "../src/prove/zkir-v3.js";
import { serverProver } from "../src/send/prove.js";
import { MemoryStorage } from "../src/storage/storage.js";
import type { Config } from "../src/ui/config.js";
import type { Answer, WalletWorker } from "../src/ui/worker-client.js";
import type { Request, State } from "../src/worker.js";
import { pages } from "./connector-harness.js";

// ── the counter, as midnight-js 5.0.1 built its deploy and an `increment` call (`fixtures/README.md`) ──────────────

const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(new URL(`./fixtures/counter/${name}`, import.meta.url)));
const COUNTER = { ir: fixture("increment.bzkir"), proverKey: fixture("increment.prover"), verifierKey: fixture("increment.verifier") };
const PARAMS_6 = fixture("bls_midnight_2p6");
const DEPLOY = fixture("counter-deploy.unproven");
const CALL = fixture("counter-increment.unproven");
/** The v3 prover's module, from the installed package on disk: the bytes the page's bundle serves. */
const V3_MODULE = (): Promise<BufferSource> =>
  Promise.resolve(readFileSync(join(dirname(createRequire(import.meta.url).resolve("@midnightntwrk/zkir-v3")), "midnight_zkir_wasm_bg.wasm")));
const SOURCE = "http://srs.test/";

const unproven = (bytes: Uint8Array) => L.Transaction.deserialize("signature", "pre-proof", "pre-binding", bytes);
const ttlOf = (tx: { intents?: Map<number, { ttl: Date }> | undefined }): Date => [...tx.intents!.values()][0]!.ttl;

/** The counter's key location in the call, as midnight-js names it: `contract:<address>/increment?vk=<hash>`. */
const COUNTER_LOCATION = (() => {
  const call = unproven(CALL).intents!.values().next().value!.actions[0] as L.ContractCall<L.PreProof>;
  const address = call.address;
  return { address, matches: (location: string) => location.startsWith(`contract:${address}/increment?vk=`) };
})();

/** The deploy applied to a blank state at a time before the call's TTL, as a block would: the contract and its keys. */
async function stateWithCounter(at: Date): Promise<L.LedgerState> {
  const blank = L.LedgerState.blank("preprod").postBlockUpdate(at);
  const none: L.ProvingProvider = { check: async () => [], prove: async () => new Uint8Array(), lookupKey: async () => undefined };
  const deploy = (await unproven(DEPLOY).prove(none, L.CostModel.initialCostModel())).bind();
  const loose = new L.WellFormedStrictness();
  loose.enforceBalancing = false;
  const seconds = BigInt(Math.floor(at.getTime() / 1000));
  const [state, result] = blank.apply(deploy.wellFormed(blank, loose, at), new L.TransactionContext(blank, { secondsSinceEpoch: seconds, secondsSinceEpochErr: 0, parentBlockHash: "00".repeat(32), lastBlockTime: seconds - 6n }));
  expect(result.type).toBe("success");
  return state;
}

/**
 * Every check the ledger package makes of a proven call, against a state holding the deployed contract: binding,
 * signatures, limits, the operation and its verifier key. The package is built without the ledger's proof verification,
 * so it does not verify the proof itself: the prover does, against the verifier key it was given, before it answers.
 */
async function verifyCall(proven: Awaited<ReturnType<ReturnType<typeof unproven>["prove"]>>): Promise<void> {
  const bound = proven.bind();
  const at = new Date(ttlOf(bound).getTime() - 10 * 60_000);
  const strict = new L.WellFormedStrictness();
  strict.enforceBalancing = false;
  strict.verifyContractProofs = true;
  strict.verifyNativeProofs = true;
  strict.verifySignatures = true;
  strict.enforceLimits = true;
  bound.wellFormed(await stateWithCounter(at), strict, at);
}

// ── the page's prover, in this process ──────────────────────────────────────────────────────────────────────────

const NO_V2: CircuitRuntime = {
  check: () => Promise.reject(new Error("the threaded prover does not run here")),
  prove: () => Promise.reject(new Error("the threaded prover does not run here")),
  rows: () => {
    throw new Error("the threaded prover does not run here");
  },
  memoryBytes: () => 0,
};

/** The prover's worker as a browser runs it, here: the real message loop and v3 prover, messages cloned both ways. */
function loopbackWorker(): ProverWorker {
  let deliver: ((event: { data: ToProver }) => void) | undefined;
  let terminated = false;
  const worker: ProverWorker = {
    onmessage: null,
    onerror: null,
    postMessage(message, transfer = []) {
      const data = structuredClone(message, { transfer });
      queueMicrotask(() => deliver?.({ data }));
    },
    terminate() {
      terminated = true;
    },
  };
  serveProver(
    {
      postMessage: (message) => {
        const data = structuredClone(message);
        queueMicrotask(() => {
          if (!terminated) worker.onmessage?.({ data } as MessageEvent<FromProver>);
        });
      },
      addEventListener: (_type, listener) => (deliver = listener),
    },
    { start: async () => NO_V2, v3: () => loadZkirV3(V3_MODULE), now: () => performance.now() },
  );
  return worker;
}

/** A material store whose source serves the parameters for 2^6 rows; every address asked is recorded. */
function materialStore(): { store: MaterialStore; asked: string[] } {
  const asked: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return String(input) === `${SOURCE}bls_midnight_2p6` ? new Response(PARAMS_6.slice(), { status: 200 }) : new Response("", { status: 404 });
  }) as typeof fetch;
  const store = new MaterialStore(new MemoryStorage(), fetcher);
  store.source = SOURCE;
  return { store, asked };
}

const realPageProver = () => {
  const { store, asked } = materialStore();
  const prover = new ThreadedProver({ material: store, makeWorker: loopbackWorker, now: () => performance.now(), maxThreads: 2, testTransactions: async () => [] });
  return { prover, asked, store };
};

// ── the connector page over a worker that proves with a real `CircuitProver` ────────────────────────────────────

const view = { walletId: "w", network: "preprod", addresses: { shielded: "", unshielded: null, dust: null } };
const STATE = { view, synced: true, reports: [] } as unknown as State;
const CONFIG: Config = {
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

/** The wallet's worker for the circuit requests: the real `CircuitProver`, the rest answered as an open wallet. */
class CircuitWorker implements WalletWorker {
  readonly requests: Request[] = [];
  constructor(readonly circuits: CircuitProver) {}
  async ask(request: Request, transfer: Transferable[] = []): Promise<Answer> {
    // Delivered as a browser does: cloned, transferred buffers detached on the sender's side.
    const r = structuredClone(request, { transfer });
    this.requests.push(r);
    switch (r.method) {
      case "circuit-material":
        this.circuits.give(r.key, r.location, r.call, r.bytes);
        return {};
      case "circuit-check":
        return { checked: await this.circuits.check(r, r.settings) };
      case "circuit-prove":
        return { proof: (await this.circuits.prove(r, r.settings)).proof };
      case "circuit-forget":
        this.circuits.forget();
        return {};
      default:
        return { state: STATE };
    }
  }
  stop(): void {}
}

const approveAll: Approvals = { ask: async () => true, clear: () => undefined };

function connected(circuits: CircuitProver, config: Partial<Config> = {}) {
  const joined = pages();
  const worker = new CircuitWorker(circuits);
  const wallet = new WorkerWallet({ start: () => worker, config: () => ({ ...CONFIG, ...config }), askWords: async () => "words" });
  const service = new ConnectorService({ wallet, approvals: approveAll, config: () => ({ server: CONFIG.server, network: "preprod", node: CONFIG.node }) });
  joined.start(connectorMethods(service));
  return { ...joined, worker, service };
}

/** The counter's key material provider, as midnight-js's registry gives it, counting what it is asked. */
function counterKeys(): KeyMaterialProvider & { asked: string[] } {
  const asked: string[] = [];
  const serve = (what: keyof typeof COUNTER) => async (location: string) => {
    asked.push(`${what}`);
    if (!COUNTER_LOCATION.matches(location)) throw new Error(`'${location}' is not a contract key location`);
    return COUNTER[what].slice();
  };
  return { asked, getZKIR: serve("ir"), getProverKey: serve("proverKey"), getVerifierKey: serve("verifierKey") };
}

/** The dApp's provider for the ledger: the wallet's check and prove, its own lookup, as midnight-js 5.0.1 builds it. */
const dappProvider = (wallet: ProvingProvider): L.ProvingProvider => ({
  check: (preimage, location) => wallet.check(preimage, location),
  prove: (preimage, location, overwriteBindingInput) => wallet.prove(preimage, location, overwriteBindingInput),
  lookupKey: async (location) => (COUNTER_LOCATION.matches(location) ? COUNTER : undefined),
});

// ── the tests ───────────────────────────────────────────────────────────────────────────────────────────────────

describe("a real proof of a contract circuit", () => {
  it("proves the counter's increment in the page's prover through the bridge, and the ledger verifies it against the deployed key", async () => {
    const page = realPageProver();
    const records: ProofRecord[] = [];
    const circuits = new CircuitProver({ page: () => page.prover, server: { check: vi.fn(), prove: vi.fn() } as unknown as ServerProver, now: () => performance.now(), log: (r) => records.push(r) });
    const { api, worker } = connected(circuits);
    const wallet = await api.connect("preprod");
    const keys = counterKeys();
    const provider = await wallet.getProvingProvider(keys);

    const proven = await unproven(CALL).prove(dappProvider(provider), L.CostModel.initialCostModel());
    await verifyCall(proven);

    // The ZKIR at the check, the two keys at the proof: each piece asked of the page once.
    expect(keys.asked.sort()).toEqual(["ir", "proverKey", "verifierKey"]);
    expect(worker.requests.filter((r) => r.method === "circuit-material").length).toBe(3);
    // The parameters for its 2^6 rows were fetched once from the material's source, checked and kept.
    expect(page.asked).toEqual([`${SOURCE}bls_midnight_2p6`]);
    expect(PARAMETERS[6]!.bytes).toBe(PARAMS_6.length);
    expect(records).toEqual([expect.objectContaining({ path: "page", fallback: null, rows: 6, location: expect.stringMatching(/^contract:/) })]);
    expect(records[0]!.heapBytes).toBeGreaterThan(0);

    // The second call asked the page for nothing more.
    await unproven(CALL).prove(dappProvider(provider), L.CostModel.initialCostModel());
    expect(keys.asked.length).toBe(3);
  });

  it("refuses a proof that does not verify against the verifier key the dApp gave, in the prover's words", async () => {
    const page = realPageProver();
    const circuits = new CircuitProver({ page: () => page.prover, server: {} as ServerProver, now: () => performance.now() });
    const { api } = connected(circuits);
    const keys = { ...counterKeys(), getVerifierKey: async () => fixture("decrement.verifier") };
    const provider = await (await api.connect("preprod")).getProvingProvider(keys);
    const failed = await unproven(CALL)
      .prove(dappProvider(provider), L.CostModel.initialCostModel())
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    // The ledger wraps what the dApp's provider threw; the wallet's reason is in it.
    expect((failed as Error).message).toMatch(/the page's prover cannot prove contract:.*\/increment\?vk=e5e72349.*: the page's prover failed: Error: Invalid proof; no proof server is set in Config/);
  });

  it("answers a check with one entry per transcript operation", async () => {
    const page = realPageProver();
    const circuits = new CircuitProver({ page: () => page.prover, server: {} as ServerProver, now: () => 0 });
    let preimage: Uint8Array | undefined;
    let location = "";
    // The preimage of the call's one proof, as the ledger hands it to a prover.
    await unproven(CALL)
      .prove(
        {
          check: async (p, l) => {
            preimage = p;
            location = l;
            return [undefined, undefined, undefined];
          },
          prove: async () => {
            throw new Error("stop");
          },
          lookupKey: async () => COUNTER,
        },
        L.CostModel.initialCostModel(),
      )
      .catch(() => undefined);
    circuits.give("k", location, "getZKIR", COUNTER.ir);
    const checked = await circuits.check({ key: "k", location, preimage: preimage! }, { choice: "page", server: "", pageRows: 17 });
    // `increment`'s transcript: idxp, addi, insc.
    expect(checked).toEqual([undefined, undefined, undefined]);
  });
});

const PROOF_SERVER = process.env.UMBRA_TEST_PROOF_SERVER;

describe.skipIf(PROOF_SERVER === undefined)("a stock proof server, with the dApp's key material sent", () => {
  it("proves the counter's increment, which it does not hold, and the ledger verifies it", async () => {
    const records: ProofRecord[] = [];
    const circuits = new CircuitProver({ page: () => undefined, server: serverProver(L, fetch, () => performance.now()), now: () => performance.now(), log: (r) => records.push(r) });
    const { api } = connected(circuits, { proving: "server", prover: PROOF_SERVER! });
    const provider = await (await api.connect("preprod")).getProvingProvider(counterKeys());
    const proven = await unproven(CALL).prove(dappProvider(provider), L.CostModel.initialCostModel());
    await verifyCall(proven);
    expect(records).toEqual([expect.objectContaining({ path: "server", fallback: null, heapBytes: null })]);
  });
});

// ── the choice of prover ────────────────────────────────────────────────────────────────────────────────────────

const LOCATION = "contract:aa/increment?vk=bb";
const SERVER = "http://127.0.0.1:10630";

/** A page prover that answers as told, and records what it was asked. */
function fakePage(options: { unavailable?: string; rows?: number; fail?: Error } = {}) {
  const asked: string[] = [];
  const page = {
    unavailable: options.unavailable,
    rows: vi.fn(async () => {
      asked.push("rows");
      return options.rows ?? 6;
    }),
    checkCircuit: vi.fn(async () => {
      asked.push("check");
      if (options.fail !== undefined) throw options.fail;
      return [1n, undefined];
    }),
    proveCircuit: vi.fn(async (_p: Uint8Array, _l: string, obi: bigint | undefined) => {
      asked.push(`prove ${String(obi)}`);
      if (options.fail !== undefined) throw options.fail;
      return { proof: Uint8Array.of(1), memoryBytes: 4096 };
    }),
  };
  return { page, asked };
}

function fakeServer() {
  const asked: { call: string; base: string; ir?: Uint8Array | undefined; keys?: L.ProvingKeyMaterial | undefined }[] = [];
  const server: ServerProver = {
    check: async (base, _p, _l, ir) => {
      asked.push({ call: "check", base, ir });
      return [2n];
    },
    prove: async (base, _p, _l, _o, keys) => {
      asked.push({ call: "prove", base, keys });
      return Uint8Array.of(2);
    },
  };
  return { server, asked };
}

describe("where a circuit is proved", () => {
  const settings = (change: Partial<CircuitSettings> = {}): CircuitSettings => ({ choice: "page", server: SERVER, pageRows: 17, ...change });
  const setup = (page: ReturnType<typeof fakePage>["page"] | undefined) => {
    const server = fakeServer();
    const records: ProofRecord[] = [];
    const circuits = new CircuitProver({ page: () => page as never, server: server.server, now: () => 0, log: (r) => records.push(r) });
    circuits.give("k", LOCATION, "getZKIR", Uint8Array.of(9));
    circuits.give("k", LOCATION, "getProverKey", Uint8Array.of(8));
    circuits.give("k", LOCATION, "getVerifierKey", Uint8Array.of(7));
    return { circuits, server, records };
  };
  const request = { key: "k", location: LOCATION, preimage: Uint8Array.of(0), overwriteBindingInput: 5n };

  const table: readonly { name: string; page: Parameters<typeof fakePage>[0] | "none"; settings: Partial<CircuitSettings>; path: "page" | "server" | RegExp; fallback?: RegExp }[] = [
    { name: "isolated, within the limit", page: {}, settings: {}, path: "page" },
    { name: "isolated, within the limit, no server", page: {}, settings: { server: "" }, path: "page" },
    { name: "Config chooses the server", page: {}, settings: { choice: "server" }, path: "server" },
    { name: "not isolated, a server set", page: { unavailable: "this page is not cross-origin isolated: serve it with Cross-Origin-Opener-Policy …" }, settings: {}, path: "server", fallback: /not cross-origin isolated/ },
    { name: "no prover of its own, a server set", page: "none", settings: {}, path: "server", fallback: /no prover of its own/ },
    { name: "above the limit, a server set", page: { rows: 17 }, settings: { pageRows: 16 }, path: "server", fallback: /2\^17 rows, above the page prover's limit of 2\^16/ },
    { name: "the page's prover fails, a server set", page: { fail: new Error("RuntimeError: unreachable") }, settings: {}, path: "server", fallback: /failed: RuntimeError: unreachable/ },
    { name: "not isolated, no server", page: { unavailable: "this page is not cross-origin isolated: serve it with the headers Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp" }, settings: { server: "" }, path: /cannot prove .*Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp; no proof server is set/ },
    { name: "above the limit, no server", page: { rows: 17 }, settings: { pageRows: 15, server: "" }, path: /above the page prover's limit of 2\^15; no proof server/ },
    { name: "the page's prover fails, no server", page: { fail: new Error("out of memory") }, settings: { server: "" }, path: /failed: out of memory; no proof server/ },
    { name: "Config chooses the server, none set", page: {}, settings: { choice: "server", server: "" }, path: /Config chooses a proof server, and none is set/ },
  ];

  for (const row of table) {
    it(row.name, async () => {
      const fake = row.page === "none" ? undefined : fakePage(row.page);
      const { circuits, server, records } = setup(fake?.page);
      const proving = circuits.prove(request, settings(row.settings));
      if (row.path instanceof RegExp) {
        await expect(proving).rejects.toMatchObject({ code: "InternalError", message: expect.stringMatching(row.path) });
        expect(server.asked).toEqual([]);
        return;
      }
      const { proof, record } = await proving;
      expect(record.path).toBe(row.path);
      expect([...proof]).toEqual(row.path === "page" ? [1] : [2]);
      expect(records).toEqual([record]);
      if (row.fallback === undefined) expect(record.fallback).toBeNull();
      else expect(record.fallback).toMatch(row.fallback);
      if (row.path === "server") {
        // The dApp's three files go to the server with the proof.
        expect(server.asked).toEqual([{ call: "prove", base: SERVER, keys: { ir: Uint8Array.of(9), proverKey: Uint8Array.of(8), verifierKey: Uint8Array.of(7) } }]);
        expect(record.heapBytes).toBeNull();
      } else {
        expect(fake!.asked).toEqual(["rows", "prove 5"]);
        expect(record).toMatchObject({ rows: 6, heapBytes: 4096 });
      }
    });
  }

  it("sends only the ZKIR with a check, and falls back for a check as for a proof", async () => {
    const { circuits, server } = setup(fakePage({ unavailable: "not isolated" }).page);
    expect(await circuits.check(request, settings())).toEqual([2n]);
    expect(server.asked).toEqual([{ call: "check", base: SERVER, ir: Uint8Array.of(9) }]);
  });

  it("reads a circuit's rows once per proving provider and location", async () => {
    const fake = fakePage();
    const { circuits } = setup(fake.page);
    await circuits.prove(request, settings());
    await circuits.prove(request, settings());
    expect(fake.asked).toEqual(["rows", "prove 5", "prove 5"]);
  });

  it("does not fall back from a proof that was stopped", async () => {
    const { circuits, server } = setup(fakePage({ fail: new ProofStopped("the wallet was logged out") }).page);
    await expect(circuits.prove(request, settings())).rejects.toThrow(/was stopped: the wallet was logged out/);
    expect(server.asked).toEqual([]);
  });

  it("proves the wallet's own key locations from its own material, sends the server no key material for them, and takes none from a dApp", async () => {
    const fake = fakePage();
    const { circuits, server } = setup(fake.page);
    expect(() => circuits.give("k", "midnight/zswap/spend", "getProverKey", Uint8Array.of(1))).toThrow(/wallet's own circuits/);
    await circuits.prove({ ...request, location: "midnight/zswap/spend" }, settings());
    expect(fake.page.proveCircuit).toHaveBeenCalledWith(request.preimage, "midnight/zswap/spend", 5n, undefined);
    expect(fake.asked).toEqual(["prove 5"]);
    await circuits.prove({ ...request, location: "midnight/dust/spend" }, settings({ choice: "server" }));
    expect(server.asked).toEqual([{ call: "prove", base: SERVER, keys: undefined }]);
  });

  it("names what it lacks of a dApp's key material, and holds nothing after forget", async () => {
    const { circuits } = setup(fakePage().page);
    await expect(circuits.prove({ ...request, location: "contract:cc/mint?vk=dd" }, settings())).rejects.toThrow("the wallet holds no ZKIR, prover key, verifier key of contract:cc/mint?vk=dd");
    circuits.forget();
    await expect(circuits.check(request, settings())).rejects.toThrow(`the wallet holds no ZKIR of ${LOCATION}`);
  });
});

describe("the page's prover and its memory", () => {
  it("ends its worker after a proof whose memory passed the release mark, and starts a new one for the next", async () => {
    const workers: { got: ToProver[]; terminated: boolean }[] = [];
    const { store } = materialStore();
    const prover = new ThreadedProver({
      material: store,
      maxThreads: 2,
      now: () => 0,
      testTransactions: async () => [],
      releaseBytes: 1000,
      makeWorker: () => {
        const record = { got: [] as ToProver[], terminated: false };
        workers.push(record);
        const worker: ProverWorker = {
          onmessage: null,
          onerror: null,
          postMessage: (message) => {
            record.got.push(message);
            const say = (data: FromProver) => queueMicrotask(() => worker.onmessage?.({ data } as MessageEvent<FromProver>));
            if (message.type === "init") say({ type: "ready", threads: 2, startMs: 0 });
            if (message.type === "prove") say({ type: "done", id: message.id, result: Uint8Array.of(1), memoryBytes: record === workers[0] ? 5000 : 500 });
          },
          terminate: () => (record.terminated = true),
        };
        queueMicrotask(() => worker.onmessage?.({ data: { type: "loaded" } } as MessageEvent<FromProver>));
        return worker;
      },
    });
    const circuit = { ir: Uint8Array.of(1), proverKey: Uint8Array.of(2), verifierKey: Uint8Array.of(3) };
    expect(await prover.proveCircuit(Uint8Array.of(0), LOCATION, undefined, circuit)).toEqual({ proof: Uint8Array.of(1), memoryBytes: 5000 });
    expect(workers[0]!.terminated).toBe(true);
    expect((workers[0]!.got.find((m) => m.type === "prove") as Extract<ToProver, { type: "prove" }>).circuit).toEqual(circuit);
    await prover.proveCircuit(Uint8Array.of(0), LOCATION, undefined, circuit);
    expect(workers).toHaveLength(2);
    expect(workers[1]!.terminated).toBe(false);
  });
});
