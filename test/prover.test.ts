import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { collectMaterial, fileOfProblem, STATIC_BYTES, STATIC_FILES } from "../src/prove/material-collect.js";
import { MATERIAL_BYTES, MATERIAL_FILES, MAX_ROWS, type MaterialFile, MaterialStore, materialUrl, PARAMETERS } from "../src/prove/material.js";
import { ProofStopped, type ProverWorker, ThreadedProver } from "../src/prove/page-prover.js";
import type { FromProver, ToProver } from "../src/prove/prover-worker.js";
import type { ProofCall } from "../src/send/prove.js";
import { MemoryStorage } from "../src/storage/storage.js";
import { estimateProofs } from "../src/wallet.js";

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const filled = (length: number, byte: number): Uint8Array => new Uint8Array(length).fill(byte);

/** Three small files in place of the ledger's twelve, and a source that serves them. */
const CONTENT: Readonly<Record<string, Uint8Array>> = { "a/1.prover": filled(5000, 1), "a/1.verifier": filled(300, 2), bls_2p3: filled(1200, 3) };
const FILES: readonly MaterialFile[] = Object.entries(CONTENT).map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha256(bytes) }));
const SOURCE = "http://source.test/material/";

/** A source: each file as `served` gives it (by default its content), in two pieces; every address asked is recorded. */
function source(served: (path: string) => Uint8Array | number | undefined = (path) => CONTENT[path]): { fetch: typeof fetch; asked: string[] } {
  const asked: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const body = served(url.slice(SOURCE.length));
    if (body === undefined) return new Response("not found", { status: 404 });
    if (typeof body === "number") return new Response("", { status: body });
    const half = Math.floor(body.length / 2);
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body.slice(0, half));
          controller.enqueue(body.slice(half));
          controller.close();
        },
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  return { fetch: fetcher, asked };
}

