# Measured

Every figure with its date (UTC) and what it ran on. All were taken on one Apple M4 Max shared with other work; a
browser on a phone was not measured. "Test wallet A" and "test wallet B" are the two Preprod test wallets of
[tests.md](tests.md); their balances, coins and addresses are public chain data. "The local server" is an UmbraDB
Preprod server on the same machine as the browser.

## A sync's requests

2026-12-02, test wallet A (28 shielded coins of 5 tokens, 19 of them spent; 2 Dust chains) against the local server
(UmbraDB `96998ed9`) at heights near 3,667,735: 76,110 shielded outputs, 60,197 nullifiers, 4,624 first coins, 208,391
Dust spends. Padding `pow2`, the default.

| Sync | Time | Requests | PIR calls | Up | Down |
|---|---|---|---|---|---|
| First, headless Chrome, scan on WebGPU | 1.24 s | 25 | 5 | 2.49 MB | 5.71 MB |
| Second, 15 s later | 0.88 s | 18 | 5 | 0.34 MB | 0.11 MB |
| After a reload of the page | 0.50 s | 17 | 5 | 0.34 MB | 0.10 MB |
| First, Node, scan on 8 CPU threads (the machine's load average about 34) | 8.0 s | 25 | 5 | 2.49 MB | 5.71 MB |
| An update with nothing to read (a return to the page) | 0.07 s | 9 | 0 | 0 | 35 kB |

The first sync in headless Chrome, phase by phase, in the order the phases began (the two modules run at the same
time), every file as of height 3,667,735:

The first sync in headless Chrome, phase by phase, in the order the phases began (the two modules run at the same
time), every file as of height 3,667,735:

| Phase | Requests | PIR calls | Up | Down | Time | What it did |
|---|---|---|---|---|---|---|
| height | 1 | 0 | 0 | 0 | 14 ms | the server's height (a `416` with no body): T for both modules |
| shielded · files | 3 | 0 | 0 | 3.17 MB | 16 ms | `commitments`, `nullifiers`, `paths` as of T |
| dust · files | 4 | 0 | 0 | 2.03 MB | 96 ms | first coins, `spends-chunks`, `spends`, group roots as of T |
| shielded · scan | 0 | 0 | 0 | 0 | 659 ms | 76,110 entries on WebGPU: 28 candidates |
| dust · scan | 0 | 0 | 0 | 0 | 1 ms | 2 candidates |
| dust · manifest | 1 | 0 | 0 | 1.7 kB | 13 ms | the manifest of T, era from 3,348,434 |
| dust · check | 0 | 0 | 0 | 0 | 2 ms | first coins, group roots, `spends` against its `etag`s |
| dust · generation roots | 1 | 0 | 0 | 0.6 kB | 6 ms | the generation tree's roots as of T, `etag` checked |
| dust · masks | 5 | 0 | 0 | 74.2 kB | 7 ms | 5 blocks |
| dust · read first coins | 1 | 1 | 40.2 kB | 5.7 kB | 33 ms | 1 request, the wallet's row |
| dust · walk | 0 | 0 | 0 | 0 | 53 ms | 2 chains through 208,391 spend entries: 45 coins reached, no request |
| dust · check chains | 1 | 1 | 1.45 MB | 181.3 kB | 385 ms | 16 requests reading 13 groups: 2 chains |
| dust · generation paths | 1 | 1 | 40.2 kB | 11.3 kB | 122 ms | 1 group: 2 paths lead to the root |
| shielded · manifest | 1 | 0 | 0 | 1.1 kB | 46 ms | the manifest of T |
| shielded · check | 0 | 0 | 0 | 0 | 2 ms | the three files against its `etag`s |
| shielded · masks | 3 | 0 | 0 | 44.5 kB | 6 ms | 3 blocks |
| shielded · read coins | 1 | 1 | 643.6 kB | 91.2 kB | 198 ms | 16 requests, 10 rows the wallet's: 28 coins settled |
| shielded · spends | 0 | 0 | 0 | 0 | 6 ms | 19 coins spent, from the file alone |
| shielded · paths | 1 | 1 | 321.8 kB | 90.7 kB | 272 ms | 8 requests reading 5 groups; 9 paths lead to the root |
| parameters | 1 | 0 | 0 | 1.9 kB | 6 ms | the ledger parameters |
| **Total** | 25 | 5 | 2.49 MB | 5.71 MB | 1.24 s | the Dust sync ended at 0.89 s, inside the shielded scan |

- **A first sync sends what it sent before the files were read as of a height**, plus one request for the server's
  height: 25 requests, and the same 5 calls, each with the same count of requests (both test wallets, headless,
  against the readings of the build before). Its balances, coins and chains are the same.
- **A later sync reads every file's missing bytes** before its manifest: 17 or 18 requests where it sent 8, each a
  `416` when the file did not grow, and the `spends` chunk still filling (about 30 kB). The calls are the same.
- **An update with nothing to read sends no manifest, no masks and no call**: the server's height and every file's
  missing bytes as of it (9 requests). In step with the topic, a wallet sends nothing while the blocks hold nothing of
  its own; while its socket was cut, an update about every 10 seconds, the file reads alone.

## From the public server

2026-12-02, headless Chrome at 412 by 892 points, the scan on WebGPU, test wallet A, the public Preprod server
(`https://preprod-umbradb.zkdojo.com`) at heights 3,677,107 and 3,677,127, in the two runs that took the screenshots
of [screens.md](screens.md):

- **A first sync**: 4.52 s and 4.55 s, against 1.24 s for about the same bytes from the local server. The difference
  is the round trips: the server's height alone took 525 ms.
- **The sync after it**, a few seconds later: 1.76 s and 1.80 s; 341.7 kB up and 68.4 kB down in the first run.

## The padding policies

2026-11-28, test wallet A's idle sync, which reads 0, 0, 0, 2 and 1 rows of the five tables; n is the count of rows
the wallet reads of a table.

| Policy | Requests to a table | Idle sync, up | Idle sync, down | What the server learns |
|---|---|---|---|---|
| `full` | Always 32 | 8.04 MB | 1.46 MB | Nothing from sizes |
| `pad8` | 8 when n ≤ 8, else 32 | 2.01 MB | 0.37 MB | Only whether n is 8 or fewer |
| `pad4` | 4, 16 or 32 | 1.01 MB | 0.21 MB | Only which of the three |
| `pow2` (the default) | The next power of two, at least 1 | 0.34 MB | 0.06 MB | n to within a power of two; it cannot tell 0 from 1 |
| `none` | n, and no call for 0 | 0.22 MB | 0.06 MB | The exact counts, and which tables had nothing |

A wallet's first sync shows more under every policy but `full`: test wallet A's reads 6, 5, 1, 6 and 1 rows, 1.45 MB
up under `pow2`.

## The scan

2026-11-27. The scan is the one step of a sync that grows with the chain.

| Scanner | Entries | Time | Per entry |
|---|---|---|---|
| WebGPU (Apple M4 Max) | 75,000 | 171 ms | 2.27 µs |
| WebGPU | 250,000 | 491 ms | 1.96 µs |
| WebGPU | 1,000,000 | 1.84 s | 1.84 µs |
| CPU, 8 threads | 75,000 | 6.82 s | 91 µs |
| CPU, one thread | 75,588 | 35.7 s | 472 µs |

The page scans on WebGPU where the browser has it and falls back to the CPU's threads. Before use the GPU scanner must
give the known matches of a known file, and the CPU kernel confirms every match it reports. Both gave the same 16
candidates.

## The comparison with a reference wallet

2026-11-27, `scripts/compare-reference.ts`. At the reference's height 3,607,611 the wallet's reading equals the reference in all
30 checks: the three addresses derived from the mnemonic (shielded, unshielded, Dust), each of the 16 shielded coins (commitment, position, token, value, nullifier, spent or not), the height each
of the 6 spent coins was spent at, the balance of each of the 5 tokens, both Dust chains (generation index, the Night's
value and spent time, the current coin's position, commitment, sequence, initial value, creation time and nonce), each
chain's value and the Dust balance at the reference's block time (50,000 DUST), and the Dust parameters. The same held
under each of the five paddings and for a wallet started from a date. The readings are compared at one height by tree position: the
wallet's coins at positions below the Zswap tree's size at the reference's height, spent when the spend's height is at
or below it.

## The prover in the page

2026-12-02, headless Chrome 16 processors reported, the page served by the dev server (cross-origin isolated), the
prover's pool of 8 threads unless said, one proof at a time. "Memory" is the prover's WebAssembly memory after the
proofs, which the page reads; the browser's own peak was not measured here.

**The test transactions** of made-up keys (Details, Prover), five runs with 8 threads and one with 2:

| Transaction | 8 threads | 2 threads | Memory |
|---|---|---|---|
| Zswap transfer, 3 proofs | 49.8, 50.0, 51.2, 52.1 and 56.0 s | 58.7 s | 535 MiB (524 MiB with 2 threads) |
| Dust spend, 1 proof | 5.3, 5.3, 5.4, 5.4 and 6.1 s | 6.0 s | the same memory, not grown |

The 50.0 s and one of the 5.3 s are from a production build of the page (`vite build`, served by `vite preview`); the
others from the dev server. The static build (`npm run build:static`, 36 files, 46 MB) from a file server on the same
machine, 2026-12-03: 49.8 s and 5.3 s, the material read from its own `/srs` in 0.2 s; the build itself 12 s with the
material read from its source, 1.5 s with it kept from an earlier build.

**A real transfer**, test wallet A, 1 base unit of pssUSD to an address of the address book, the public Preprod node:
one coin spent, two new coins, a fee of 0.3855 DUST, 18,526 bytes. Built, proved and checked through the page's hook
for automated runs, the node's verdict asked and nothing submitted.

| Step | Time | Note |
|---|---|---|
| Coins and paths | 40 ms | |
| Fee in Dust | 120 ms | |
| Root against the node | 941 ms | The node's root is the wallet's |
| Proofs (4) | 55,073 ms | A Dust spend 5.3 s, a Zswap spend 24.1 s, two Zswap outputs 13.2 and 12.4 s |
| Check | 122 ms | |
| Node's verdict | 1,178 ms | The node would take it |

- The prover's memory after a real transfer: 580 MiB.
- From Send now to the outcome, in the Send sheet against a stand-in node ([tests.md](tests.md)): 61.7 s, the
  proofs 55.9 s of it.
- **Sent from the page**, 2026-12-02 (transaction `f2a93986…f2ff`): test wallet A, 1 pssUSD to test wallet B from
  the Send sheet, the public Preprod node. One coin of 87 spent, a change of 86, a fee of 0.385524 DUST. From Send
  now to the outcome 78.8 s: the root against the node 0.9 s, the 4 proofs 57.5 s (a Dust spend 5.6 s, a Zswap spend
  25.2 s, the last Zswap output 12.8 s), the check 0.2 s, the node's verdict 1.2 s, the submission 18.0 s. Prepared
  at height 3,679,466, in block 3,679,483 and final there, 5.1 s after the submission to the block and 17.3 s to
  finality. The prover's memory after it: 582 MiB. The next syncs: test wallet A's pssUSD is 1 lower, and test
  wallet B holds a new coin of 1 at position 76,136.
- **The proving material's download**, 29.95 MB through the dev server's path from `https://srs.midnight.network`,
  each file checked: 13.9, 13.9 and 20.8 s.
- **The same transfer at a proof server** 9.0.0 on the same machine, chosen in place of the page's prover: 4 proofs
  in 2,443 ms. The page's prover takes about 22 times as long.
- **Checked outside the page**: the ledger package in Node accepted and applied the Zswap test transfer the page
  proved, its hash the one the page showed, and refused all 65 copies with one byte changed. That package does not
  verify a Dust spend's proof; the Preprod node, which does, would take the real transfer.

The two WebAssembly provers measured before one was chosen (2026-12-01, Chromium, the same machine, each proof
verified by a native ledger verifier): the wallet SDK's single-threaded prover took 54.6 s for the Zswap test transfer
with its 3 workers at once at a peak of 4.9 GiB, where 4 of 5 attempts ended the page for lack of memory, and 105.6 to
107.6 s one proof at a time at 3.1 GiB; the threaded build used here took 48.4 to 53.7 s at 0.69 to 0.72 GiB.

## A transfer

Until 2026-12-02 Review ran a transfer's checks at a proof server and Send now only submitted. The figures below are
of that order; the steps and their code are the ones Send now runs today.

**The checks at a proof server, 2026-12-02**: headless Chrome, test wallet A, 1 pssUSD to an address of the address
book, the public Preprod node (`wss://preprod-rpc.zkdojo.com`), a proof server 9.0.0 on the same machine. One coin
spent, two new coins, a fee of 0.3855 DUST. Send now was not pressed.

| Step | First run | Second run |
|---|---|---|
| Coins and paths | 46 ms | 45 ms |
| Fee in Dust | 131 ms | 131 ms |
| Root against the node | 942 ms | 926 ms |
| Proofs (4) | 3,069 ms | 2,540 ms |
| Check | 128 ms | 133 ms |
| Node's verdict | 1,188 ms | 1,141 ms |

**2026-11-28**, test wallet A, 1 base unit to test wallet B:

- One input, two outputs, a fee of 0.385 DUST; 4 proofs in 1.8 to 2.3 s at the local proof server; 18,525 bytes.
- The review on screen 0.2 s after Review, and Send now 2.5 s after it (7.7 s in one run, where the node took 5.1 s
  over its verdict). The node's verdict: it would take it.
- The same transfer with its Dust spend dated one hour or thirty hours before the sync's block time: refused
  (`Custom 170`), so the verdict does check the Dust roots at the declared time.
- **Submitted once**, from the command line (`scripts/send.ts --submit`, transaction `2e701d3e…ef49`): prepared at
  height 3,622,007, in block 3,622,011 and final there, 1.9 s after submission to the block and 16.5 s to finality.
  The next syncs: test wallet A holds the coin of 750,000 at position 69,684 as spent and the change of 749,999 at
  position 75,731, with its path; its Dust chain moved one coin on (31 spends, the coin at position 182,444); test
  wallet B holds a new coin of 1 at position 75,732.

**The fee on the Dust line**: test wallet A's chain of 5,001 Night gains 0.0413 DUST a second, so a fee of 0.3856 DUST
is back in 9.3 s.

**Send now in the page, 2026-12-02**, pressed only against a stand-in node that forwards reads to the Preprod node
and answers the verdict and the submission itself, so nothing reached the chain ([tests.md](tests.md)):

- A verdict of `Custom 241` once, then accepted: one note, a new sync, a second build; the checks passed 19.8 s after
  Review, and the transfer was shown finalized.
- A submission never answered: "no answer" after 20.00 s.
- A node that answers nothing: the root's step fails after 20 s.

## What is kept

The spend file is kept as its bytes and decoded at each start: Mainnet's 1,264,762 spends, 10.9 MB, in 0.33 s in Node;
their `etag` in 5 ms.
