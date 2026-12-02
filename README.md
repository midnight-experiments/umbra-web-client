# umbra-web-client: a web wallet over UmbraDB's private sync

![The Wallet screen: the bar of Wallet, Receive, Send, Details and Config, the Dust balance and the shielded tokens](docs/wallet.png)

A proof of concept. A browser page takes a Midnight wallet's mnemonic, derives the keys in the page, and finds the
wallet's shielded tokens and its Dust through UmbraDB's private sync: it downloads the same public files as every
other wallet, scans them on the device, and reads its own records by private information retrieval (IPIR+SP), so the
server sees which tables are read and when, never which records.

It speaks the protocol of UmbraDB's client documents (`docs/private-sync/` at commit `96998ed9`, a test build that
joins changes not yet on UmbraDB's `main`: binary routes that answer conditional requests as HTTP defines, a file
`etag` that hashes the file's bytes with its chain, ledger era, module and name, and every file served as of a height
of the window, `GET /<module>/<height>/file/<name>`). A server of an earlier build gives other `etag`s and has no route
as of a height: this wallet cannot sync from it. The features follow the iOS app
[`ios-shielded-umbra-sync`](https://github.com/midnight-experiments/ios-shielded-umbra-sync), which speaks an older
protocol; the code base is this repository's WebAssembly shell, which stays as `round-trip.html`.

The IPIR+SP client's WebAssembly, the scan kernel and the WebGPU scan are built by
[`universal-gpu-reinspire-client`](https://github.com/midnight-experiments/universal-gpu-reinspire-client), and copied
into `vendor/universal-client/`; the wallet loads no other copy of them.

## Run it

Needs Node 24. With no address given, the page syncs from the public Preprod server
(`https://preprod-umbradb.zkdojo.com`), which it calls directly:

```sh
npm ci --ignore-scripts
npm run dev                                          # the page: http://127.0.0.1:10572/
```

For an UmbraDB server of one's own, with `mod-shielded` and `mod-dust`
(`docs/private-sync/reaching-a-server.md`, "A server of one's own"):

```sh
UMBRA_SERVER=http://127.0.0.1:10540 npm run dev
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
  and `/midnight-node` to `MIDNIGHT_NODE`: put that path of the page's own origin in Config.
- With `UMBRA_SERVER` or `MIDNIGHT_NODE` not set, the default in Config is the public Preprod server
  (`https://preprod-umbradb.zkdojo.com`) or the public Preprod node (`wss://preprod-rpc.zkdojo.com`), called directly.
  The public server answers a page on the dev server's own origins only (`http://127.0.0.1:10572`,
  `http://localhost:10572`); a page on another origin reaches it through the forwarded path `/umbra`, which leads to
  the public server when `UMBRA_SERVER` is not set. There is no public proof server, since it is given the coins'
  secret keys: with `PROOF_SERVER` not set, its default stays the forwarded path `/prover`.
- **Wallet** tab. At first it offers two choices. **Create new wallet** makes 24 random words, shown once to write
  down. **Restore wallet** shows a field for the mnemonic (12 to 24 words; a 32-byte Zswap seed in hex is taken too)
  and an **OK** button. The words show as dots; an eye at the field's corner shows them and hides them again, and
  what was typed stays. The words go to the wallet's Web Worker in memory and are never stored or sent; the field is
  emptied at once. A wallet with nothing synced yet shows its first sync in place of balances of nothing: a bar of the
  phases ended (21 with Dust, 10 without), the phases under way in words, and the server it reads from; when that
  sync fails, its reason and **Try again**. Then: the Dust total (for a wallet opened from a Zswap seed, a line that
  it has no Dust key and cannot pay a fee) and one row a shielded token with its unspent balance (a click opens its coins, one
  line each with the amount and spent or not; a click on a coin shows its position, where it was spent, its path and
  its commitment). The wallet's addresses are in **Receive**. The sync's status is in the header's top right on every tab: a dot
  and the height the files are at. A click on it opens a list of eight rows (the last sync and its kilobytes up and
  down, whether the WebSocket is on, how the files are kept, their height, what is incoming, the last update), a
  problem's message when there is one, and three buttons: **Incremental Sync**, **Full Sync** (deletes everything
  synced for this wallet in this browser, from every server it was synced from, keeps the key, reads everything
  again, and follows new heights again if it did) and **Details**. A click outside it, Escape or one of its buttons
  closes it. While the scan has found
  coins no PIR call has read yet (a new height's entries, or the files' missing bytes, held an output of its own), a
  banner at the top shows them as incoming, with its own **Sync now**: an update reads them after the delay set in
  Config (at once by default), and **Sync now** at once. The banner counts the blocks left of that delay as the
  heights arrive.