describe("the proving material", () => {
  it("lists the ledger's twelve files, 29,947,618 bytes", () => {
    expect(MATERIAL_FILES).toHaveLength(12);
    expect(MATERIAL_BYTES).toBe(29_947_618);
    expect(new Set(MATERIAL_FILES.map((f) => f.path)).size).toBe(12);
    for (const file of MATERIAL_FILES) expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(materialUrl("http://127.0.0.1:10572/srs/", "zswap/10/spend.prover")).toBe("http://127.0.0.1:10572/srs/zswap/10/spend.prover");
    expect(materialUrl(" https://srs.midnight.network ", "bls_midnight_2p13")).toBe("https://srs.midnight.network/bls_midnight_2p13");
  });

  it("lists the parameters for 2^0 to 2^17 rows with the ledger's hashes, the transfer's three among them", () => {
    expect(MAX_ROWS).toBe(17);
    expect(PARAMETERS.map((f) => f.path)).toEqual(Array.from({ length: 18 }, (_, k) => `bls_midnight_2p${k}`));
    for (const [k, file] of PARAMETERS.entries()) expect(file.bytes, file.path).toBe(192 * 2 ** k + 388);
    for (const k of [13, 14, 15]) expect(MATERIAL_FILES).toContainEqual(PARAMETERS[k]);
    expect(PARAMETERS[17]).toEqual({ path: "bls_midnight_2p17", bytes: 25_166_212, sha256: "4a9ef6c7c0619aab74eede44b13e753e3ba54508a02dd3b7106a949aabb73b74" });
  });

  it("fetches a file a prover asks for and the store lacks from its source, once, checked and kept; without a source it fails", async () => {
    const extra = filled(900, 5);
    const onDemand: MaterialFile[] = [{ path: "bls_9", bytes: 900, sha256: sha256(extra) }];
    const { fetch: fetcher, asked } = source((path) => (path === "bls_9" ? extra : CONTENT[path]));
    const storage = new MemoryStorage();
    const store = new MaterialStore(storage, fetcher, FILES, onDemand);
    await expect(store.read("bls_9")).rejects.toThrow(/not held/);
    store.source = SOURCE;
    const [one, two] = await Promise.all([store.read("bls_9"), store.read("bls_9")]);
    expect(one).toEqual(extra);
    expect(two).toEqual(extra);
    expect(asked).toEqual(["http://source.test/material/bls_9"]);
    expect(await store.read("bls_9")).toEqual(extra);
    expect(asked).toHaveLength(1);
    // On-demand files are not the transfer's material: the status counts the transfer's files only.
    expect((await store.refresh()).files).toBe(0);
    // A file of another hash is refused and not kept.
    const bad = new MaterialStore(new MemoryStorage(), source(() => filled(900, 6)).fetch, FILES, onDemand);
    bad.source = SOURCE;
    await expect(bad.read("bls_9")).rejects.toThrow(/hashes to/);
  });

  it("downloads every file, checks it, keeps it with its source, and tells of its progress", async () => {
    const { fetch: fetcher, asked } = source();
    const store = new MaterialStore(new MemoryStorage(), fetcher, FILES);
    expect((await store.refresh()).files).toBe(0);
    const seen: number[] = [];
    const status = await store.download(SOURCE, (s) => s.downloading !== null && seen.push(s.downloading.done));
    expect(status).toMatchObject({ files: 3, bytes: 6500, source: SOURCE, downloading: null, problem: "" });
    expect(store.complete).toBe(true);
    expect(asked).toEqual(FILES.map((f) => `http://source.test/material/${f.path}`));
    expect(seen.at(-1)).toBe(6500);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
    expect(await store.read("a/1.verifier")).toEqual(CONTENT["a/1.verifier"]);
    // A second download asks for nothing: every file is held.
    asked.length = 0;
    await store.download(SOURCE);
    expect(asked).toEqual([]);
  });

  it("names a file the source lacks, keeps the ones before it, and fetches only what is missing next", async () => {
    const lacking = source((path) => (path === "a/1.verifier" ? undefined : CONTENT[path]));
    const storage = new MemoryStorage();
    const store = new MaterialStore(storage, lacking.fetch, FILES);
    const status = await store.download(SOURCE);
    expect(status.files).toBe(1);
    expect(status.problem).toContain("a/1.verifier");
    expect(status.problem).toContain("404");
    expect(store.complete).toBe(false);
    await expect(store.read("a/1.verifier")).rejects.toThrow(/not held/);
    const whole = source();
    const again = new MaterialStore(storage, whole.fetch, FILES);
    expect((await again.download(SOURCE)).files).toBe(3);
    expect(whole.asked).toEqual(["http://source.test/material/a/1.verifier", "http://source.test/material/bls_2p3"]);
  });

  it("keeps nothing of a file cut short, too long, or of another hash", async () => {
    const cases: readonly [string, Uint8Array, RegExp][] = [
      ["short", CONTENT["a/1.prover"]!.slice(0, 4000), /4000 bytes, not 5000/],
      ["long", filled(5001, 1), /longer than its 5000 bytes/],
      ["another hash", filled(5000, 9), /hashes to/],
    ];
    for (const [name, body, problem] of cases) {
      const storage = new MemoryStorage();
      const store = new MaterialStore(storage, source((path) => (path === "a/1.prover" ? body : CONTENT[path])).fetch, FILES);
      const status = await store.download(SOURCE);
      expect(status.problem, name).toMatch(problem);
      expect(status.problem, name).toContain("a/1.prover");
      expect(status.files, name).toBe(0);
      expect(await storage.keys("material/file/"), name).toEqual([]);
    }
  });

  it("checks a file again when a prover reads it, and deletes one that no longer matches", async () => {
    const storage = new MemoryStorage();
    const store = new MaterialStore(storage, source().fetch, FILES);
    await store.download(SOURCE);
    await storage.set("material/file/bls_2p3", filled(1200, 4));
    await expect(store.read("bls_2p3")).rejects.toThrow(/no longer matched/);
    expect(store.status.files).toBe(2);
    expect(await storage.get("material/file/bls_2p3")).toBeUndefined();
    await expect(store.read("unknown")).rejects.toThrow(/not a file of the proving material/);
    // Delete drops every file and where it came from.
    expect(await store.delete()).toMatchObject({ files: 0, bytes: 0, source: null });
    expect(await storage.keys("material/")).toEqual([]);
  });
});

