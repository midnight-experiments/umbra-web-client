import { describe, expect, it } from "vitest";

import type { SocketLike } from "../src/platform/types.js";
import { ADDRESS_BOOK, addressBookEntries } from "../src/send/address-book.js";
import { amountTyped, parseUnits } from "../src/send/amount.js";
import { expiredReason, withNode, WouldRefuse } from "../src/send/node.js";
import { keptText, outcomeText } from "../src/send/outcome.js";
import { failureText, stillGood, TransferCancelled, TransferFailure, type TransferStep } from "../src/send/transfer.js";
import type { SentTransfer } from "../src/wallet.js";

/** A node's socket: it opens when told to, answers each call with `answer(method)` (undefined: no answer), and counts its closings. */
class NodeSocket implements SocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  closed = 0;
  constructor(readonly answer: (method: string) => unknown = () => undefined) {}
  send(data: string): void {
    this.sent.push(data);
    const call = JSON.parse(data) as { id: number; method: string };
    const result = this.answer(call.method);
    if (result !== undefined) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: call.id, result }) }));
  }
  close(): void {
    this.closed += 1;
    queueMicrotask(() => this.onclose?.({}));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const opening = (socket: NodeSocket) => (): SocketLike => {
  queueMicrotask(() => socket.onopen?.({}));
  return socket;
};

describe("a node that does not answer", () => {
  it("fails the step after its time, with the node's address, and closes the connection", async () => {
    const socket = new NodeSocket();
    const started = Date.now();
    await expect(withNode(opening(socket), "ws://node.example:9944", (node) => node.call("chain_getBlockHash", [0]), 60)).rejects.toThrow("the node at ws://node.example:9944 did not answer in 0.06 s");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(socket.sent).toHaveLength(1);
    expect(socket.closed).toBeGreaterThan(0);
  });

  it("counts the opening of the connection in that time", async () => {
    const socket = new NodeSocket();
    // A socket that never opens.
    await expect(withNode(() => socket, "ws://node.example:9944", () => Promise.resolve("never"), 40)).rejects.toThrow("did not answer in 0.04 s");
    expect(socket.closed).toBeGreaterThan(0);
  });

  it("gives the answer of a node that does answer, and closes the connection after it", async () => {
    const socket = new NodeSocket(() => "0xabc");
    await expect(withNode(opening(socket), "ws://node.example:9944", (node) => node.call<string>("chain_getBlockHash", [0]), 200)).resolves.toBe("0xabc");
    expect(socket.closed).toBe(1);
    // The time is not left running: nothing is thrown after the answer.
    await sleep(250);
  });

  it("stops the time at a submission's first status: the node then takes as long as it takes", async () => {
    const socket = new NodeSocket();
    const result = await withNode(
      opening(socket),
      "ws://node.example:9944",
      async (_node, answered) => {
        await sleep(20);
        answered();
        // Longer than the time given.
        await sleep(120);
        return "finalized";
      },
      60,
    );
    expect(result).toBe("finalized");
  });
});

describe("a verdict that names a state the chain has moved past", () => {
  it("gives the reason for the four codes, and none for a refusal of the transfer itself", () => {
    expect(expiredReason("invalid: Custom 241")).toBe("the Zswap root its coins' paths lead to is not one the chain still takes");
    expect(expiredReason("invalid: Custom 171")).toBe("its Dust spend is outside the time the chain takes it");
    expect(expiredReason("invalid: Custom 242")).toBe("its intent's time to live has passed");
    expect(expiredReason("invalid: Custom 228")).toBe("its intent's time to live has passed");
    expect(expiredReason("invalid: Custom 170")).toBeUndefined();
    expect(expiredReason("invalid: BadProof")).toBeUndefined();
    expect(expiredReason("unknown: Custom 241")).toBeUndefined();
  });

  it("says whether the chain still takes a Dust spend", () => {
    const goodUntil = "2026-12-02T12:00:00.000Z";
    expect(stillGood(goodUntil, Date.parse(goodUntil) - 1)).toBe(true);
    expect(stillGood(goodUntil, Date.parse(goodUntil) + 1)).toBe(false);
  });
});

describe("what is said of a transfer that ended before its submission", () => {
  const steps = (failed: string): TransferStep[] => [
    { step: "Coins and paths", state: "done", ms: 3, note: "" },
    { step: failed, state: "failed", ms: 5, note: "" },
  ];

  it("names the step that failed, and what was not done", () => {
    const error = new Error("the proof server is unreachable");
    expect(failureText(steps("Sync"), new Error("HTTP 503"))).toBe("The sync before the transfer failed: HTTP 503. Nothing was submitted.");
    expect(failureText(steps("Fee in Dust"), new Error("no Dust coin can pay"))).toBe("The transfer could not be built: no Dust coin can pay. Nothing was submitted.");
    expect(failureText(steps("Root against the node"), new Error("the node at ws://n did not answer in 20 s"))).toBe(
      "The root could not be checked against the node: the node at ws://n did not answer in 20 s. Nothing was proved or submitted.",
    );
    expect(failureText(steps("Proofs"), error)).toBe("The proof failed: the proof server is unreachable. Nothing was submitted, and no coin is marked spent.");
    expect(failureText(steps("Node's verdict"), new Error("closed"))).toBe("The node's verdict could not be read: closed. Nothing was submitted.");
  });

  it("says a verdict, a cancel and a text already whole as they are", () => {
    expect(failureText(steps("Node's verdict"), new WouldRefuse("invalid: Custom 170"))).toBe(
      "The node would refuse the transaction (invalid: Custom 170). Nothing was submitted, and no coin is marked spent.",
    );
    expect(failureText([], new TransferCancelled())).toBe("Cancelled: nothing was submitted, and no coin is marked spent.");
    expect(failureText(steps("Proofs"), new TransferFailure("The root expired again (x) after 3 builds: nothing was submitted. Try again later."))).toBe(
      "The root expired again (x) after 3 builds: nothing was submitted. Try again later.",
    );
  });
});

describe("the outcome of a submission", () => {
  const record = (over: Partial<SentTransfer>): SentTransfer => ({ hash: "aa", at: "2026-12-02T12:00:00.000Z", type: "00", amount: "1", to: "mn_shield-addr_preprod1x", fee: "1", goodUntil: "2026-12-02T15:00:00.000Z", status: "unknown", ...over });
  const block = { hash: "bb", height: 3675800 };

  it("says how far the transaction got and what that means for its coins", () => {
    expect(outcomeText(record({ status: "finalized", finalized: block, inBlock: block }))).toBe("Accepted: finalized in block 3,675,800. Its coins show as sent until a sync sees them spent.");
    expect(outcomeText(record({ status: "in block", inBlock: block }))).toBe("Accepted: in block 3,675,800, not finalized within 3 minutes. Its coins show as sent until a sync sees them spent.");
    expect(outcomeText(record({ status: "submitted" }))).toBe("Submitted: the node took it; no block yet.");
    expect(outcomeText(record({ status: "submitted", error: "the connection to the node closed" }))).toBe(
      "The node took the transaction, then stopped answering: the connection to the node closed. Its coins stay marked as sent until a sync sees them spent, or until the chain can no longer take it.",
    );
    expect(outcomeText(record({ status: "refused", error: "author_submitAndWatchExtrinsic: Invalid Transaction" }))).toBe(
      "The node refused the transaction: author_submitAndWatchExtrinsic: Invalid Transaction. No coin is marked spent.",
    );
    expect(outcomeText(record({ status: "unknown", error: "the node at ws://n did not answer in 20 s" }))).toBe(
      "The node did not answer the submission: the node at ws://n did not answer in 20 s. It may or may not reach the chain; its coins are not marked, and the record says so.",
    );
  });

  it("says where the record is kept, with its state and height", () => {
    expect(keptText(record({ status: "finalized", finalized: block }))).toBe("Kept in Details, Transfers sent: finalized, height 3,675,800.");
    expect(keptText(record({ status: "unknown" }))).toBe("Kept in Details, Transfers sent: no answer.");
  });
});

describe("an amount as typed", () => {
  it("reads one dot or one comma as the decimal separator", () => {
    expect(parseUnits("1.5", 6)).toBe(1_500_000n);
    expect(parseUnits("1,5", 6)).toBe(1_500_000n);
    expect(parseUnits(" 12 ", 6)).toBe(12_000_000n);
    // No separator of thousands is read: the field shows this as 1.000.
    expect(parseUnits("1,000", 6)).toBe(1_000_000n);
  });

  it("refuses more than one separator, a separator with no digit on a side, and too many decimals", () => {
    for (const text of ["1,000.5", "1.000,5", "1,,5", "1 000", ",5", "1,", ".5", "1.", "", "abc"]) expect(parseUnits(text, 6), text).toBeUndefined();
    expect(parseUnits("1.1234567", 6)).toBeUndefined();
    expect(parseUnits("1.5", 0)).toBeUndefined();
  });

  it("shows a comma as a dot", () => {
    expect(amountTyped("1,5")).toBe("1.5");
    expect(amountTyped("1.5")).toBe("1.5");
  });
});

describe("the address book", () => {
  const [alice, bob, charlie] = ADDRESS_BOOK;

  it("offers a Preprod wallet the three entries in order", () => {
    expect(addressBookEntries("mn_shield-addr_preprod1other", "preprod").map((e) => e.name)).toEqual(["Wallet Alice", "Wallet Bob", "Wallet Charlie"]);
    expect(new Set(ADDRESS_BOOK.map((e) => e.address)).size).toBe(3);
  });

  it("leaves out the wallet's own address", () => {
    expect(addressBookEntries(bob!.address, "preprod")).toEqual([alice, charlie]);
  });

  it("offers a wallet of another network none", () => {
    expect(addressBookEntries("mn_shield-addr1other", "mainnet")).toEqual([]);
    expect(addressBookEntries("mn_shield-addr_preview1other", "preview")).toEqual([]);
  });
});
