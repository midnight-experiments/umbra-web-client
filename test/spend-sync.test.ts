/**
 * Decision 8 of spec 00105: before a draft, every coin it uses is synced. A coin or a Dust chain whose paths a sync left
 * for later (more groups than one padded call carries) is synced before the draft, in as many calls as its groups take;
 * a chain whose Night record following changed counts as not synced; the wallet refuses only when what it uses still
 * cannot be synced, and says what and why. Against a stand-in server whose tables answer real records (`PathsWorld`).
 */

import * as L from "@midnightntwrk/ledger-v9";
import { describe, expect, it } from "vitest";

import { toHex } from "../src/lib/bytes.js";
import { LedgerWorld, operation, prove } from "./ledger-world.js";
import { PathsWorld, TOKEN } from "./paths-world.js";

/** A million NIGHT, in stars: Dust for many fees. */
const NIGHT = 10n ** 12n;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A dApp's contract deploy as midnight-js hands it to a wallet: proved, unbound, its fee for the wallet to pay. */
async function dappDeploy(): Promise<Uint8Array> {
  const state = new L.ContractState();
  state.setOperation("increment", operation());
  const intent = L.Intent.new(new Date(Date.now() + 3_600_000)).addDeploy(new L.ContractDeploy(state));
  return (await prove(L.Transaction.fromParts("preprod", undefined, undefined, intent))).serialize();
}