/** A prover's worker that answers as told: every message it is sent is recorded, and `say` speaks for it. */
class FakeWorker implements ProverWorker {
  onmessage: ((event: MessageEvent<FromProver>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly got: ToProver[] = [];
  terminated = false;
  constructor(readonly onGot: (worker: FakeWorker, message: ToProver) => void) {
    queueMicrotask(() => this.say({ type: "loaded" }));
  }
  say(message: FromProver): void {
    if (!this.terminated) this.onmessage?.({ data: message } as MessageEvent<FromProver>);
  }
  postMessage(message: ToProver): void {
    this.got.push(message);
    this.onGot(this, message);
  }
  terminate(): void {
    this.terminated = true;
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A prover over fake workers that start at once and prove when the test says so. */
async function prover(behave: (worker: FakeWorker, message: ToProver) => void = () => undefined): Promise<{ prover: ThreadedProver; workers: FakeWorker[] }> {
  const store = new MaterialStore(new MemoryStorage(), source().fetch, FILES);
  await store.download(SOURCE);
  const workers: FakeWorker[] = [];
  const made = new ThreadedProver({
    material: store,
    makeWorker: () => {
      const worker = new FakeWorker((w, message) => {
        if (message.type === "init") queueMicrotask(() => w.say({ type: "ready", threads: message.threads, startMs: 1 }));
        behave(w, message);
      });
      workers.push(worker);
      return worker;
    },
    now: () => performance.now(),
    maxThreads: 4,
    testTransactions: async () => [],
  });
  return { prover: made, workers };
}

const proofOf = (id: number): FromProver => ({ type: "done", id, result: Uint8Array.of(id), memoryBytes: 1000 * id });

describe("the prover in the page", () => {
  it("starts its worker at the first proof and proves one at a time, in the order asked", async () => {
    const { prover: p, workers } = await prover();
    const calls: ProofCall[] = [];
    const progress: string[] = [];
    const provider = p.provider(calls, (made, asked) => progress.push(`${made}/${asked}`));
    expect(workers).toHaveLength(0);
    const first = provider.prove(Uint8Array.of(1, 2, 3), "midnight/zswap/spend");
    const second = provider.prove(Uint8Array.of(4), "midnight/zswap/output", 7n);
    await tick();
    const worker = workers[0]!;
    // The pool's size, then what the worker held is dropped, then the first proof alone.
    expect(worker.got.map((m) => m.type)).toEqual(["init", "forget", "prove"]);
    expect(worker.got[0]).toEqual({ type: "init", threads: 4 });
    const one = worker.got[2] as Extract<ToProver, { type: "prove" }>;
    worker.say(proofOf(one.id));
    expect(await first).toEqual(Uint8Array.of(one.id));
    await tick();
    const two = worker.got[3] as Extract<ToProver, { type: "prove" }>;
    expect(two).toMatchObject({ type: "prove", keyLocation: "midnight/zswap/output", overwriteBindingInput: 7n });
    worker.say(proofOf(two.id));
    await second;
    expect(calls.map((c) => [c.circuit, c.up, c.down])).toEqual([
      ["midnight/zswap/spend", 3, 1],
      ["midnight/zswap/output", 1, 1],
    ]);
    expect(progress).toEqual(["1/2", "2/2"]);
    expect(p.memoryBytes).toBe(1000 * two.id);
    expect(workers).toHaveLength(1);
    expect(await provider.lookupKey("midnight/zswap/spend")).toBeUndefined();
  });

  it("gives the worker the material's files it asks for, read from the store and checked", async () => {
    const { prover: p, workers } = await prover();
    const proof = p.provider([]).prove(Uint8Array.of(1), "midnight/dust/spend");
    await tick();
    const worker = workers[0]!;
    worker.say({ type: "need", path: "a/1.verifier" });
    worker.say({ type: "need", path: "missing" });
    await tick();
    await tick();
    const given = worker.got.filter((m): m is Extract<ToProver, { type: "file" }> => m.type === "file");
    expect(given.find((m) => m.path === "a/1.verifier")?.bytes).toEqual(CONTENT["a/1.verifier"]);
    expect(given.find((m) => m.path === "missing")?.error).toMatch(/not a file/);
    worker.say(proofOf((worker.got.find((m) => m.type === "prove") as Extract<ToProver, { type: "prove" }>).id));
    await proof;
  });

  it("ends the proof under way with its worker when stopped, and starts a new worker for the next", async () => {
    const { prover: p, workers } = await prover();
    const provider = p.provider([]);
    const first = provider.prove(Uint8Array.of(1), "midnight/zswap/spend");
    const queued = provider.prove(Uint8Array.of(2), "midnight/zswap/output");
    first.catch(() => undefined);
    queued.catch(() => undefined);
    await tick();
    p.stop("the transfer was cancelled");
    await expect(first).rejects.toBeInstanceOf(ProofStopped);
    await expect(first).rejects.toThrow("the transfer was cancelled");
    expect(workers[0]!.terminated).toBe(true);
    // The proof that waited its turn starts on a new worker.
    await tick();
    expect(workers).toHaveLength(2);
    const next = workers[1]!.got.find((m) => m.type === "prove") as Extract<ToProver, { type: "prove" }>;
    workers[1]!.say(proofOf(next.id));
    expect(await queued).toEqual(Uint8Array.of(next.id));
    // Stopping with no proof under way ends the idle worker and fails nothing.
    p.stop();
    expect(workers[1]!.terminated).toBe(true);
  });

  it("fails the proof and drops the worker when the prover reports an error, as a trap for lack of memory", async () => {
    const { prover: p, workers } = await prover();
    const proof = p.provider([]).prove(Uint8Array.of(1), "midnight/zswap/spend");
    proof.catch(() => undefined);
    await tick();
    workers[0]!.say({ type: "error", error: "the prover failed: RuntimeError: unreachable" });
    await expect(proof).rejects.toThrow(/unreachable/);
    expect(workers[0]!.terminated).toBe(true);
    // One proof's own failure leaves the worker in use.
    const { prover: q, workers: others } = await prover((worker, message) => {
      if (message.type === "prove") queueMicrotask(() => worker.say({ type: "failed", id: message.id, error: "Error: bad preimage" }));
    });
    await expect(q.provider([]).prove(Uint8Array.of(1), "midnight/zswap/spend")).rejects.toThrow(/bad preimage/);
    expect(others[0]!.terminated).toBe(false);
  });

  it("starts a worker of the new size once the threads change, and none where the page cannot prove", async () => {
    const { prover: p, workers } = await prover((worker, message) => {
      if (message.type === "prove") queueMicrotask(() => worker.say(proofOf(message.id)));
    });
    await p.provider([]).prove(Uint8Array.of(1), "midnight/dust/spend");
    p.threads = 2;
    await p.provider([]).prove(Uint8Array.of(1), "midnight/dust/spend");
    expect(workers.map((w) => w.got[0])).toEqual([
      { type: "init", threads: 4 },
      { type: "init", threads: 2 },
    ]);
    expect(workers[0]!.terminated).toBe(true);
    const store = new MaterialStore(new MemoryStorage(), source().fetch, FILES);
    const none = new ThreadedProver({ material: store, makeWorker: () => { throw new Error("no worker is made"); }, now: () => 0, maxThreads: 4, unavailable: "this page is not cross-origin isolated", testTransactions: async () => [] });
    await expect(none.provider([]).prove(Uint8Array.of(1), "midnight/dust/spend")).rejects.toThrow(/not cross-origin isolated/);
  });
});

describe("the estimate of a transfer's proofs", () => {
  const last = { circuits: { "midnight/zswap/spend": 24_000, "midnight/zswap/output": 12_500, "midnight/dust/spend": 5_500 }, threads: 8, at: "2026-12-02T21:31:41.000Z" };
  it("adds the last proof of each circuit, as many times as the transfer needs it", () => {
    expect(estimateProofs(last, { "midnight/zswap/spend": 1, "midnight/zswap/output": 2, "midnight/dust/spend": 1 })).toBe(54_500);
    expect(estimateProofs(last, { "midnight/zswap/spend": 3, "midnight/zswap/output": 1, "midnight/dust/spend": 1 })).toBe(90_000);
  });
  it("gives none before a proof of every circuit was made here", () => {
    expect(estimateProofs(null, { "midnight/dust/spend": 1 })).toBeUndefined();
    expect(estimateProofs({ ...last, circuits: { "midnight/dust/spend": 5_500 } }, { "midnight/zswap/spend": 1, "midnight/dust/spend": 1 })).toBeUndefined();
  });
});

describe("the proving material collected for a static build", () => {
  it("keeps the wallet's files and the parameters of every size a dApp's circuit may ask for", () => {
    const paths = STATIC_FILES.map((f) => f.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths.slice(0, MATERIAL_FILES.length)).toEqual(MATERIAL_FILES.map((f) => f.path));
    for (let k = 0; k <= MAX_ROWS; k++) expect(paths).toContain(`bls_midnight_2p${k}`);
    expect(paths.length).toBe(MATERIAL_FILES.length + PARAMETERS.length - 3);
    expect(STATIC_BYTES).toBe(MATERIAL_BYTES + PARAMETERS.reduce((n, f) => n + f.bytes, 0) - [13, 14, 15].reduce((n, k) => n + PARAMETERS[k]!.bytes, 0));
  });

  it("returns every file as the source gives it, checked", async () => {
    const { fetch: fetcher, asked } = source();
    const material = await collectMaterial(fetcher, SOURCE, FILES);
    expect([...material.keys()]).toEqual(FILES.map((f) => f.path));
    for (const file of FILES) expect(sha256(material.get(file.path)!)).toBe(file.sha256);
    expect(asked).toEqual(FILES.map((f) => SOURCE + f.path));
  });

  it("returns nothing when one file fails a check, and names it", async () => {
    const wrong = source((path) => (path === "a/1.verifier" ? filled(300, 9) : CONTENT[path]));
    const failure = await collectMaterial(wrong.fetch, SOURCE, FILES).catch((error: Error) => error.message);
    expect(failure).toMatch(/^a\/1\.verifier from .* hashes to /);
    expect(fileOfProblem(String(failure), FILES)?.path).toBe("a/1.verifier");
    const missing = source((path) => (path === "bls_2p3" ? undefined : CONTENT[path]));
    const absent = await collectMaterial(missing.fetch, SOURCE, FILES).catch((error: Error) => error.message);
    expect(absent).toBe(`bls_2p3: ${SOURCE} answered 404`);
    expect(fileOfProblem(String(absent), FILES)?.path).toBe("bls_2p3");
    expect(fileOfProblem("the download was stopped", FILES)).toBeUndefined();
  });
});
