# The library

What each part of the repository does. Its tests are in [tests.md](tests.md), its figures in [measured.md](measured.md),
its screens in [screens.md](screens.md).

| Part | Path | What it holds |
|---|---|---|
| The page | `index.html`, `src/ui/` | The screens and sheets, drawn from the state the wallet's worker reports; Config, kept in local storage |
| The wallet | `src/worker.ts`, `src/wallet.ts` | A Web Worker: the keys, both modules' sync, the reports of what each sync cost, the topics, the transfers |
| The sync | `src/sync/` | `shielded.ts` and `dust.ts` (each module's one update path, a sync with its calls forced), the coin's decryption, `files.ts` (the files read as of a height and checked against their `ETag`), `common.ts` (the target height, the delay, the manifest of a height and its retries) |
| PIR and requests | `src/pir/`, `src/net/`, `src/lib/` | The masks file and its setup identifier, a call to a name and the decoding of its rows; the requests to a module (a file read by its tail, `Content-Range` on every answer), their refusals, the meter of bytes, calls and time; the vendored library's entry, the file `etag` (WebCrypto), `public.ts` (the public Preprod addresses and how a default is chosen) |
| The scan | `src/scan/` | A pool of workers over the CPU kernel, and the check a GPU passes before the WebGPU scan is used |
| A transfer | `src/send/` | The path as collapsed updates, the shielded inputs and outputs, the Dust fee, the node, a proof server's client, the amount as typed, the address book, the texts of an outcome |
| The prover | `src/prove/`, `vendor/zkir-mt/`, `@midnightntwrk/zkir-v3` | The ledger's prover built for WebAssembly with threads, the ZKIR v3 prover for a dApp's circuits, the worker they run in, the proving material's download and checks, where a dApp's circuit is proved (`circuits.ts`), two test transactions of made-up keys |
| Browser and Node | `src/platform/`, `src/storage/` | What differs between a browser (IndexedDB, WebGPU) and Node (memory, worker threads): the scripts and the tests run the same wallet in Node |
| Copied in | `vendor/` | UmbraDB's client library and vectors, the Rust repository's builds, the design system's tokens ("What is copied in", below) |

## The page

One page with three screens (Wallet, Details, Config) and two sheets (Receive, Send), all in the bar at the top while
a wallet is open.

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
  the **prover** (its proving material with Download and Delete, its threads, the time of its last proofs, and
  **Prove the test transactions**, which proves two transactions of made-up keys and shows each one's time, memory
  and hash),
  the sizes (each table's records and shape, one request and one answer, what the browser holds), a measurement of
  the scan, the ledger parameters, and the **earlier syncs**: the last 4 reports that are not at the top, and a
  button that opens them all. **Stop WebSocket** closes the socket: no new height reaches the wallet. **Resync**
  then syncs what is missing by byte ranges from the counts held and opens the socket again.
- **Config** tab. First the addresses, each with a **Test** button: the UmbraDB server and the Midnight Node RPC (by
  default the addresses the dev server was started with; for one it was not given, the public Preprod server and
  node), and between them the **Prover**, a choice of two. **In this page (WebAssembly)**, the default, shows where
  the proving material is downloaded from and how many threads the prover takes. **External proof server** shows that
  server's address in their place. A test
  uses the address as typed, saved or not, and sends nothing of the wallet: the server's height, which of
  `mod-shielded`, `mod-dust` and `mod-unshielded` it serves (one that answers `404` is reported missing, and the test
  fails only when none answers), and its topics; the material's smallest file and its hash; the proof server's version and readiness; the node's chain,
  genesis and finalized height. Then the network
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
  each kind of asset: shielded, unshielded and Dust, each with a copy
  button. **Send** asks for the token (shielded or unshielded), an address of the same kind and an amount (a dot or a comma as its decimal separator;
  a comma shows as a dot). Opening it starts a sync, and the form says so while it runs, or what it failed with;
  **Review** pressed during it waits for it. A book beside the address opens the **address book**: named addresses
  that come with the wallet (three Preprod test wallets), without the wallet's own. **Review** shows at once what
  the transfer would spend, with no request and no proof: the amount, the coins and the change, the root's height,
  and what the proofs will take (or, with no proving material held, its download). **Send now** then runs the whole
  transfer, listed under **Steps** with each one's state, time and note: the build, the root against the node, the
  proofs, the check, the node's verdict, the submission. **Cancel** shows until the submission starts. The sheet
  stays open until the transfer ends, then says what came of it ("A transfer", below). Nothing is built, proved or
  sent before Send now is pressed.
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

## The dev server and its addresses

`vite.config.ts` starts the page on `127.0.0.1:10572` and gives it four addresses, from the environment:

| Variable | Not set | Forwarded path of the page's own origin |
|---|---|---|
| `UMBRA_SERVER` | The public Preprod server, `https://preprod-umbradb.zkdojo.com` | `/umbra/…`, HTTP and the topics' WebSocket |
| `MIDNIGHT_NODE` | The public Preprod node, `wss://preprod-rpc.zkdojo.com` | `/midnight-node`, a WebSocket, sent with no `Origin` header |
| `PROVING_MATERIAL` | The ledger's own source, `https://srs.midnight.network` | `/srs/…` |
| `PROOF_SERVER` | `http://127.0.0.1:10573` | `/prover/…` |

Config's default for the server and the node (`defaultAddress`, `src/net/public.ts`):

- **An address given, on this machine** (`localhost`, `127.0.0.1`): that address, called directly.
- **An address given, on another machine**: its forwarded path. A browser may refuse a local page a connection to the
  local network.
- **None given**: the public Preprod server or node, called directly.

The proving material's default is always the forwarded path `/srs`: its public source sends no
`Access-Control-Allow-Origin`, so a page cannot read it directly. A proof server, for a wallet set to use one, has no
public address, since it is given the coins' secret keys: its default is the one given on this machine, or the
forwarded path `/prover`.

**The page is served cross-origin isolated**: every answer of the dev server, and of `vite preview`, carries
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. Without them a browser
gives a page no `SharedArrayBuffer`, and the prover's threads cannot share their memory. Whatever else serves a build
of the page must send both. Under them the page still calls the public server and node directly: a request answered
with CORS headers and a WebSocket are both allowed.

**A build that stands alone** (`npm run build:static`, `scripts/static-dist.ts`): `vite build`, then two additions for
a host that serves files and forwards nothing.

- **`dist/srs/`**: the proving material's 12 files, so the page's default source, its own `/srs`, is answered by the
  host itself, and the 15 other public parameters (one size a file, 2^0 to 2^17 rows; 39.33 MB): a dApp's circuit
  asks for the parameters of its own size, and the host has nowhere to forward that request. 27 files, 69.27 MB
  (`STATIC_FILES`). They are read from `PROVING_MATERIAL`, each checked against the ledger's size and SHA-256 by the code
  the page downloads them with (`collectMaterial`, `src/prove/material-collect.ts`); one that fails ends the build.
  Checked files are kept in `.material/` (not in the repository) and reused, each checked again.
- **`dist/_headers`**: the two headers above for every path, and `Cross-Origin-Resource-Policy: cross-origin`, which
  lets a dApp's page on another origin frame the connector page, as Cloudflare Pages and Netlify read them. Another
  host sets them its own way.
- **What a browser downloads**: the page's 23 files as before. The material is read only by the Download of Send's
  review or of Details' Prover section, once, and never by a wallet set to a proof server.
- **What it does not change**: the UmbraDB server's `apiCorsOrigins` must still allow the host's origin, and a proof
  server, for a wallet set to one, needs its own address in Config (`/prover` is not forwarded there).

An UmbraDB server answers a page on another origin only when its `apiCorsOrigins` setting allows the page's origin.
The public server allows the dev server's own origins only (`http://127.0.0.1:10572`, `http://localhost:10572`); a
page on another origin reaches it through `/umbra`, which leads to the public server when `UMBRA_SERVER` is not set.
A Test in Config that fails on a direct address names the forwarded path.

The wallet speaks the protocol of UmbraDB's client documents (`docs/private-sync/`) and was checked against a
server of UmbraDB's `main` at `07fe2633`: routes and topics named by area (`/shielded/…` for `mod-shielded`,
`/dust/…` for `mod-dust`, `/unshielded/…`, `/chain/parameters`; `shielded.generations`, `dust.generations`,
`unshielded.changes`), binary routes that answer conditional requests as HTTP defines, a file `etag` that hashes the
file's bytes with its chain, ledger era, module and name, and every file served as of a height of the window,
`GET /<area>/<height>/file/<name>`. A server that names its routes by module (`/mod-shielded/…`,
`/core-ledger-parameters/v1/parameters`) answers `404` to these: this wallet cannot sync from it. The vendored client
library and test vectors stay at `96998ed9`: their code is the same, and their recorded exchanges show the routes as
they were named then.

## A sync and an update

The wallet has one path to bring itself up to date, for both modules at the same time. An **update** runs it on its
own; a **sync** runs it with its PIR calls forced, on the user's request (opening the wallet, **Sync now**, opening
**Send**, Save Changes and Sync, Full Sync, Resync). No sync runs on a schedule.