describe("a spend syncs every coin it uses before its draft", () => {
  it("a coin whose group did not fit the Send sync's one call is synced and spent from the first review", async () => {
    // 33 coins, one in each of 33 groups: one call to `paths` carries 32 rows. The coin of group 32 alone holds 500.
    const coins = Array.from({ length: 33 }, (_, g) => ({ position: g * 256 + 5, value: g === 32 ? 1_000n : 1n }));
    const world = await PathsWorld.create({ height: 100, coins, shieldedSize: 33 * 256 + 10, chains: [{ index: 0, position: 0, nightValue: NIGHT, spentTime: null }], dustSize: 4, firstCoins: 2 });
    const { wallet } = await world.wallet();
    try {
      // The Send sync: one call to `paths`, 32 groups read; the coin of group 32 waits for its path.
      expect((await wallet.sync()).error).toBeUndefined();
      expect(world.calls("shielded", "paths").length).toBe(1);
      const big = wallet.shielded.state.coins.find((c) => c.position === 32 * 256 + 5)!;
      expect(big.pathHeight).toBeUndefined();
      expect(wallet.shielded.state.coins.filter((c) => c.pathHeight === 100).length).toBe(32);

      // The review takes it: waiting for its path is no reason to leave it out.
      const request = { type: TOKEN, amount: 500n, to: world.address };
      expect(wallet.planSend(request).inputs.map((i) => i.position)).toEqual([big.position]);

      // The draft syncs it first (step Paths), though the last sync is seconds old, and spends it.
      const from = world.queries.length;
      const steps: string[] = [];
      const review = await wallet.reviewSend(request, (p) => steps.splice(0, steps.length, ...p.steps.map((s) => `${s.step} ${s.state}`)));
      expect(steps.slice(0, 2)).toEqual(["Paths done", "Coins and paths done"]);
      expect(review.inputs.map((i) => i.position)).toEqual([big.position]);
      expect(wallet.shielded.state.coins.find((c) => c.position === big.position)!.pathHeight).toBe(100);
      expect(world.calls("shielded", "paths", from).length).toBe(1);
    } finally {
      wallet.close();
    }
  });

  it("a Dust chain waiting for its paths is synced and can pay", async () => {
    // Two chains whose Night records lie in generation groups 0 and 32, both in table 0 of 32 tables: a call carries one
    // row of each table, so the sync reads the first chain's generation path and leaves the second's for later. The
    // first chain holds too little Dust for a fee.
    const chains = [
      { index: 0, position: 0, nightValue: 1_000n, spentTime: null },
      { index: 8192, position: 1, nightValue: NIGHT, spentTime: null },
    ];
    const world = await PathsWorld.create({ height: 100, coins: [{ position: 3, value: 1_000n }], shieldedSize: 10, chains, dustSize: 4, firstCoins: 8193, generationTables: 32 });
    const { wallet } = await world.wallet();
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      const waiting = () => wallet.dust!.state.chains.find((c) => c.index === 8192)!;
      expect(wallet.dust!.state.chains.map((c) => c.index)).toEqual([0, 8192]);
      expect(waiting().generationPath).toBeUndefined();
      expect(world.calls("dust", "generation-paths").length).toBe(1);

      // The draft syncs the chain first, the generation paths read in two calls (one row of table 0 each), and the
      // chain pays.
      const from = world.queries.length;
      const review = await wallet.reviewSend({ type: TOKEN, amount: 500n, to: world.address });
      expect(waiting().generationPathHeight).toBe(100);
      expect(world.calls("dust", "generation-paths", from).length).toBe(2);
      expect(review.feeChains.map((c) => c.chain)).toContain(8192);
    } finally {
      wallet.close();
    }
  });

  it("a chain whose record following changed is synced before its fee draft", async () => {
    const world = await PathsWorld.create({ height: 100, coins: [{ position: 3, value: 1_000n }], shieldedSize: 10, chains: [{ index: 0, position: 0, nightValue: NIGHT, spentTime: null }], dustSize: 4, firstCoins: 2 });
    // A delay that keeps following's own read of the changed record off: the draft comes first.
    const { wallet, sockets } = await world.wallet(5);
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      const chain = () => wallet.dust!.state.chains[0]!;
      expect(chain().generationPathHeight).toBe(100);
      wallet.follow(() => undefined, { tailReadMs: 60_000, reconnectMs: 60_000 });
      const socket = sockets.at(-1)!;
      socket.onopen?.({});
      socket.deliver(JSON.stringify({ type: "subscribed" }));

      // Height 101: the chain's Night is spent; the change log's entry rewrites its record, as following applies it.
      const change = await world.spendNight(0, world.time - 60n);
      socket.deliver(
        JSON.stringify({
          type: "height",
          messages: [
            { topic: "shielded.generations", value: { height: 101, entries: {} } },
            { topic: "dust.generations", value: { height: 101, entries: { "first-coins-changes": toHex(change) } } },
          ],
        }),
      );
      await sleep(50);
      expect(wallet.filesAt.dust).toBe(101);
      expect(chain().generationPath).toBeUndefined();

      // A dApp's fee: the chain is synced at 101 before the draft, its generation path read for the new record.
      const from = world.queries.length;
      const review = await wallet.draftBalance(await dappDeploy());
      expect(chain().generationPathHeight).toBe(101);
      expect(world.calls("dust", "generation-paths", from).map((q) => q.height)).toEqual([101]);
      // The chain pays: the draft holds it.
      expect(review.carried).toBe("0");
      expect([...wallet.holds.chains()]).toEqual([0]);
    } finally {
      wallet.close();
    }
  });

  it("refuses, after a bounded number of syncs and with what and why, when the server keeps failing", async () => {
    const coins = Array.from({ length: 33 }, (_, g) => ({ position: g * 256 + 5, value: g === 32 ? 1_000n : 1n }));
    const world = await PathsWorld.create({ height: 100, coins, shieldedSize: 33 * 256 + 10, chains: [{ index: 0, position: 0, nightValue: NIGHT, spentTime: null }], dustSize: 4, firstCoins: 2 });
    const { wallet } = await world.wallet();
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      // From now on every call to the shielded `paths` fails.
      world.failing = (area, name) => area === "shielded" && name === "paths";
      const from = world.queries.length;
      await expect(wallet.reviewSend({ type: TOKEN, amount: 500n, to: world.address })).rejects.toThrow(
        /^The coins this transfer uses could not be synced: the coin at position 8197: its group was not read yet \(after 3 syncs for the paths; the last failed: shielded: .+\)\. Nothing was submitted\.$/,
      );
      // Three syncs, each stopped at its failed call.
      expect(world.calls("shielded", "paths", from).map((q) => q.status)).toEqual([500, 500, 500]);
    } finally {
      wallet.close();
    }
  });
});