- **Details** tab. Every section shows its header alone, with a line under its name, and opens on a click; a section
  stays as it was left while the wallet is open, and all are folded again when a wallet is opened. At the top, always
  there: the **last full sync** (the wallet's first, or the first after its data was deleted), the **last
  incremental sync** and the **last update**, each phase by phase (requests, PIR calls, bytes up and down, time) with
  every request the server received. The wallet keeps these three apart from its last 60 reports, and stores the two
  syncs' with its data, so both show at the next opening before its own sync ends. Then the **WebSocket** to the
  topics (its state, the last 4 frames with each entry's size and what became of it, a button that opens all 50 the
  log keeps, the last frame as received; whether the files are in step with the topic, the updates run while it was
  down and those run to get in step, counted apart, and the delay), the **transfers sent** (there with none sent
  too: each with the node's verdict, the coins it spends, its change, and what the syncs since found of its coins),
  the sizes (each table's records and shape, one request and one answer, what the browser holds), a measurement of
  the scan, the ledger parameters, and the **earlier syncs**: the last 4 reports that are not at the top, and a
  button that opens them all. **Stop WebSocket** closes the socket: no new height reaches the wallet. **Resync**
  then syncs what is missing by byte ranges from the counts held and opens the socket again.
- **Config** tab. First the three addresses, each with a **Test** button: the UmbraDB server, the proof server and
  the Midnight Node RPC (by default the addresses the dev server was started with; for one it was not given, the
  public Preprod server and node, and the page's own `/prover` path). A test
  uses the address as typed, saved or not, and sends nothing of the wallet: the server's height, manifests and
  topics; the proof server's version and readiness; the node's chain, genesis and finalized height. Then the network
  and the genesis expected, the wallet's start date, the scan, the padding of the calls, whether synced data is kept
  in the browser, and the following of new heights. It is kept in the browser's local storage. Two buttons, each a
  row wide: **Save Changes and Sync** applies it to the open wallet with the keys it holds (the words are not typed
  again), and **Restore Default Settings**; a line under them says what runs, the problem, or the notice.
  **Logout**, under "This wallet", asks first, then closes the wallet and deletes from this browser its key and
  everything synced for it, from every server it was synced from; the first screen returns and the settings stay. It
  is offered whatever runs: a sync or an update under way is stopped with no server waited for (the wallet's worker
  is ended and a new one started), and nothing of it is written after the deletion. Not while a transfer is being
  submitted.
- **Receive and Send, in the bar of screens** between Wallet and Details, while a wallet is open. Each opens its
  sheet over the screen shown, which does not change; neither is ever marked as the screen shown. **Receive** shows the wallet's addresses, one for
  each kind of asset: shielded, unshielded (Night; this wallet does not read it yet) and Dust, each with a copy
  button. **Send** asks for the token, a shielded address and an amount (a dot or a comma as its decimal separator;
  a comma shows as a dot). Opening it starts a sync, and the form says so while it runs, or what it failed with;
  **Review** pressed during it waits for it. A book beside the address opens the **address book**: named addresses
  that come with the wallet (three Preprod test wallets), without the wallet's own. **Review** shows the transfer at
  once: the amount, the fee in Dust, the coins spent and the change. Its checks then run in the background (the root
  against the node, the proofs, the node's verdict), listed under **Steps** with each one's state, time and note, and
  the button reads **Checking tokens…** and cannot be pressed until they pass. It then reads **Send now**, which
  submits the transfer and follows it to finality; the sheet stays open until that ends, then says what came of it
  ("Sending", below). Nothing is sent before it is pressed.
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

## What a sync and an update do

The wallet has one path to bring itself up to date, for both modules at the same time. An **update** runs it on its
own; a **sync** runs it with its PIR calls forced, on the user's request (opening the wallet, **Sync now**, opening
**Send**, Save Changes and Sync, Full Sync, Resync). No sync runs on a schedule.

1. **A target height T**, the same for both modules: the topic message's height while in step, or the latest
   message's after a missed height; otherwise the server's height now (the `X-Umbra-Height` of a first answer, a `416`
   with no body), never below the height the wallet's files are at. A height a topic's frame named is the clock the
   delay is counted against, never a height asked of a server for that alone.
2. **Every file's missing bytes as of T**, at the same time: `GET /<module>/<T>/file/<name>` with `Range:
   bytes=<bytes held>-`, `Content-Range` read on every answer. So every file ends at T, which is stored beside them: no
   file is ever a block ahead of another. A height the server has not reached (`409 height-ahead`, a second server
   behind the first) is asked again until served, after 1, 2, 4 and 8 seconds, then every 10; the page says what it
   waits for. A missed message's height is not waited for: when its `409` gives a committed height
   (`X-Umbra-Height`) below it, the update drops it at once and reads as of the server's height. A height gone from
   the window (`410`), or a file whose bytes of T are no longer kept (`spends`, `generation-paths`), sends both
   modules to a newer T, at most 5 times a run.
3. **The scan** of the new bytes, on the device; for Dust also the change log and each chain's last coin against the
   new spend entries. What it finds shows as incoming.
4. **The manifest of T, the masks that changed and the PIR calls at T**, only at a sync, or when something found is to
   be read privately and the wallet's delay has passed: Config's "Blocks to wait before reading what the scan found",
   0 by default (at once), counted from the height it was found at. Each module decides for itself: shielded, a
   candidate no call has read; Dust, such a candidate, a chain whose last coin a new spend entry names, or a change to
   one of its own Night records. Each file held from byte 0 is checked against the manifest's `etag` before the calls.
   `generation-paths`, changed in place, is read as of T with the manifest's `etag` in `If-Match`.
   An update with nothing to read sends no manifest, no masks and no call. The server then sees calls after some
   updates and not others, and learns that the wallet found something since its last update.
   A module makes these calls once a run: when the other module's refusal moves T after it made them, its files move
   to the newer T as in an update that found nothing, and what the blocks between hold of the wallet's shows as
   incoming for the next update.

A module whose pass fails is left as it was before that pass. In memory, what it held is put back. In storage, a
pass writes at its last step, every value in one IndexedDB transaction, so a failed pass wrote nothing; a wallet that
dropped what it held for a new chain or ledger era deletes the old values in that same transaction. The other
module's result stands, and the failure's reason is in the report.

A topic's frame is read whole before anything of it is applied. One that breaks the schema (not JSON, messages that
are not a list, a message with no topic or height, an entry that is not lower-case hex or not whole entries of its
file, a change log or a spend chunk that does not decode) applies nothing: it is logged as `unreadable` and counted
as a missed height, and an update at the server's height puts the files back in step.

An update runs when the page comes back after a minute or more away, when the topic missed a height (a message that
is not the next one, or the WebSocket connected again), about every 10 seconds while the WebSocket is down, and when
something a topic message brought comes due.

| Step | Shielded (`mod-shielded`) | Dust (`mod-dust`) |
|---|---|---|
| Files as of T, at the same time | `commitments`, `nullifiers`, the group roots `paths` (or from the date map's pointer after a step back of 0 to 30 days) | The first-coins map, its change log (a returning wallet), the group roots of the commitment tree; `spends` from the chunk holding its next entry, after that chunk's entry of `spends-chunks`, its further ranges under the first answer's `ETag` |
| Checks of the files | Each copy held from byte 0: its `etag` computed again (the SHA-256 of the bytes, hashed with the genesis, the era, the module and the name) equals T's `ETag`, and the manifest's when one is read. A difference keeps nothing of that read: the manifest of T says whether the chain or the era changed, otherwise the file is read again from its start. A first sync checks its files once its manifest gave genesis and era | The same, `spends` included |
| On the device | The scan of the new commitment entries (WebGPU, or the CPU's threads): every match is a candidate | The map against the Dust public key (every match a candidate), the change log, each chain's last coin against the spend entries |
| Manifest of T | At a sync, or for something due to read | The same; then the generation tree's group roots as of T: they change in place |
| Masks | Every block served of `commitments` and `paths`; a returning wallet only the blocks that changed | The same for `paths`, `first-coins`, `generation-paths` |
| PIR calls at T, padded | `commitments`: the candidates' records, each settled by decrypting the coin and recomputing its commitment. `paths`: the groups of the coins it holds no full record of | `first-coins`: the candidates' records. `paths`: the group of every coin the walk reached. `generation-paths`: the groups of the chains' Night records |
| Checks | Each coin's path to the manifest's root | Each chain's last coin's slot and path; each Night record's leaf and path |
| With no request | Spends, from the nullifier file's 7 bytes | Where a chain goes, from the spend file's 4 bytes (the walk) |

- **Five PIR calls a sync**: one to each name above, also when the wallet has nothing to read, so a sync's number and
  time of calls say nothing of what it found. An update that reads a module sends that module's calls, the same ones. A candidate that does not settle is read again only inside the next syncs'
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
  and chains, the group records, the manifests. The spend file is kept as its bytes, as read from the server, and its
  chunks are decoded into memory at each start (Mainnet's 1,264,762 spends, 10.9 MB: 0.33 s in Node on an Apple M4
  Max; their `etag` 5 ms). Never the mnemonic, a seed or a secret key. A second sync, in the same session or after a
  reload, reads only what is new.
- **New heights**: **Follow new heights**, on by default, subscribes to `mod-shielded.generations` and
  `mod-dust.generations`. A message whose height follows the height the files are at is appended to the files held
  and scanned on the device (a spend shows at once, a coin of the wallet's as incoming): with nothing of the wallet's
  it sends nothing; with something, an update reads it after the delay. After a gap or a reconnect, an update brings
  every file to one height, and the next message then applies. While the socket is down, an update about every 10
  seconds. The Dust spends a message brings are kept in memory only: the spend file's bytes change only by a read.

## What it cost

Wallet A on Preprod (28 shielded coins of 5 tokens, 19 of them spent; 2 Dust chains), against a local server of
UmbraDB `96998ed9` at heights near 3,667,735: 76,110 shielded outputs, 60,197 nullifiers, 4,624 first coins, 208,391
Dust spends. Apple M4 Max, the server on the same machine, padding `pow2` (the default), 2026-12-02.

| Sync | Time | Requests | PIR calls | Up | Down |
|---|---|---|---|---|---|
| First, headless Chrome, scan on WebGPU | 1.24 s | 25 | 5 | 2.49 MB | 5.71 MB |
| Second, 15 s later | 0.88 s | 18 | 5 | 0.34 MB | 0.11 MB |
| After a reload of the page | 0.50 s | 17 | 5 | 0.34 MB | 0.10 MB |
| First, Node, scan on 8 CPU threads (the machine's load average about 34) | 8.0 s | 25 | 5 | 2.49 MB | 5.71 MB |
| An update with nothing to read (a return to the page) | 0.07 s | 9 | 0 | 0 | 35 kB |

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
npm test                 # the vectors, the padding, a transfer's pieces, the reads and updates against a stand-in (49 tests)
npm run typecheck
```

Against a server, with the mnemonic in an environment file (never printed, written or put in a URL):

```sh
# Node: first sync, a second one, where coins were spent, and the wallet's reading as JSON
node --env-file=<secrets file> --import tsx scripts/headless-sync.ts --server http://127.0.0.1:10540 \
     --syncs 2 --wait 20 --history --out results/wallet.json
# then the topics for 75 s: nothing sent in step for nothing of the wallet's, updates while the socket is down; then a
# sync, as a Sync now; --delay N waits N blocks before reading what the scan found
node --env-file=<secrets file> --import tsx scripts/headless-sync.ts --follow 75 --delay 0
# a return to the page after 70 s away: one update
node --env-file=<secrets file> --import tsx scripts/headless-sync.ts --update-after 70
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
  send. Every step is listed with its state (waiting, running, done, failed, cancelled), its time and a note.
  **Cancel** drops the transfer while they run: the checks stop before their next step, and a proof under way at the
  proof server ends on its own, its result dropped.
- **A node that does not answer.** Each step that asks the node (the root, the verdict, the submission) has 20
  seconds for an answer, the opening of the connection included; past it the connection is closed and the step fails
  with "the node at … did not answer in 20 s". For a submission the time runs until the node's first status; after
  that the node takes as long as it takes. A submission with no answer is kept as "no answer": it may or may not
  reach the chain, and no coin is marked.
- **A state the chain has moved past.** A verdict of `Custom` 241 (the root its coins' paths lead to is no longer
  taken), 171 (the Dust spend is outside its time), 242 or 228 (the intent's time to live has passed) is not shown
  as a refusal: the review says so, the wallet syncs whatever the last sync's age, and the transfer is built, proved
  and checked again, three builds at most. The same happens at **Send now** when the Dust spend's time has passed
  since the review. (`Custom 170`, an invalid Dust spend proof, is a refusal.)
- **While it is sent.** The sheet stays open from **Send now** to the submission's end: its Close button, a click
  beside it, Escape and a change of screen leave it, and Config's Logout waits. It then says one of: accepted and
  finalized in a block; accepted in a block and not finalized within 3 minutes; submitted with no block yet; taken,
  after which the node stopped answering; refused; or not answered. The record stays in Details, Transfers sent.
- **The sync before a transfer.** Opening **Send** starts a sync, as opening the wallet does; a wallet whose last sync
  is older than three minutes when **Review** is pressed syncs first. The fee is priced with that sync's parameters and
  dated at its Dust height.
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
  runs the same code. It was pressed in a browser (2026-12-02) only against a stand-in node that forwards reads to
  the Preprod node and answers the verdict and the submission itself, so nothing reached the chain: a verdict of
  `Custom 241` once, then accepted (one note, a new sync, a second build, finalized); a submission never answered
  ("no answer" after 20 s); a node that answers nothing (the root's step fails after 20 s).
- **Not built**: unshielded Night, several token types in one transfer, a prover inside the page (the ledger
  package's `prove` takes any provider; the wallet SDK has one over WebAssembly with keys of its own to download), a
  fee from two Dust coins when one does not hold it.

## Layout

| Path | What |
|---|---|
| `index.html`, `src/ui/` | The page: Wallet, Details and Config tabs |
| `src/worker.ts`, `src/wallet.ts` | The wallet in a Web Worker: keys, both modules' sync, costs, the topics, the transfers |
| `src/send/` | A transfer: the path as collapsed updates, the shielded inputs and outputs, the Dust fee, the proof server, the node; the amount as typed, the address book, the texts of an outcome |
| `src/sync/` | `shielded.ts`, `dust.ts` (each module's one update path, a sync with its calls forced), the coin's decryption, `files.ts` (the files read as of a height and checked against their `ETag`), `common.ts` (the target height, the delay, the manifest of a height and its retries) |
| `src/pir/` | The masks file and its setup identifier; a call to a name and the decoding of its rows |
| `src/net/` | The requests to a module (a file read by its tail, `Content-Range` on every answer), their refusals, and the meter of bytes, calls and time, a lane for each module |
| `src/lib/` | The vendored library's entry, the file `etag` (`etag.ts`, WebCrypto), byte helpers |
| `src/scan/` | The scan: a pool of workers over the CPU kernel, and the check a GPU passes before the WebGPU scan is used |
| `src/platform/`, `src/storage/` | What differs between a browser (IndexedDB, WebGPU) and Node (memory, worker threads) |
| `vendor/umbradb/` | UmbraDB's client-side library (the table layer, the Merkle library, the IPIR+SP client's TypeScript layer) and the vectors, copied unchanged from `96998ed9` by `scripts/vendor-umbradb.sh` (Apache-2.0). The IPIR+SP layer names UmbraDB's own build of its WebAssembly; the wallet checks every load against the digest `universal-gpu-reinspire-client` ships beside the one it builds (`vendor/universal-client/ipir-sp-client.wasm.sha256`, compiled into the page) |
| `public/` | The page's icon: `favicon.svg`, and PNG copies of it for browsers that take no SVG icon |
| `vendor/universal-client/` | What [`universal-gpu-reinspire-client`](https://github.com/midnight-experiments/universal-gpu-reinspire-client) builds for the Web, copied unchanged by `scripts/import-universal-client.sh`: the IPIR+SP client's WebAssembly, the scan kernel's WebAssembly with its wrapper, and the WebGPU scan; `COMMIT` names the commit |
| `vendor/midnight-design-system/` | The Midnight design system's tokens and readme, copied unchanged |
| `scripts/` | `headless-sync.ts`, `browser-sync.ts`, `compare-reference.ts`, `send.ts`, `addresses.ts`, `vendor-umbradb.sh`, `import-universal-client.sh`; `test.sh` is the base's round trip |
| `test/` | The documents' vectors against this client (the setup identifier, the masks file, decoding, the scan, the coin, first coins, spend chunks, Merkle paths, the file `etag`); against a stand-in module and socket (`stand-in.ts`, with the routes as of a height): the tail read, every file as of one height and their checks, `409` and `410`, the spend file kept as bytes, the update path and the delay, the topic in and out of step, a missed height above the server's, a frame that breaks the schema, the private calls made once a sync, a failed half put back, the last three reports kept apart and saved, a sent transfer's settling; the first sync's progress (`progress.test.ts`) |
| `round-trip.html`, `ps-wasm.mjs`, `node-run.mjs` | The base repository's round trip of the IPIR+SP client against the Rust repository's test server, on the same WebAssembly the wallet loads |

## Limits

- One wallet key (account 0, index 0), one server. A wallet that changes servers syncs from nothing.
- A sync is not cancelled once started, but by Logout, which ends the wallet's worker.
- The page was run in Chrome on macOS only. Without WebGPU the first sync's scan runs on the CPU's threads.
- No unshielded Night, no transaction history beyond where a coin was spent and the transfers this browser sent.
- A transfer needs a proof server of the user's own and a node; the page has no prover of its own.
- The token names are a table of three Preprod test tokens; any other token type shows its first bytes and base units.

## Licences of what is copied in

The files under `vendor/umbradb/` are UmbraDB's, Apache-2.0 (`vendor/umbradb/LICENSE`). The files under
`vendor/universal-client/` are `universal-gpu-reinspire-client`'s, Apache-2.0: its `ORIGIN.md` and `NOTICE` say where
the IPIR+SP client, the scan kernel and the WebGPU scan come from (UmbraDB and its earlier proof of concept);
`scan/webgpu/poseidon-constants.json` holds constants of `midnight-circuits` 7.3.0 (Apache-2.0).