1. **A target height T**, the same for both modules: the topic message's height while in step, or the latest
   message's after a missed height; otherwise the server's height now (the `X-Umbra-Height` of a first answer, a `416`
   with no body), never below the height the wallet's files are at. A height a topic's frame named is the clock the
   delay is counted against, never a height asked of a server for that alone.
2. **Every file's missing bytes as of T**, at the same time: `GET /<area>/<T>/file/<name>` with `Range:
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
   A PIR call refused `503 server-busy` is sent again as it was, at T, after the answer's `Retry-After` (2 seconds
   without one, 10 at most) and up to as much again at random; refused 11 times, the module's pass fails and the report
   says the server is busy. `503 height-busy` sends both modules to a newer T, as `410` does.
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

## The PIR calls

- **Five PIR calls a sync**: one to each name above, also when the wallet has nothing to read, so a sync's number and
  time of calls say nothing of what it found. An update that reads a module sends that module's calls, the same ones. A candidate that does not settle is read again only inside the next syncs'
  calls, then dropped.
- **How a call is padded is a choice** in Config and `--padding` on the command line. A call's requests to a table
  are the wallet's rows first, then dummies up to the policy's count; the server sees the count, never which rows.
  `full` sends 32 always; `pad8` 8 or 32; `pad4` 4, 16 or 32; `pow2` (the default) the next power of two, at least 1;
  `none` the exact count, and no call with nothing to read. Under every policy but `none` the five calls are sent at
  every sync. UmbraDB's documents recommend `full` at a sync. What each policy uploads: [measured.md](measured.md).