describe("what a spend's syncs for its paths read, and when they stop (the review of Decision 8)", () => {
  it("a coin whose group's answer failed its check is read again, within the bound, and spent", async () => {
    // One coin, in the open group: every sync reads that group again.
    const world = await PathsWorld.create({ height: 100, coins: [{ position: 5, value: 1_000n }], shieldedSize: 10, chains: [{ index: 0, position: 0, nightValue: NIGHT, spentTime: null }], dustSize: 4, firstCoins: 2 });
    const { wallet } = await world.wallet();
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      const coin = () => wallet.shielded.state.coins[0]!;
      expect(coin().pathHeight).toBe(100);
      // A second sync at the same height gets a wrong answer: the group is dropped, the coin's path height stays.
      world.wrong = (area, name) => area === "shielded" && name === "paths";
      expect((await wallet.sync()).error).toBeUndefined();
      expect({ pathHeight: coin().pathHeight, held: wallet.shielded.groups.has(0) }).toEqual({ pathHeight: 100, held: false });

      // The review syncs it: the first answer is wrong again, the second right.
      let wrong = 1;
      world.wrong = (area, name) => area === "shielded" && name === "paths" && wrong-- > 0;
      const from = world.queries.length;
      const steps: { step: string; state: string; note: string }[] = [];
      const review = await wallet.reviewSend({ type: TOKEN, amount: 500n, to: world.address }, (p) => steps.splice(0, steps.length, ...p.steps));
      expect(steps[0]).toMatchObject({ step: "Paths", state: "done", note: "2 syncs for the paths of the coins and Dust the transfer uses" });
      expect(review.inputs.map((i) => i.position)).toEqual([5]);
      expect(world.calls("shielded", "paths", from).length).toBe(2);
    } finally {
      wallet.close();
    }
  });

  it("a Dust chain found and not checked yet (its first coin's group did not fit the sync's one call) is synced and pays", async () => {
    // First coins at positions 0 and 8192 of the Dust tree: groups 0 and 32, both in table 0 of 32 tables, one row of
    // each a call. The sync checks the first chain and leaves the second found and not checked. The first holds too
    // little Dust for a fee.
    const chains = [
      { index: 0, position: 0, nightValue: 1_000n, spentTime: null },
      { index: 1, position: 8192, nightValue: NIGHT, spentTime: null },
    ];
    const world = await PathsWorld.create({ height: 100, coins: [{ position: 3, value: 1_000n }], shieldedSize: 10, chains, dustSize: 8194, firstCoins: 2, dustTables: 32 });
    const { wallet } = await world.wallet();
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      expect({ chains: wallet.dust!.state.chains.map((c) => c.index), candidates: wallet.dust!.state.candidates.map((c) => c.index) }).toEqual({ chains: [0], candidates: [1] });

      const from = world.queries.length;
      const review = await wallet.reviewSend({ type: TOKEN, amount: 500n, to: world.address });
      expect(wallet.dust!.state.chains.map((c) => c.index)).toEqual([0, 1]);
      expect(world.calls("dust", "paths", from).length).toBe(2);
      expect(review.feeChains.map((c) => c.chain)).toContain(1);
    } finally {
      wallet.close();
    }
  });

  it("a dApp's transaction whose own Dust pays its whole fee is drafted with no sync, though a chain is not synced", async () => {
    const chains = [
      { index: 0, position: 0, nightValue: 1_000n, spentTime: null },
      { index: 8192, position: 1, nightValue: NIGHT, spentTime: null },
    ];
    const world = await PathsWorld.create({ height: 100, coins: [{ position: 3, value: 1_000n }], shieldedSize: 10, chains, dustSize: 4, firstCoins: 8193, generationTables: 32 });
    const { wallet } = await world.wallet();
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      expect(wallet.dust!.state.chains.find((c) => c.index === 8192)!.generationPath).toBeUndefined();
      // Another wallet's Dust, which the deploy spends toward its fee: more than the fee.
      const ledgerWorld = LedgerWorld.withDust([], [5_000_000_000n]);
      const carried = (await prove(ledgerWorld.deploy(50n * 10n ** 15n).tx)).serialize();
      const from = world.queries.length;
      const review = await wallet.draftBalance(carried);
      expect(review.carried).toBe(review.fee);
      expect(world.queries.slice(from)).toEqual([]);
      expect([...wallet.holds.chains()]).toEqual([]);
    } finally {
      wallet.close();
    }
  });

  it("a sync for a Dust chain's paths reads the shielded group table as any sync does", async () => {
    // 65 shielded coins, one in each of 65 groups: a sync's one call reads 32 groups. A Dust chain waits for its
    // generation path (as above).
    const coins = Array.from({ length: 65 }, (_, g) => ({ position: g * 256 + 5, value: 1n }));
    const chains = [
      { index: 0, position: 0, nightValue: 1_000n, spentTime: null },
      { index: 8192, position: 1, nightValue: NIGHT, spentTime: null },
    ];
    const world = await PathsWorld.create({ height: 100, coins, shieldedSize: 65 * 256 + 10, chains, dustSize: 4, firstCoins: 8193, generationTables: 32 });
    const { wallet } = await world.wallet();
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      // A dApp's fee needs the chain, not the shielded coins: the shielded table gets its one call.
      const from = world.queries.length;
      await wallet.draftBalance(await dappDeploy());
      expect(wallet.dust!.state.chains.find((c) => c.index === 8192)!.generationPathHeight).toBe(100);
      expect(world.calls("dust", "generation-paths", from).length).toBe(2);
      expect(world.calls("shielded", "paths", from).length).toBe(1);
    } finally {
      wallet.close();
    }
  });

  it("a transfer whose Dust module the server stops serving is refused, the module named", async () => {
    const chains = [
      { index: 0, position: 0, nightValue: 1_000n, spentTime: null },
      { index: 8192, position: 1, nightValue: NIGHT, spentTime: null },
    ];
    const world = await PathsWorld.create({ height: 100, coins: [{ position: 3, value: 1_000n }], shieldedSize: 10, chains, dustSize: 4, firstCoins: 8193, generationTables: 32 });
    const { wallet } = await world.wallet();
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      world.dustGone = true;
      await expect(wallet.reviewSend({ type: TOKEN, amount: 500n, to: world.address })).rejects.toThrow(
        /^The coins this transfer uses could not be synced: the server does not serve mod-dust \(404\): the Dust chains cannot be synced \(after 1 sync for the paths[^)]*\)\. Nothing was submitted\.$/,
      );
    } finally {
      wallet.close();
    }
  });
});

