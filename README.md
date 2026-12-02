# umbra-web-client: a web wallet over UmbraDB's private sync

![The wallet's first screen: the Dust balance, the last sync and the shielded tokens, with Receive and Send at the foot](docs/wallet.png)

A proof of concept. A browser page takes a Midnight wallet's mnemonic, derives the keys in the page, and finds the
wallet's shielded tokens and its Dust through UmbraDB's private sync: it downloads the same public files as every
other wallet, scans them on the device, and reads its own records by private information retrieval (IPIR+SP), so the
server sees which tables are read and when, never which records.

It speaks the protocol of UmbraDB's client documents (`docs/private-sync/` at commit `ea2d629b`, branch
`00065-ps-32-client-documents`). The features follow the iOS app
[`ios-shielded-umbra-sync`](https://github.com/midnight-experiments/ios-shielded-umbra-sync), which speaks an older
protocol; the code base is this repository's WebAssembly shell, which stays as `round-trip.html`.

The IPIR+SP client's WebAssembly, the scan kernel and the WebGPU scan are built by
[`universal-gpu-reinspire-client`](https://github.com/midnight-experiments/universal-gpu-reinspire-client), and copied
into `vendor/universal-client/`; the wallet loads no other copy of them.

## Run it

Needs Node 24 and a running UmbraDB server with `mod-shielded` and `mod-dust`
(`docs/private-sync/reaching-a-server.md`, "A server of one's own").

```sh
npm ci --ignore-scripts
UMBRA_SERVER=http://127.0.0.1:10540 npm run dev      # the page: http://127.0.0.1:10572/
```

To send as well, a proof server of the chain's ledger release on this machine and a node:

```sh
docker run -d --name web-wallet-proof-server -p 127.0.0.1:10573:6300 midnightntwrk/proof-server:9.0.0
UMBRA_SERVER=http://127.0.0.1:10540 PROOF_SERVER=http://127.0.0.1:10573 MIDNIGHT_NODE=ws://<node>:9944 npm run dev
```

- The page's default addresses in Config are the ones the dev server is started with (`UMBRA_SERVER`, `PROOF_SERVER`,
  `MIDNIGHT_NODE`), called directly when they are on this machine (`localhost`, `127.0.0.1`). One on another machine
  defaults to its forwarded path below: a browser may refuse a local page a connection to the local network. An UmbraDB server answers a page on another origin only when its
  `apiCorsOrigins` setting allows the page's origin (`http://localhost:10572`). For a server that does not, the dev
  server also forwards `/umbra/…` to `UMBRA_SERVER` (HTTP and the topics' WebSocket), `/prover/…` to `PROOF_SERVER`
  and `/midnight-node` to `MIDNIGHT_NODE`: put that path of the page's own origin in Config. A variable that is not
  set leaves its default at the forwarded path.
- **Wallet** tab. At first it offers two choices. **Create new wallet** makes 24 random words, shown once to write
  down. **Restore wallet** shows a field for the mnemonic (12 to 24 words; a 32-byte Zswap seed in hex is taken too)
  and an **OK** button. The words go to the wallet's Web Worker in memory and are never stored or sent; the field is
  emptied at once. Then: the Dust total and one row a shielded token with its unspent balance (a click opens its coins, one
  line each with the amount and spent or not; a click on a coin shows its position, where it was spent, its path and
  its commitment). The wallet's addresses are in **Receive**. The sync's status is in the header's top right on every tab: a dot
  and the height the files are at; with the pointer or the focus on it, the last sync, the following of new heights
  and **Sync now**. While the wallet knows of coins it has not fetched (a height's frame showed an output of its own,
  whose amount comes only with the next sync's PIR call), a banner at the top counts them, says in how many blocks
  that call is due, and has its own **Sync now**. With a sync at every height (the default) there is no banner: the
  next block's sync fetches them.
- **Details** tab. The last sync phase by phase (requests, PIR calls, bytes up and down, time), every request the
  server received, the **WebSocket** to the topics (its state, the last 4 frames with each entry's size and what
  became of it, a button that opens all 50 the log keeps, the last frame as received), the sizes (each table's records and shape, one request and one answer, what the browser holds), a
  measurement of the scan, the ledger parameters, and the earlier syncs. **Stop WebSocket** closes the socket: no new
  height reaches the wallet. **Resync** then syncs what is missing by byte ranges from the counts held and opens the
  socket again.
- **Config** tab. First the three URLs, each with a **Test** button: the UmbraDB server, the proof server and the
  node (by default the addresses the dev server was started with; the page's own `/umbra`, `/prover` and
  `/midnight-node`, which the dev server forwards, for one it was not given). A test
  uses the address as typed, saved or not, and sends nothing of the wallet: the server's height, manifests and
  topics; the proof server's version and readiness; the node's chain, genesis and finalized height. Then the network
  and the genesis expected, the wallet's start date, the scan, the padding of the calls, whether synced data is kept
  in the browser, and the following of new heights. It is kept in the browser's local storage. **Save and sync** applies it to the open wallet with the keys it holds: the words are not
  typed again. **Remove key** and **Forget synced data** are here.
- **A bar at the foot, Receive and Send**, while a wallet is open. **Receive** shows the wallet's addresses, one for
  each kind of asset: shielded, unshielded (Night; this wallet does not read it yet) and Dust, each with a copy
  button. **Send** asks for the token, a shielded address and an amount. **Review** shows the transfer at once:
  the amount, the fee in Dust, the coins spent and the change. Its checks then run in the background (the root
  against the node, the proofs, the node's verdict), and the button reads **Checking tokens…** and cannot be pressed
  until they pass. It then reads **Send now**, which submits the transfer and follows it to finality ("Sending",
  below). Nothing is sent before it is pressed.
- **One column with a phone's proportions**, on any screen: in a desktop's window the wallet stands as a framed app
  (412 points wide) in the middle of the page; on a phone it fills the screen.
- **Each tab has its colour**: the Wallet on the brand's blue, the Details on white, the Config on black. A tab change
  is animated: the screen in view fades out to one side, the frame's colours cross over, and the next screen settles
  in from the other side, in half a second (not at all for a reader who asked for reduced motion).
- **Details shows its tables collapsed**: one line a phase with its ordinal and its time, one line a table with its
  records; a tap opens a row's other figures.
- The page is styled with the Midnight design system (`vendor/midnight-design-system/`): its colour, type, spacing
  and effect tokens, and its components' looks (pill buttons, underline tabs, bordered cards, accordion rows, badges,
  switches, fields, the logo mark) written as CSS in `src/ui/style.css`, since the page has no React. The white and
  black screens are the system's light and dark contexts; the blue one is set here from the system's blue, with white
  on top of it. Outfit is served from the page's own origin (`@fontsource/outfit`) rather than from Google Fonts, so
  the page asks no third party for anything.

## What a sync does

One sync reads both modules, each at its own height, the way the documents recommend for each read.

| Step | Shielded (`mod-shielded`) | Dust (`mod-dust`) |
|---|---|---|
| Manifest | The latest; its genesis checked against Preprod's | The latest; genesis and ledger era checked |
| Public files, by range with `If-Match` | `commitments`, `nullifiers`, the group roots `paths`, from the counts held (or the date map's pointer after a step back of 0 to 30 days) | The first-coins map, its change log (a returning wallet), `spends` from the chunk held with its index, the group roots of both trees |
| On the device | The scan of the new commitment entries (WebGPU, or the CPU's threads): every match is a candidate | The map against the Dust public key: every match is a candidate; the walk of each chain through the spend entries, every matching entry a branch |
| Masks | Every block served of `commitments` and `paths`; a returning wallet only the blocks that changed | The same for `paths`, `first-coins`, `generation-paths` |
| PIR calls, padded | `commitments`: the candidates' records, each settled by decrypting the coin and recomputing its commitment. `paths`: the groups of the coins it holds no full record of | `first-coins`: the candidates' records. `paths`: the group of every coin the walk reached. `generation-paths`: the groups of the chains' Night records |
| Checks | The files against the manifest's `etag`; each coin's path to the manifest's root | The files' `etag`s; each chain's last coin's slot and path; each Night record's leaf and path |
| With no request | Spends, from the nullifier file's 7 bytes | Where a chain goes, from the spend file's 4 bytes |

- **Five PIR calls a sync**: one to each name above, also when the wallet has nothing to read, so their number and
  time say nothing of what it found. A candidate that does not settle is read again only inside the next syncs'
  calls, then dropped.
- **How a call is padded is a choice** on the page and `--padding` on the command line. A call's requests to a table
  are the wallet's rows first, then dummies up to the policy's count; the server sees the count, never which rows.
  For a table of which the wallet reads n rows (wallet A's idle sync reads 0, 0, 0, 2 and 1):

  | Policy | Requests to a table | Idle sync, up | Idle sync, down | What the server learns |
  |---|---|---|---|---|
  | `full` | Always 32 | 8.04 MB | 1.46 MB | Nothing from sizes |
  | `pad8` | 8 when n ≤ 8, else 32 | 2.01 MB | 0.37 MB | Only whether n is 8 or fewer |
  | `pad4` | 4, 16 or 32 | 1.01 MB | 0.21 MB | Only which of the three |
  | `pow2` (the default) | The next power of two, at least 1 | 0.34 MB | 0.06 MB | n to within a power of two; it cannot tell 0 from 1 |
  | `none` | n, and no call for 0 | 0.22 MB | 0.06 MB | The exact counts, and which tables had nothing |

  Under every policy but `none` the five calls are sent at every sync. The documents recommend `full` at a sync; a
  wallet's first sync shows more under the others (wallet A's reads 6, 5, 1, 6 and 1 rows: 1.45 MB up under `pow2`).
- **Where a coin was spent** (the nullifier table) is read only on demand (**Read where coins were spent**): that call
  shows the server the wallet holds a spent coin.
- **A shielded coin's group, once read full, is kept**: at every later sync its path is assembled against the new
  root from the record, the group roots and the manifest, with no call.
- **Kept between sessions** (IndexedDB, under a digest of the wallet's public keys): the files, the masks, the coins
  and chains, the group records, the manifests. Never the mnemonic, a seed or a secret key. A second sync, in the same
  session or after a reload, reads only what is new.
- **New heights**: **Follow new heights**, on by default, subscribes to `mod-shielded.generations` and
  `mod-dust.generations`. Each frame's bytes are appended to the files held and compared with the wallet's keys on
  the device (a spend shows at once); the PIR calls stay on a schedule fixed in advance, a sync every N heights (by default 0: at every height).
  After a gap or a reconnect the next sync catches up through the routes.

## What it cost

Wallet A on Preprod (16 shielded coins of 5 tokens, 6 of them spent; 2 Dust chains, one with 30 spends), against a
local server at heights near 3,607,700: 75,592 shielded outputs, 60,000 nullifiers, 3,820 first coins, 169,879 Dust
spends, 173,700 Dust leaves. Headless Chrome on an Apple M4 Max, the server on the same machine, 2026-11-27.

The first four rows and the phase table are with `full` calls.

| Sync | Time | Requests | PIR calls | Up | Down |
|---|---|---|---|---|---|
| First, scan on WebGPU | 2.45 s | 24 | 5 | 8.04 MB | 6.38 MB |
| First, scan on 8 CPU threads | 9.40 s | 24 | 5 | 8.04 MB | 6.38 MB |
| Second, 15 s later | 2.09 s | 11 | 5 | 8.04 MB | 1.49 MB |
| After a reload of the page | 2.09 s | 8 | 5 | 8.04 MB | 1.46 MB |
| First, padded to a power of two (Node) | 6.55 s | 24 | 5 | 1.45 MB | 5.24 MB |
| Second, padded to a power of two (Node) | 0.45 s | 8 | 5 | 0.34 MB | 0.06 MB |
| Where 6 coins were spent, on demand | 0.27 s | 3 | 1 | 1.29 MB | 0.20 MB |

The first sync, phase by phase:

| Phase | Requests | PIR calls | Up | Down | Time | What it did |
|---|---|---|---|---|---|---|
| shielded · manifest | 1 | 0 | 0 | 1.1 kB | 10 ms | height 3,607,713 |
| shielded · files | 3 | 0 | 0 | 3.15 MB | 15 ms | 75,592 commitments, 60,000 nullifiers, 295 group roots; three `etag`s checked |
| shielded · scan | 0 | 0 | 0 | 0 | 206 ms | 75,592 entries on WebGPU: 16 candidates |
| shielded · masks | 3 | 0 | 0 | 44.5 kB | 7 ms | 3 blocks |
| shielded · read coins | 1 | 1 | 1.29 MB | 182.4 kB | 308 ms | 1 full call, 6 of its 32 rows the wallet's: 16 coins settled |
| shielded · spends | 0 | 0 | 0 | 0 | 4 ms | 6 coins spent, from the file alone |
| shielded · paths | 1 | 1 | 1.29 MB | 362.6 kB | 521 ms | 1 full call reading 5 groups; 10 paths lead to the root |
| dust · manifest | 1 | 0 | 0 | 1.7 kB | 6 ms | height 3,607,714, era from 3,348,434 |
| dust · files | 5 | 0 | 0 | 1.65 MB | 74 ms | 3,820 first coins, 169,879 spends, 678 and 14 group roots; three `etag`s checked |
| dust · scan | 0 | 0 | 0 | 0 | 0 ms | 2 candidates |
| dust · masks | 5 | 0 | 0 | 74.2 kB | 12 ms | 5 blocks |
| dust · read first coins | 1 | 1 | 1.29 MB | 182.4 kB | 278 ms | 1 full call, 1 row the wallet's |
| dust · walk | 0 | 0 | 0 | 0 | 36 ms | 2 chains: 32 coins reached, no request |
| dust · check chains | 1 | 1 | 2.89 MB | 362.6 kB | 611 ms | 1 full call reading 6 groups for 32 coins: 2 chains |
| dust · generation paths | 1 | 1 | 1.29 MB | 362.6 kB | 331 ms | 1 full call reading 1 group: 2 paths lead to the root |
| parameters | 1 | 0 | 0 | 1.9 kB | 6 ms | the ledger parameters |
| **Total** | 24 | 5 | 8.04 MB | 6.38 MB | 2.45 s | |

- **The calls are the cost of a sync that finds nothing new**: 8.04 MB up and about 1.4 MB down, 2 s, of which the
  server's answers take 20 to 70 ms each and building 32 requests about 250 ms (8 ms a request at 2,048 rows, more at
  the Dust `paths` table's 10,240).
- **A wallet with no coin sends the same**: a fresh mnemonic gave 24 requests, 5 calls, 8.04 MB up and 6.38 MB down.
- **The scan** is the one step that grows with the chain:

  | Scanner | Entries | Time | Per entry |
  |---|---|---|---|
  | WebGPU (Apple M4 Max) | 75,000 | 171 ms | 2.27 µs |
  | WebGPU | 250,000 | 491 ms | 1.96 µs |
  | WebGPU | 1,000,000 | 1.84 s | 1.84 µs |
  | CPU, 8 threads | 75,000 | 6.82 s | 91 µs |
  | CPU, one thread | 75,588 | 35.7 s | 472 µs |

  The page scans on WebGPU where the browser has it and falls back to the CPU's threads. Before use the GPU scanner
  must give the known matches of a known file, and the CPU kernel confirms every match it reports. Both gave the same
  16 candidates.

## Test it

```sh
npm test                 # the documents' vectors against this client's code, the padding rules, a transfer's pieces (13 tests)
npm run typecheck
```

Against a server, with the mnemonic in an environment file (never printed, written or put in a URL):

```sh
# Node: first sync, a second one, where coins were spent, and the wallet's reading as JSON
node --env-file=<secrets file> --import tsx scripts/headless-sync.ts --server http://127.0.0.1:10540 \
     --syncs 2 --wait 20 --history --out results/wallet.json
# the topics for 75 s, a sync every 5 heights
node --env-file=<secrets file> --import tsx scripts/headless-sync.ts --follow 75 --every 5
# the comparison with a reference reading of the same wallet by the ordinary wallet sync
node --import tsx scripts/compare-reference.ts --wallet results/wallet.json --reference <classic-sync.json>
# the page in headless Chrome (the dev server running): first sync, second sync, a reload, the scan measured
node --env-file=<secrets file> --import tsx scripts/browser-sync.ts --measure --out results/browser.json
# a transfer prepared and checked, not submitted (add --submit to send it); --amount is in base units
node --env-file=<secrets file> --import tsx scripts/send.ts --to <shielded address> --token <64 hex> --amount 1 \
     --prover http://127.0.0.1:10573 --node ws://<node>:9944
# the same through the page's Send sheet, up to the review (Send now is never pressed)
node --env-file=<secrets file> --import tsx scripts/browser-sync.ts --screenshot results/page.png \
     --send-to <shielded address> --send-token <64 hex> --send-amount 1
# a fee played on the Dust line, as after a transfer (nothing is sent); the fee in specks
node --env-file=<secrets file> --import tsx scripts/browser-sync.ts --screenshot results/page.png --dip 385628000000000
# a wallet's public addresses
node --env-file=<secrets file> --import tsx scripts/addresses.ts PSS_MNEMONIC_A PSS_MNEMONIC_B
```

To take a new build of the Rust repository (after its `scripts/build-web.sh`), and to run the base round trip of the
IPIR+SP client against its test server:

```sh
scripts/import-universal-client.sh ../universal-gpu-reinspire-client   # into vendor/universal-client/
scripts/test.sh                                                        # builds there, imports, Node and Chrome
```

`--env NAME` names the variable (default `PSS_MNEMONIC_A`); `--padding full|pad8|pad4|pow2|none` sets how calls are padded; `--start-date YYYY-MM-DD`
syncs as a wallet with a start date; `--scanner cpu` or `webgpu` picks the browser's scan.

**The comparison (2026-11-27).** At the reference's height 3,607,611 the wallet's reading equals the reference in all
30 checks: the three addresses derived from the mnemonic (shielded, unshielded, Dust), each of the 16 shielded coins (commitment, position, token, value, nullifier, spent or not), the height each
of the 6 spent coins was spent at, the balance of each of the 5 tokens, both Dust chains (generation index, the Night's
value and spent time, the current coin's position, commitment, sequence, initial value, creation time and nonce), each
chain's value and the Dust balance at the reference's block time (50,000 DUST), and the Dust parameters. The same held
under each of the five paddings and for a wallet started from a date. The readings are compared at one height by tree position: the
wallet's coins at positions below the Zswap tree's size at the reference's height, spent when the spend's height is at
or below it.

## What the iOS app has that this does not, and the reverse

| The iOS app | Here | Why |
|---|---|---|
| The key kept in the Keychain; the next launch opens the wallet | The mnemonic is typed at each session and held in memory only | A page has no Keychain. Keeping a key would need it wrapped by a passkey (WebAuthn PRF) or a password, which this proof of concept does not build |
| The scan on the GPU through Metal, 32-bit limbs | The scan on WebGPU, 13-bit limbs, or the CPU's threads | WGSL has no 64-bit integers |
| The client's PIR multiplications on the GPU | The IPIR+SP client's WebAssembly on the CPU | The current scheme's client work is 8 ms a request; nothing to move |
| Benchmarks of the PIR client at 1, 10 and 100 million outputs | Only the scan is measured, to 1 million entries | Those tables were SimplePIR's; a request here depends on the rows alone (at most 32,768) |
| Measurements on a phone: GPU time limits, no GPU in the background, memory | None | A browser on a phone was not measured |
| The tail of new outputs after a snapshot | New heights through the topics or an incremental sync | The current protocol has no snapshot: files only grow |
| Paths read on request in the Details tab | Paths read at every sync and checked against the root | The current documents recommend a schedule that does not depend on a spend |
| No Dust | Dust chains, the Dust balance, both Dust paths | |
| Files and coins held in memory: each launch downloads and scans again | Kept in IndexedDB: the next sync is incremental | |
| Send: not built | Shielded transfers, the fee paid with the wallet's own Dust coin | "Sending", below |

## Sending

A shielded transfer is built from what the last sync holds. The private-sync server receives no request for it.

| Step | What | From |
|---|---|---|
| Coins | The smallest unspent coin that holds the amount, or the largest first until they do; only coins whose path leads to the last sync's root | The wallet's coins |
| Paths | Each coin's 32 siblings and the root, assembled with no call (`docs/private-sync/shielded/path.md`, "The root a spend states") | The last manifest, the group roots of `file/paths`, the coin's group record |
| Inputs | For each coin a one-use `ZswapLocalState` of the ledger package, built from the path as collapsed updates: the positions before the coin, the coin, each non-empty right sibling. Its root must be the manifest's, the spend's nullifier the coin's | `src/send/updates.ts`, `src/send/shielded.ts` |
| Outputs | The payment, encrypted to the recipient's key; the change back to this wallet | The recipient's shielded address |
| Fee | A Dust spend of a chain's last coin: a one-use `DustLocalState` built from the coin's commitment path and its Night record's generation path, dated at the block time of the height both were read at. The fee is the transaction's `feesWithMargin` (5 blocks) under the ledger parameters the last sync read | The last Dust sync; `src/send/dust.ts` |
| Root check | The node's own Zswap root after the manifest's height must be the root the inputs state | The node (`midnight_zswapStateRoot`) |
| Proofs | One for each input, each output and the Dust spend, then the binding | The proof server (`/prove`); `src/send/prove.ts` |
| Check | Well-formed against a blank ledger state with the parameters in force: balanced, within limits, proofs verified | The ledger package |
| Node's verdict | The node validates the finished transaction against its newest state as its pool would, and takes nothing (`TaggedTransactionQueue_validate_transaction`) | The node |
| Submission | Only after **Send now**: the unsigned extrinsic `Midnight.send_mn_transaction`, its indexes read from the node's metadata, followed to finality | The node; `src/send/node.ts` |

- **Figures first, checks behind them.** The coins, the paths and the fee are local work (about 0.2 s), after which
  the review is on screen. The root check, the proofs, the well-formedness check and the node's verdict follow in
  the worker; each updates its line of the review, and a failed one leaves the review with its reason and no way to
  send. Cancel drops the transfer while they run.
- **The sync before a transfer.** A wallet whose last sync is older than three minutes syncs first, as it does when it
  opens: the fee is priced with that sync's parameters and dated at its Dust height.
- **Until when a prepared transfer is good.** The chain takes a Dust spend while its declared time is within
  `dustGracePeriodSeconds` (3 hours on Preprod) of the block that holds it. The review shows that time.
- **After Send now.** The coins and the Dust coin are set aside from the moment the node takes the transaction, and
  are shown as sent until a sync sees them spent. The page then syncs until it does: the change comes back as a new
  coin, found by the scan like any other. A node's refusal frees them at once; a transaction the page lost sight of
  frees them when the chain can no longer take it.
- **The fee on the Dust line.** When the Send sheet closes after a transfer that reached a block, the Dust balance
  drops by the fee and gains it back at the paying chain's rate (the ledger's `updatedValue` of that chain's Night:
  0.0413 DUST a second for wallet A's 5,001 Night, so a fee of 0.3856 DUST is back in 9.3 s). The line under the
  balance then keeps the last fee and that time, with **Play** to see it again. This is played, not read: the ledger
  dates a Dust spend at the block time of the wallet's last sync, so a coin at its cap (5 DUST a Night) is usually
  full again before the transaction is in a block, and a sync after it reads the same balance as before.
- **Who sees what.** The proof server is given the coins' secret keys and the Dust secret key in the proofs' inputs,
  so it must be the user's own: the default is one on this machine. The node sees the finished transaction, as the
  whole chain will. The transfer states the root of the wallet's last sync and a Dust time that names the height of
  the last Dust sync: both name a height at which the wallet synced.
- **Measured on Preprod (2026-11-28), wallet A, 1 base unit to wallet B**: one input, two outputs, a fee of
  0.385 DUST; 4 proofs in 1.8 to 2.3 s at the local proof server; 18,525 bytes; the review on screen 0.2 s after
  **Review**, and **Send now** 2.5 s after it (7.7 s in one run, where the node took 5.1 s over its verdict). The node's verdict: it would take it. The same transfer with its Dust spend dated one hour or thirty hours
  before the sync's block time: refused (`Custom 170`), so the verdict does check the Dust roots at the declared time.
- **Submitted once** (`scripts/send.ts --submit`, transaction `2e701d3e…ef49`): prepared at height 3,622,007, in
  block 3,622,011 and final there, 1.9 s after submission to the block and 16.5 s to finality. The next syncs: wallet A holds the coin of 750,000 at position
  69,684 as spent and the change of 749,999 at position 75,731, with its path; its Dust chain moved one coin on (31
  spends, the coin at position 182,444); wallet B holds a new coin of 1 at position 75,732. The page's **Send now**
  runs the same code and has not been pressed by a test.
- **Not built**: unshielded Night, several token types in one transfer, a prover inside the page (the ledger
  package's `prove` takes any provider; the wallet SDK has one over WebAssembly with keys of its own to download), a
  fee from two Dust coins when one does not hold it.

## Layout

| Path | What |
|---|---|
| `index.html`, `src/ui/` | The page: Wallet, Details and Config tabs |
| `src/worker.ts`, `src/wallet.ts` | The wallet in a Web Worker: keys, both modules' sync, costs, the topics, the transfers |
| `src/send/` | A transfer: the path as collapsed updates, the shielded inputs and outputs, the Dust fee, the proof server, the node |
| `src/sync/` | `shielded.ts`, `dust.ts`, the coin's decryption, the loops around a moving server |
| `src/pir/` | The masks file and its setup identifier; a call to a name and the decoding of its rows |
| `src/net/` | The requests to a module, their refusals, and the meter of bytes, calls and time |
| `src/scan/` | The scan: a pool of workers over the CPU kernel, and the check a GPU passes before the WebGPU scan is used |
| `src/platform/`, `src/storage/` | What differs between a browser (IndexedDB, WebGPU) and Node (memory, worker threads) |
| `vendor/umbradb/` | UmbraDB's client-side library (the table layer, the Merkle library, the IPIR+SP client's TypeScript layer) and the vectors, copied unchanged from `ee3a27cb` by `scripts/vendor-umbradb.sh` (Apache-2.0). The IPIR+SP layer names UmbraDB's own build of its WebAssembly; the wallet gives every load the digest of the one it ships (`IPIR_CLIENT_WASM` in `src/lib/umbradb.ts`) |
| `public/` | The page's icon: `favicon.svg`, and PNG copies of it for browsers that take no SVG icon |
| `vendor/universal-client/` | What [`universal-gpu-reinspire-client`](https://github.com/midnight-experiments/universal-gpu-reinspire-client) builds for the Web, copied unchanged by `scripts/import-universal-client.sh`: the IPIR+SP client's WebAssembly, the scan kernel's WebAssembly with its wrapper, and the WebGPU scan; `COMMIT` names the commit |
| `vendor/midnight-design-system/` | The Midnight design system's tokens and readme, copied unchanged |
| `scripts/` | `headless-sync.ts`, `browser-sync.ts`, `compare-reference.ts`, `send.ts`, `addresses.ts`, `vendor-umbradb.sh`, `import-universal-client.sh`; `test.sh` is the base's round trip |
| `test/` | The documents' vectors against this client: the setup identifier, the masks file, decoding, the scan, the coin, first coins, spend chunks, Merkle paths |
| `round-trip.html`, `ps-wasm.mjs`, `node-run.mjs` | The base repository's round trip of the IPIR+SP client against the Rust repository's test server, on the same WebAssembly the wallet loads |

## Limits

- One wallet key (account 0, index 0), one server. A wallet that changes servers syncs from nothing.
- The sync of the two modules is one after the other, and a sync is not cancelled once started.
- The page was run in Chrome on macOS only. Without WebGPU the first sync's scan runs on the CPU's threads.
- No unshielded Night, no transaction history beyond where a coin was spent and the transfers this browser sent.
- A transfer needs a proof server of the user's own and a node; the page has no prover of its own.
- The token names are a table of three Preprod test tokens; any other token type shows its first bytes and base units.

## Licences of what is copied in

The files under `vendor/umbradb/` are UmbraDB's, Apache-2.0 (`vendor/umbradb/LICENSE`). The files under
`vendor/universal-client/` are `universal-gpu-reinspire-client`'s, Apache-2.0: its `ORIGIN.md` and `NOTICE` say where
the IPIR+SP client, the scan kernel and the WebGPU scan come from (UmbraDB and its earlier proof of concept);
`scan/webgpu/poseidon-constants.json` holds constants of `midnight-circuits` 7.3.0 (Apache-2.0).
