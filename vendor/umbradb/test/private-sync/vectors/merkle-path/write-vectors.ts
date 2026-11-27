/**
 * Writes the Merkle path vectors beside it from Mainnet's Zswap tree in `../../merkle/fixtures/mainnet-zswap.json`, as
 * it stood after block 3,499,992 (34,682 commitments): the tree restored at the fixture's start, its blocks applied,
 * then for one position in a full group and one in the open group what a wallet is given and what it computes. Run by
 * hand when the format changes: `npx tsx test/private-sync/vectors/merkle-path/write-vectors.ts`; given a folder as its
 * argument, it writes there instead. The test that reads the vectors is `../../merkle/vectors.test.ts`; the one that writes
 * them again and compares is `../../vectors-writers.test.ts`.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { GROUP_SIZE, GroupedTree, merklePath, NODE_BYTES } from "../../../../src/private-sync/merkle/index.js";
import { TREE_HASH } from "../../merkle/chain-trees.js";

const HEIGHT = 3_499_992;
/** Where the files are written: beside this script, or in the folder given as the argument. */
const OUT = process.argv[2] === undefined ? new URL("./", import.meta.url) : pathToFileURL(`${resolve(process.argv[2])}/`);
const fixture = JSON.parse(readFileSync(new URL("../../merkle/fixtures/mainnet-zswap.json", import.meta.url), "utf8")) as {
  start: { zswap: { size: number; closedRoots: string; openValues: string } };
  blocks: { height: number; zswap: { append: string; size: number; root: string } }[];
};
const start = fixture.start.zswap;
const tree = GroupedTree.restore(TREE_HASH, {
  size: start.size,
  closedRoots: Buffer.from(start.closedRoots, "base64"),
  openValues: Buffer.from(start.openValues, "base64"),
});
let storedRoot = "";
for (const block of fixture.blocks) {
  if (block.height > HEIGHT) break;
  const values = Buffer.from(block.zswap.append, "base64");
  for (let at = 0; at < values.length; at += NODE_BYTES) tree.append(values.subarray(at, at + NODE_BYTES));
  storedRoot = block.zswap.root;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const roots = { size: tree.size, closedRoots: tree.closedRoots(), openRoot: tree.openRoot() };

function vector(name: string, position: number, about: string): void {
  const group = Math.floor(position / GROUP_SIZE);
  const record = tree.record(group);
  const path = merklePath(TREE_HASH, roots, position, record, { expectedRoot: tree.root() });
  const out = {
    about,
    tree: "zswap",
    network: "mainnet",
    height: HEIGHT,
    given: {
      size: tree.size,
      closedRoots: hex(roots.closedRoots),
      openRoot: hex(roots.openRoot),
      position,
      record: hex(record),
      root: hex(tree.root()),
      storedRoot,
    },
    computed: {
      group,
      slot: position % GROUP_SIZE,
      filled: Math.min(GROUP_SIZE, tree.size - group * GROUP_SIZE),
      groupRoot: hex(tree.groupRoot(group)),
      leaf: hex(path.leaf),
      siblings: path.siblings.map(hex),
      goesLeft: path.goesLeft,
      root: hex(path.root),
    },
  };
  writeFileSync(new URL(`./${name}.json`, OUT), `${JSON.stringify(out, null, 2)}\n`);
}

vector(
  "full-group",
  33_000,
  "Mainnet's Zswap tree after block 3,499,992 (34,682 commitments, 135 full groups): the path of position 33,000, in full group 128. Its lower 8 siblings come from the group's record, its upper 24 from the 135 full groups' roots and the open group's root. Every value is 32 bytes little-endian, as hex; closedRoots is 32 bytes a group, record 32 bytes a position; storedRoot is the root as core_ledger_state.states stores it.",
);
vector(
  "open-group",
  34_600,
  "Mainnet's Zswap tree after block 3,499,992 (34,682 commitments): the path of position 34,600, in group 135, the open group, which holds 122 positions; its record is zero from slot 122, and its root is openRoot.",
);