/** A frame of the topics at `height`: nothing shielded, and the Dust change log's entries `change`. */
const changeFrame = (height: number, change: Uint8Array): string =>
  JSON.stringify({
    type: "height",
    messages: [
      { topic: "shielded.generations", value: { height, entries: {} } },
      { topic: "dust.generations", value: { height, entries: { "first-coins-changes": toHex(change) } } },
    ],
  });

describe("the last check and the draft in one step, the page told counts (the iOS review of Decision 8)", () => {
  it("a message that waits after the wallet's last work is applied before the draft's last check, and its chain synced", async () => {
    const world = await PathsWorld.create({ height: 100, coins: [{ position: 3, value: 1_000n }], shieldedSize: 10, chains: [{ index: 0, position: 0, nightValue: NIGHT, spentTime: null }], dustSize: 4, firstCoins: 2 });
    // A delay that keeps following's own read of the changed record off: the draft comes first.
    const { wallet, sockets } = await world.wallet(5);
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      const chain = () => wallet.dust!.state.chains[0]!;
      wallet.follow(() => undefined, { tailReadMs: 60_000, reconnectMs: 60_000 });
      const socket = sockets.at(-1)!;
      socket.onopen?.({});
      socket.deliver(JSON.stringify({ type: "subscribed" }));

      // Height 101 rewrites the chain's Night record. Its message arrives while the wallet saves its files (as
      // following does every 30 seconds): it waits, and that work ends without applying it.
      const change = await world.spendNight(0, world.time - 60n);
      const saving = wallet.saveFiles();
      socket.deliver(changeFrame(101, change));
      await saving;
      expect({ dustAt: wallet.filesAt.dust, path: chain().generationPathHeight }).toEqual({ dustAt: 100, path: 100 });

      // The Send review applies it before its last check: the chain is not synced, and is synced before the draft.
      const from = world.queries.length;
      const steps: { step: string; state: string; note: string }[] = [];
      const review = await wallet.reviewSend({ type: TOKEN, amount: 500n, to: world.address }, (p) => steps.splice(0, steps.length, ...p.steps));
      expect(steps[0]).toMatchObject({ step: "Paths", state: "done", note: "1 sync for the paths of the coins and Dust the transfer uses" });
      expect(wallet.filesAt.dust).toBe(101);
      expect(chain().generationPathHeight).toBe(101);
      expect(world.calls("dust", "generation-paths", from).map((q) => q.height)).toEqual([101]);
      expect(review.feeChains.map((c) => c.chain)).toEqual([0]);
    } finally {
      wallet.close();
    }
  });

  it("a message that waits after the wallet's last work is applied before a later height's, and its chain synced before the draft", async () => {
    const world = await PathsWorld.create({ height: 100, coins: [{ position: 3, value: 1_000n }], shieldedSize: 10, chains: [{ index: 0, position: 0, nightValue: NIGHT, spentTime: null }], dustSize: 4, firstCoins: 2 });
    const { wallet, sockets } = await world.wallet(5);
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      const chain = () => wallet.dust!.state.chains[0]!;
      wallet.follow(() => undefined, { tailReadMs: 60_000, reconnectMs: 60_000 });
      const socket = sockets.at(-1)!;
      socket.onopen?.({});
      socket.deliver(JSON.stringify({ type: "subscribed" }));

      // Height 101's message arrives while the wallet saves its files, and waits; height 102's arrives after.
      const first = await world.spendNight(0, world.time - 60n);
      const second = await world.spendNight(0, world.time - 30n);
      const saving = wallet.saveFiles();
      socket.deliver(changeFrame(101, first));
      await saving;
      socket.deliver(changeFrame(102, second));
      // Both applied, in order: the files at 102, the chain's path dropped with its record's change.
      expect({ dustAt: wallet.filesAt.dust, path: chain().generationPathHeight }).toEqual({ dustAt: 102, path: undefined });

      // The chain's record changed since its path: it is synced before the draft.
      const from = world.queries.length;
      const steps: { step: string; state: string; note: string }[] = [];
      const review = await wallet.reviewSend({ type: TOKEN, amount: 500n, to: world.address }, (p) => steps.splice(0, steps.length, ...p.steps));
      expect(steps[0]).toMatchObject({ step: "Paths", state: "done", note: "1 sync for the paths of the coins and Dust the transfer uses" });
      expect(chain().generationPathHeight).toBe(102);
      expect(world.calls("dust", "generation-paths", from).map((q) => q.height)).toEqual([102]);
      expect(review.feeChains.map((c) => c.chain)).toEqual([0]);
    } finally {
      wallet.close();
    }
  });

  it("a dApp's fee waits for the update under way, and the chain whose record it changed is synced before the draft", async () => {
    const world = await PathsWorld.create({ height: 100, coins: [{ position: 3, value: 1_000n }], shieldedSize: 10, chains: [{ index: 0, position: 0, nightValue: NIGHT, spentTime: null }], dustSize: 4, firstCoins: 2 });
    // A delay that keeps the update's own read of the changed record off.
    const { wallet } = await world.wallet(5);
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      const chain = () => wallet.dust!.state.chains[0]!;
      const deploy = await dappDeploy();

      // Height 101 rewrites the chain's Night record. An update (following's, when a height was missed) reads it from
      // the change log, and the server holds its Dust answers.
      await world.spendNight(0, world.time - 60n);
      let open = (): void => undefined;
      const gate = new Promise<void>((resolve) => (open = resolve));
      world.pause = (path) => (path.startsWith("/dust/") ? gate : undefined);
      const from = world.queries.length;
      const updating = wallet.update();
      await sleep(20);

      // The fee's last check and its draft wait for the update: nothing is drafted from the record before it.
      let drafted = false;
      const drafting = wallet.draftBalance(deploy).finally(() => (drafted = true));
      await sleep(50);
      expect(drafted).toBe(false);
      world.pause = undefined;
      open();
      expect((await updating).error).toBeUndefined();
      const review = await drafting;
      expect(chain().generationPathHeight).toBe(101);
      expect(world.calls("dust", "generation-paths", from).map((q) => q.height)).toEqual([101]);
      expect(review.carried).toBe("0");
      expect([...wallet.holds.chains()]).toEqual([0]);
    } finally {
      wallet.close();
    }
  });

  it("a Dust half whose private read has not passed since a new ledger era is synced before the draft, and pays", async () => {
    for (const spend of ["send", "dApp"] as const) {
      const world = await PathsWorld.create({ height: 100, coins: [{ position: 3, value: 1_000n }], shieldedSize: 10, chains: [{ index: 0, position: 0, nightValue: NIGHT, spentTime: null }], dustSize: 4, firstCoins: 2 });
      // A delay that keeps the update's own private read off.
      const { wallet } = await world.wallet(5);
      try {
        expect((await wallet.sync()).error).toBeUndefined();
        const deploy = spend === "dApp" ? await dappDeploy() : undefined;
        // An update meets `era-changed`: the Dust half starts again, reads its files and scans them, and makes no private
        // read (nothing found is due yet). It has no manifest, the sync's seconds-old time stands.
        let refusals = 1;
        world.refusing = (path) => (path.startsWith("/dust/") && refusals-- > 0 ? "era-changed" : undefined);
        expect((await wallet.update()).error).toBeUndefined();
        expect({ manifest: wallet.dust!.state.manifest, candidates: wallet.dust!.state.candidates.map((c) => c.index) }).toEqual({ manifest: null, candidates: [0] });

        // The spend syncs the Dust half before its draft (one sync for the paths), and its chain pays.
        const from = world.queries.length;
        if (spend === "send") {
          const steps: { step: string; state: string; note: string }[] = [];
          const review = await wallet.reviewSend({ type: TOKEN, amount: 500n, to: world.address }, (p) => steps.splice(0, steps.length, ...p.steps));
          expect(steps[0]).toMatchObject({ step: "Paths", state: "done", note: "1 sync for the paths of the coins and Dust the transfer uses" });
          expect(review.feeChains.map((c) => c.chain)).toEqual([0]);
        } else {
          expect((await wallet.draftBalance(deploy!)).carried).toBe("0");
          expect([...wallet.holds.chains()]).toEqual([0]);
        }
        expect(wallet.dust!.state.manifest?.height).toBe(100);
        expect(world.calls("dust", "first-coins", from).length).toBe(1);
      } finally {
        wallet.close();
      }
    }
  });

  it("refuses only on a check made after the messages that waited are applied: a spend the follower held moves the draft to a coin that is synced", async () => {
    // 33 coins, one in each of 33 groups: one call to `paths` carries 32 rows. The smallest that holds 500 is in group
    // 32 (position 8197, 600); the coin at position 5 (1,000) is in group 0, synced.
    const coins = Array.from({ length: 33 }, (_, g) => ({ position: g * 256 + 5, value: g === 32 ? 600n : g === 0 ? 1_000n : 1n }));
    const world = await PathsWorld.create({ height: 100, coins, shieldedSize: 33 * 256 + 10, chains: [{ index: 0, position: 0, nightValue: NIGHT, spentTime: null }], dustSize: 4, firstCoins: 2 });
    const { wallet, sockets } = await world.wallet(5);
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      wallet.follow(() => undefined, { tailReadMs: 60_000, reconnectMs: 60_000 });
      const socket = sockets.at(-1)!;
      socket.onopen?.({});
      socket.deliver(JSON.stringify({ type: "subscribed" }));
      const far = wallet.shielded.state.coins.find((c) => c.position === 8197)!;
      expect(far.pathHeight).toBeUndefined();

      // Every call to the shielded `paths` fails. While the third sync for the paths saves its report, height 101's
      // message names the far coin's nullifier: the coin was spent elsewhere. It waits for that work.
      world.failing = (area, name) => area === "shielded" && name === "paths";
      const storage = world.platform.storage;
      const set = storage.set.bind(storage);
      let reports = 0;
      storage.set = async (key, value) => {
        if (key.endsWith("/reports") && ++reports === 3) {
          socket.deliver(
            JSON.stringify({
              type: "height",
              messages: [
                { topic: "shielded.generations", value: { height: 101, entries: { nullifiers: far.nullifier.slice(0, 14) } } },
                { topic: "dust.generations", value: { height: 101, entries: {} } },
              ],
            }),
          );
        }
        return set(key, value);
      };

      // After the three syncs the last check applies it first: the far coin is spent, the draft takes the one at 5.
      const steps: { step: string; state: string; note: string }[] = [];
      const review = await wallet.reviewSend({ type: TOKEN, amount: 500n, to: world.address }, (p) => steps.splice(0, steps.length, ...p.steps));
      expect(reports).toBe(3);
      expect(steps[0]).toMatchObject({ step: "Paths", state: "done", note: "3 syncs for the paths of the coins and Dust the transfer uses" });
      expect(review.inputs.map((i) => i.position)).toEqual([5]);
    } finally {
      wallet.close();
    }
  });

  it("a dApp's fee refused after the bounded syncs tells the page how many Dust chains are not synced, not which, nor the failure", async () => {
    const chains = [
      { index: 0, position: 0, nightValue: 1_000n, spentTime: null },
      { index: 8192, position: 1, nightValue: NIGHT, spentTime: null },
    ];
    const world = await PathsWorld.create({ height: 100, coins: [{ position: 3, value: 1_000n }], shieldedSize: 10, chains, dustSize: 4, firstCoins: 8193, generationTables: 32 });
    const { wallet } = await world.wallet();
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      expect(wallet.dust!.state.chains.find((c) => c.index === 8192)!.generationPath).toBeUndefined();
      world.failing = (area, name) => area === "dust" && name === "generation-paths";
      const from = world.queries.length;
      const refusal = await wallet.draftBalance(await dappDeploy()).then(
        () => undefined,
        (e: unknown) => e as { code: string; message: string },
      );
      expect({ code: refusal?.code, message: refusal?.message }).toEqual({
        code: "InternalError",
        message: "this wallet's Dust could not be synced to pay the fee: 1 Dust chain not synced (after 3 syncs for the paths, the last of which failed)",
      });
      expect(world.calls("dust", "generation-paths", from).map((q) => q.status)).toEqual([500, 500, 500]);
    } finally {
      wallet.close();
    }
  });

  it("a transfer for a dApp refused after the bounded syncs tells the page how many coins are not synced, not which, nor the failure", async () => {
    const coins = Array.from({ length: 33 }, (_, g) => ({ position: g * 256 + 5, value: g === 32 ? 1_000n : 1n }));
    const world = await PathsWorld.create({ height: 100, coins, shieldedSize: 33 * 256 + 10, chains: [{ index: 0, position: 0, nightValue: NIGHT, spentTime: null }], dustSize: 4, firstCoins: 2 });
    const { wallet } = await world.wallet();
    try {
      expect((await wallet.sync()).error).toBeUndefined();
      world.failing = (area, name) => area === "shielded" && name === "paths";
      // The connector's `makeTransfer`; the Send review's own text names the coin (above).
      await expect(wallet.prepareTransaction({ type: TOKEN, amount: 500n, to: world.address })).rejects.toThrow(
        /^The coins this transfer uses could not be synced: 1 coin not synced \(after 3 syncs for the paths, the last of which failed\)\. Nothing was submitted\.$/,
      );
      expect([...wallet.holds.chains(), ...wallet.holds.positions()]).toEqual([]);
    } finally {
      wallet.close();
    }
  });
});