- **Where a coin was spent** (the nullifier table) is read only on demand (**Read where coins were spent**): that call
  shows the server the wallet holds a spent coin.
- **A shielded coin's group, once read full, is kept**: at every later sync its path is assembled against the new
  root from the record, the group roots and the manifest, with no call.

## What is kept

Kept between sessions (IndexedDB, under a digest of the wallet's public keys): the files, the masks, the coins
and chains, the group records, the manifests. The spend file is kept as its bytes, as read from the server, and its
chunks are decoded into memory at each start (Mainnet's 1,264,762 spends, 10.9 MB: 0.33 s in Node on an Apple M4
Max; their `etag` 5 ms). Never the mnemonic, a seed or a secret key. A second sync, in the same session or after a
reload, reads only what is new.

**The unshielded outputs** (a wallet opened from a mnemonic; the rows of `mod-unshielded`, `src/sync/unshielded.ts`)
are kept the same way, as rows: each output's intent hash, output number, token type, value, the block and
transaction that created it and the ones that spent it, with the height and block hash the rows are synced to. An
output a sent transfer spends carries that transfer's hash until a row shows it spent.

## Following new heights

**Follow new heights**, on by default, subscribes to `shielded.generations` and
`dust.generations`. A message whose height follows the height the files are at is appended to the files held
and scanned on the device (a spend shows at once, a coin of the wallet's as incoming): with nothing of the wallet's
it sends nothing; with something, an update reads it after the delay. After a gap or a reconnect, an update brings
every file to one height, and the next message then applies. While the socket is down, an update about every 10
seconds. The Dust spends a message brings are kept in memory only: the spend file's bytes change only by a read.
A message carries no group roots (`paths`), so the update that reads what a message brought first reads them as of
the message's height, the Dust ones beside the spend file's bytes, and then checks the files against the manifest.

A wallet with an unshielded address sends a second subscription on the same socket, in a message of its own:
`{ "type": "subscribe", "topics": { "unshielded.changes": { "address": ["mn_addr_preprod1…"] } } }`. The server
compares a filter's value with a message's `address` as text, so the wallet gives the address exactly as the routes
take it. A server that refuses the subscription keeps the first. Once it is acknowledged the wallet reads the routes up to the server's height, and each frame after
that is one committed height:

- **The next height**: its created rows are added and its spent rows marked, with no request. A frame with no message
  of the address moves the height alone.
- **Not the next height, an incomplete message (`incompleteResponse: true`, which the server sends with no rows when
  a block holds more than 256 changes of the address), a spend of an output the wallet has no row of, a frame it
  cannot read, a reconnect**: nothing is applied, and `changes` is read from the height the rows are synced to.

## The unshielded outputs

`mod-unshielded` answers by address (`src/net/unshielded.ts`): `GET /unshielded/outputs?address=mn_addr_…`
gives every output of the address, spent or not, in creation order, and `/unshielded/changes?address=mn_addr_…&since=H` the
outputs created or spent above height H. Both answer `{ height, hash, outputs, nextCursor }` in pages; the wallet
asks for the longest the server gives, `limit=1000`, on every page. A pass of
`changes` gives an output created and spent above H twice, the same row both times.

| When | What is read |
|---|---|
| A sync of a wallet with no rows | Every page of `outputs`; the first page's height is the height the rows are of. Then `changes` since that height |
| Any later sync, an update while the topic does not keep the rows current, a gap in the topic | `changes` since the height the rows are synced to. Each row replaces the wallet's copy of the same intent hash and output number, so a row given twice is held once |
| A frame of the topic at the next height | Nothing: the frame's rows are applied |
| A dApp's transaction whose Dust registration lets this wallet's NIGHT pay a fee | NIGHT the rows do not hold: `changes` since the synced height. A row of it with no block time (a frame's rows carry none) or no `registeredForDustGeneration`: `changes` above the height before the row's, for those two fields. The check before the transaction goes back gives that NIGHT its block time, unless it generates Dust already. A row still without the flag after that read (a server without `core-dust-generations`) refuses the transaction at the draft, `InvalidRequest`, before anything is held; a row without the flag that comes after the draft counts 0 in the check. The draft refuses, `InvalidRequest`, a registration of this wallet's key whose allowance is more than its NIGHT generated by its Dust actions' time, counted from those rows as the ledger counts it (`generationless_fee_availability`) |

- **The address** is the ledger's address of the verifying key of the wallet's Night key (HD role 0, account 0,
  index 0): 32 bytes. The wallet keeps its rows under those bytes in hex and names the address to the server as
  Receive shows it: Bech32m text with the network's prefix (`mn_addr1…` on Mainnet, `mn_addr_<network>1…` elsewhere),
  in lower case. The server refuses hex and another network's address with `400 invalid-request`, which the wallet
  shows as the read's error. It is public on chain, and the server sees which address the wallet asks for.
- **A balance** is the sum of a token type's rows with no spent height. The Wallet screen's card shows one a token
  type, and what of it a transfer can spend now when a sent transfer holds some of it.
- **A server without the module** answers the routes `404`: the card says so, the read is not counted as the sync's
  failure, and the routes are asked again only at the next sync. Any other failure of the read is shown on the card
  and leaves the shielded and Dust halves as they are.
- **A server with this module and without `mod-shielded` or `mod-dust`**: the height a sync asks of `mod-shielded`
  (then of `mod-dust`) answers `404`, and that module is not served (`view().served`). It is left out of the run and of
  the socket's first subscription, and shown Unavailable; with neither served, the open socket is the connection and
  the unshielded topic its only subscription. A sync asks again; an update does not.

## A transfer

A shielded transfer is built from what the last sync holds. The private-sync server receives no request for it.

| Step | What | From |
|---|---|---|
| Coins | The smallest unspent coin that holds the amount, or the largest first until they do; only coins whose path leads to the last sync's root | The wallet's coins |
| Paths | Each coin's 32 siblings and the root, assembled with no call (`docs/private-sync/shielded/path.md`, "The root a spend states") | The last manifest, the group roots of `file/paths`, the coin's group record |
| Inputs | For each coin a one-use `ZswapLocalState` of the ledger package, built from the path as collapsed updates: the positions before the coin, the coin, each non-empty right sibling. Its root must be the manifest's, the spend's nullifier the coin's | `src/send/updates.ts`, `src/send/shielded.ts` |
| Outputs | The payment, encrypted to the recipient's key; the change back to this wallet | The recipient's shielded address |
| Fee | Chains' last coins, chosen as midnight-wallet `c553042` chooses them: every chain that can pay now, in ascending generation index, those worth 0 included; the smallest worth more than 0 first, as many as the fee takes, priced again with each pass's coins; once more the largest first when that runs out. The coins taken first pay their whole value, the last one the rest. Each is spent from a one-use `DustLocalState` built from its commitment path and its Night record's generation path, the spends in one set of Dust actions dated at the block time of the height the paths were read at. The fee is the transaction's `feesWithMargin` (5 blocks) under the ledger parameters the last sync read, priced with each coin spent at its whole value | The last Dust sync; `src/send/dust.ts` |
| Root check | The node's own Zswap root after the manifest's height must be the root the inputs state | The node (`midnight_zswapStateRoot`) |
| Proofs | One for each input, each output and each Dust spend, then the binding | The prover in the page (`src/prove/`), or a proof server's `/prove` when Config sets one (`src/send/prove.ts`) |
| Check | Well-formed against a blank ledger state with the parameters in force: balanced, within limits, proofs and signatures verified | The ledger package |
| Node's verdict | The node validates the finished transaction against its newest state as its pool would, and takes nothing (`TaggedTransactionQueue_validate_transaction`) | The node |
| Submission | Only after **Send now**: the unsigned extrinsic `Midnight.send_mn_transaction`, its indexes read from the node's metadata, followed to finality | The node; `src/send/node.ts` |

- **Review makes no request.** It works out, from what the wallet holds, the coins the transfer would spend, its
  change and the height of the root, and counts its proofs: one a coin spent, one a new coin (the payment, the
  change), one for the Dust spend. The fee is not on it: it is known once the transfer is built, and shows in the
  step "Fee in Dust".
- **Send now runs every step**, in one request to the wallet's worker: a sync when the last one is more than 3
  minutes old, the coins and paths, the fee, the root against the node, the proofs, the well-formedness check, the
  node's verdict, the submission. Every step is listed with its state (waiting, running, done, failed, cancelled),
  its time and a note; the proofs' step counts them as they are made. **Cancel** shows until the submission starts:
  the transfer stops before its next step, and a proof under way in the page is ended with its prover (one at a
  proof server ends on its own, its result dropped). A transfer that ends before its submission says what happened,
  with the steps it went through, and nothing was submitted.
- **A node that does not answer.** Each step that asks the node (the root, the verdict, the submission) has 20
  seconds for an answer, the opening of the connection included; past it the connection is closed and the step fails
  with "the node at … did not answer in 20 s". For a submission the time runs until the node's first status; after
  that the node takes as long as it takes. A submission with no answer is kept as "no answer": it may or may not
  reach the chain, and no coin is marked.
- **A state the chain has moved past.** A verdict of `Custom` 241 (the root its coins' paths lead to is no longer
  taken), 171 (the Dust spend is outside its time), 242 or 228 (the intent's time to live has passed) is not shown
  as a refusal: the sheet says so, the wallet syncs whatever the last sync's age, and the transfer is built, proved
  and checked again, three builds at most. (`Custom 170`, an invalid Dust spend proof, is a refusal.)
- **While it is sent.** The sheet stays open from **Send now** to the submission's end: its Close button, a click
  beside it, Escape and a change of screen leave it, and Config's Logout waits. It then says one of: accepted and
  finalized in a block; accepted in a block and not finalized within 3 minutes; submitted with no block yet; taken,
  after which the node stopped answering; refused; or not answered. The record stays in Details, Transfers sent.
- **The sync before a transfer.** Opening **Send** starts a sync, as opening the wallet does; a wallet whose last sync
  is older than three minutes when **Send now** is pressed syncs first, as its first step. The fee is priced with
  that sync's parameters and dated at its Dust height.
- **Every coin synced before the draft.** A sync reads one padded call to each group table (`paths`,
  `generation-paths`): a coin or Dust chain whose group did not fit waits for a later sync, and a chain whose Night
  record a topic message rewrote has no generation path for it. Such a coin still counts in what the Send form allows.
  Before each draft (a transfer, a NIGHT transfer, a dApp's fee that this wallet's Dust pays), however fresh the last
  sync, the wallet checks the coins the transfer chooses and every Dust chain that can pay, a chain found and not
  checked yet included, and a Dust half no private read of which passed yet (after an update that started it again for a
  new ledger era); while something is not synced at its module's last sync, it runs a sync in which that module's
  tables read every group missing, in as many padded calls as they take (a transfer's step **Paths**), and checks again.
  At most 3 such syncs, failed or not, and none for a module the server does not serve. Only then does it refuse, naming
  each coin (by position) or chain (by generation index), why, and the last sync's failure. The last check and the draft
  run in one step of the wallet's work, as a sync or an update does: they wait for the work under way, the topics'
  messages that wait are applied before the check, and one that arrives during the draft waits for its end, so
  following changes nothing the check passed; the refusal, too, comes from such a check. A message that waited
  for work is applied before a later height's. A dApp's page is told only how many coins and Dust chains could not be
  synced, a module not served, the syncs and whether the last failed: no position, no index, no failure text.
- **The time to dismiss.** The node refuses a transaction whose time to dismiss (the ledger's estimate of the work to
  reject it) is more than its size allows: 2 µs a byte, at least 15 ms. A NIGHT transfer's draft and a dApp's fee
  check it on the whole the fee was priced on, with the ledger's own check, and refuse there, before the review, the
  approval and the proof, with both times as the ledger writes them: a NIGHT transfer with "spending 2 outputs, this
  transfer would take 16.690ms to dismiss, more than the 15.000ms the ledger allows for its size: one transfer can
  send any amount up to 8 NIGHT" (or that one transfer cannot spend even one output with change), as the Rust
  library words it; a dApp's fee `InvalidRequest`, "this transaction would take X to dismiss, more than the Y the
  ledger allows for its size". On Preprod a NIGHT transfer of 2 outputs with change is over the limit (each output
  in the guaranteed offer costs 3.47 ms).
- **Until when a transfer is good.** The chain takes a Dust spend while its declared time is within
  `dustGracePeriodSeconds` (3 hours on Preprod) of the block that holds it. A transfer submitted with no block seen
  shows that time.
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
- **Who sees what.** With the prover in the page, the coins' secret keys and the Dust secret key stay in the page. A
  proof server, when Config sets one, is given them in the proofs' inputs, so it must be the user's own. The node
  sees the finished transaction, as the whole chain will. The transfer states the root of the wallet's last sync and
  a Dust time that names the height of the last Dust sync: both name a height at which the wallet synced.
- **From the command line** (`scripts/send.ts`) the two halves are apart: a transfer is prepared and checked, and
  submitted only with `--submit`. Node has no prover of its own here, so it proves at a proof server (`--prover`).
  `--unshielded` prepares an unshielded transfer to an `mn_addr_…` address.

### An unshielded transfer

Built from the wallet's rows of `mod-unshielded` (`src/send/unshielded.ts`); the steps that differ from a shielded
transfer's:

| Step | What | From |
|---|---|---|
| Outputs | The smallest unspent output of the token type that holds the amount, or the largest first until they do; never one a sent transfer already spends | The wallet's rows |
| Inputs | Each output named in full: its value, token type, intent hash and output number, and as its owner the wallet's verifying key. No path and no proof: the node checks the output against its unspent set | `UtxoSpend` of the ledger package |
| Outputs made | The payment to the recipient's address (an `mn_addr_…` address decoded to its 32 bytes), and the change to the wallet's own | `UtxoOutput` |
| Offer | The inputs and outputs as the guaranteed unshielded offer of an intent, in segment 1 of the transaction | `UnshieldedOffer.new`, `Intent.new`, `Transaction.fromParts` |
| Signature | One an input, by the wallet's unshielded signing key, over the intent's signature data for its segment; checked against the verifying key before it is put in. Signed before the fee is priced, so the fee counts the signatures | `Intent.signatureData`, `signData`, `UnshieldedOffer.addSignatures` |
| Fee | The Dust spends as for a shielded transfer, their intent in segment 2: two intents cannot share a segment, and the signature covers its own intent only | `src/send/dust.ts` |
| Time to dismiss | The whole, priced as the fee is, within what its size allows, or refused at step Fee in Dust with the most one transfer of the token can send: what the most outputs, largest first, within the limit with change hold | `Transaction.fees` with the time to dismiss enforced |
| Root check | None: an unshielded spend states no root | |
| Proofs | The Dust spends' alone, then the binding | |

The transfer is good until the earlier of the Dust spend's time and the intent's time to live. From the moment the
node takes it, the outputs it spends carry its hash: they stay in the balance, are left out of what a transfer can
spend, and are freed when a row shows them spent or when the chain can no longer take the transfer.

## The prover in the page

A transfer's proofs are made in the page by the ledger's own prover, the code a proof server runs, compiled to
WebAssembly with a pool of threads (`vendor/zkir-mt/`, whose `README.md` says how it was built).

- **Where it runs.** The wallet's worker starts a worker of its own for the prover (`src/prove/prover-worker.ts`)
  at the first proof. That worker loads the module, starts the pool from inside itself and waits for the pool while a
  proof runs; the pool's threads are workers too, and all share one WebAssembly memory. The wallet's worker hands it
  one proof's input at a time and takes the proof back (`src/prove/page-prover.ts`): the ledger package, which builds
  the transaction, and the prover share nothing but bytes.
- **One proof at a time.** The ledger asks for a transfer's proofs together; they are proved in turn, which peaks
  lower in memory and takes about as long. A transfer of one coin has 4: a Zswap spend, two Zswap outputs and a Dust
  spend.
- **The proving material** (`src/prove/material.ts`): 12 public files, 29,947,618 bytes: for each of the three
  circuits a prover key, a verifier key and the circuit's description, and the public parameters for 2^13, 2^14 and
  2^15 rows. They are the same for every wallet. The page downloads them once, on Download in Details or on Send's
  review, from Config's "Proving material (base URL)". Each file is checked before it is stored: its status, its
  size and its SHA-256 against the one the ledger expects; a file that fails is named and nothing of it is kept. A
  later Download fetches only what is missing. The files are kept with what is synced (IndexedDB), outside any
  wallet's data, so a Logout leaves them.
- **Checked again at each use.** The prover's worker asks the wallet's worker for a file when it needs one; the file
  is read from the store and its hash computed again, and one that no longer matches is deleted and fails the proof.
  The worker drops the files it held before each transaction.
- **Stopping a proof.** A proof cannot be interrupted from inside. Cancel ends the prover's worker with its pool, and
  the next proof starts a new one. The same happens when a proof fails inside the prover (a trap for lack of memory
  shows only as an error of its worker) or runs past 15 minutes.
- **The threads** are a setting of Config: by default the processors the browser reports, 8 at most. The pool's size
  is fixed when the prover's worker starts, so a change takes effect with the next one. Proving gains little past 2
  threads ([measured.md](measured.md)).
- **The estimate on the review** is the time of the last proof of each circuit made in this browser, times how many
  the transfer needs. Before one was made of each, the review says so; Details' test transactions make one of each.
- **Where it cannot run.** A page that is not cross-origin isolated has no shared memory: the Prover section and
  Send's review say so, and a proof server can be set in Config instead. Node has no prover of its own here.
- **The test transactions** (`src/prove/transactions/`) are two unproved transactions of made-up keys, a Zswap
  transfer of 3 proofs and a Dust spend of 1. Nothing of a wallet is in them, and they cannot be submitted anywhere.

### A dApp's circuits: the ZKIR v3 prover

Compact 0.36 and later compile a contract's circuits to ZKIR v3 (`midnight:ir-source[v3-generic]`), which
`vendor/zkir-mt/` cannot read: it is built from midnight-ledger's `zkir-wasm`, which knows ZKIR v2 only. A dApp's v3
circuit is proved by the npm package `@midnightntwrk/zkir-v3` 3.2.1 (registry integrity
`sha512-/u2xxjMG2Fs/j9E8lAPS2YLpDEguQuCmAdB5G/luX6oa9fHeIJjcOUteVRZ8s5sxY3TOHQUTxnVHv54NyiAwWg==`), the module the
wallet SDK's own prover loads for such circuits and the `midnight-zkir` release the proof server 9.0 proves them with.
It runs on one thread and needs no shared memory, so a large circuit takes longer here than in the threaded prover.
The prover's worker loads it when such a circuit is first proved; `src/prove/zkir-v3.ts` instantiates its module and
bindings itself, reached through the `@zkir-v3/` alias of `vite.config.ts` past the package's own entries, so that the
page and the tests run the same code and the module's memory can be measured. The package states no licence, so it is
installed from npm, never copied into this repository.

## What is copied in

| Path | What | From |
|---|---|---|
| `vendor/umbradb/` | UmbraDB's client-side library (the table layer, the Merkle library, the IPIR+SP client's TypeScript layer) and the test vectors, copied unchanged by `scripts/vendor-umbradb.sh` | UmbraDB at `96998ed9` (`vendor/umbradb/COMMIT`), Apache-2.0 (`vendor/umbradb/LICENSE`) |
| `vendor/universal-client/` | The IPIR+SP client's WebAssembly, the scan kernel's WebAssembly with its wrapper, and the WebGPU scan, copied unchanged by `scripts/import-universal-client.sh` | [universal-gpu-reinspire-client](https://github.com/midnight-experiments/universal-gpu-reinspire-client) at the commit `vendor/universal-client/COMMIT` names, Apache-2.0 |
| `vendor/midnight-design-system/` | The design system's tokens, stylesheet and readme, copied unchanged | An export of the Midnight design system (`vendor/midnight-design-system/readme.md`) |
| `vendor/zkir-mt/` | The ledger's prover built for WebAssembly with threads: the module, its loader and the script its threads run | [midnight-ledger](https://github.com/midnightntwrk/midnight-ledger) at tag `ledger-9.1.0.2`, built from its unchanged source (`vendor/zkir-mt/README.md`), Apache-2.0 |

- **One WebAssembly, checked.** UmbraDB's IPIR+SP layer names UmbraDB's own build of its WebAssembly; the wallet
  checks every load against the digest the Rust repository ships beside the one it builds
  (`vendor/universal-client/ipir-sp-client.wasm.sha256`, compiled into the page), and loads no other copy.
- **`round-trip.html`, `ps-wasm.mjs`, `node-run.mjs`** are the round trip of the IPIR+SP client against the Rust
  repository's test server, on the same WebAssembly the wallet loads (`scripts/test.sh`).

## Against the iOS wallet

[umbra-ios-client](https://github.com/midnight-experiments/umbra-ios-client) ports this wallet's sync, screens and
transfer to Swift. Where the two differ:

| | The iOS wallet | Here |
|---|---|---|
| The key | Kept in the Keychain; the next launch opens the wallet | Typed at each session and held in the worker's memory. A page has no Keychain; a kept key would need a passkey (WebAuthn PRF) or a password to wrap it |
| The proofs | Made on the phone by the ledger's prover compiled natively: 7.1 s for the 3 proofs of the test transfer on an iPhone 13 | Made in the page by the same prover compiled to WebAssembly: 50 to 56 s for the same 3 proofs on a laptop. A proof server of the user's own can be set instead |
| The steps of a transfer | Sync, Build, Root against the node, Prove, Node's verdict, Submit | The same order, with the build as "Coins and paths" and "Fee in Dust", and the proofs followed by "Check" |
| The scan on the GPU | Metal, 32-bit limbs | WebGPU, 13-bit limbs (WGSL has no 64-bit integers), or the CPU's threads |
| What is synced | Application Support, excluded from backups | IndexedDB, under a digest of the wallet's public keys |
