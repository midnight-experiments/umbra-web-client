# umbra-web-client

UmbraDB PIR Wallet: a web wallet for Midnight that syncs its shielded tokens and Dust from an
[UmbraDB](https://github.com/midnightntwrk/umbradb) server by private information retrieval, in a browser page.

<img src="docs/wallet.png" width="300" alt="The Wallet screen of a synced Preprod test wallet: the bar of Wallet, Receive, Send, Details and Config, the Dust total, the shielded tokens, the height at the top right">

- **Private sync**: the wallet downloads the same public files as every wallet, finds its own coins in the page, and
  reads their records through padded PIR calls; the server never learns which coins are the wallet's.
- **Keys in the page's memory only**: the wallet's words are typed at each session and handed to a Web Worker; they
  are never stored, and never sent to the UmbraDB server or the node.
- **Proofs made in the page**: a transfer is proved by the ledger's own prover, compiled to WebAssembly, inside the
  page; the coins' secret keys do not leave it. It takes about a minute on a laptop. A proof server of one's own
  can be set in its place.
- **Unshielded tokens by address**: from a server that serves `mod-unshielded` the wallet also reads the outputs of
  its unshielded address, shows their balances and can send them. That read is not private: it names the address,
  which is public on chain.
- **Experimental**: built and tested on Midnight's Preprod network, not audited, not for real funds.

## What it does

| | |
|---|---|
| Create or restore | 24 new words shown once, or a wallet restored from its mnemonic (12 to 24 words) or a 32-byte Zswap seed in hex. The words are hidden as dots until the eye shows them |
| Private sync | Shielded tokens and Dust synced from an UmbraDB server, every file read at one block height; new heights followed over the server's WebSocket |
| Unshielded tokens | The balance of each token type at the wallet's unshielded address, read from the server's `mod-unshielded` and kept current over its WebSocket. A server without that module leaves the rest working: the card says the server does not serve unshielded tokens |
| Receive | The shielded, unshielded and Dust addresses, each with a copy button |
| Send | A shielded token to a shielded address, typed or picked from the address book, or an unshielded token to an unshielded address; reviewed with no request, then built, proved in the page, checked with a Midnight node and submitted to it |
| Details | Each sync phase by phase with every request the server received, the WebSocket, the transfers sent, the prover and its test transactions, the tables' sizes, the scan, the ledger parameters |
| Config | The addresses, each with Test; the prover; the network, the start date, the scan, the padding of the PIR calls, the following of new heights; Logout |

| | | | |
|---|---|---|---|
| <img src="docs/app/03-wallet.png" width="180" alt="The Wallet screen: the Dust total and one row a shielded token"> | <img src="docs/app/11-send-review.png" width="180" alt="Send's review: the amount, the coin it would spend, the change, what the proofs take in this page, Send now"> | <img src="docs/app/12-send-proving.png" width="180" alt="A transfer being sent: its steps, the proofs counted as they are made, Cancel"> | <img src="docs/app/18-config.png" width="180" alt="Config: the UmbraDB server, the prover in this page and its proving material"> |
| Wallet | Send's review | Proving in the page | Config |

Every screen is in [docs/screens.md](docs/screens.md).

## Quick start

Needs Node 24 and a browser; Chrome on macOS is the one it was run in.

```sh
git clone https://github.com/midnight-experiments/umbra-web-client
cd umbra-web-client
npm ci --ignore-scripts
npm run dev                                          # the page: http://127.0.0.1:10572/
```

**The defaults** are public Preprod servers and the prover in the page, so a wallet syncs and sends with no address
typed:

| | Default |
|---|---|
| UmbraDB server | `https://preprod-umbradb.zkdojo.com` |
| Midnight node | `wss://preprod-rpc.zkdojo.com` |
| Prover | In the page. Its proving material comes through the page's own path `/srs`, which the dev server forwards to `https://srs.midnight.network` |

**The first transfer** needs the prover's proving material: 12 public files, 29.95 MB, downloaded once from Send's
review or from Details, each checked against the hash the ledger expects, and kept in the browser.

**A proof server in place of the page's prover** proves in a few seconds where the page takes about a minute. It is
given the coins' secret keys, so it must be one's own; there is no public one. Run one of the chain's ledger release
on this machine, and choose "External proof server" in Config:

```sh
docker run -d --name web-wallet-proof-server -p 127.0.0.1:10573:6300 midnightntwrk/proof-server:9.0.0
```

**Servers of one's own** are typed in Config, or given to the dev server, which makes them Config's defaults:

```sh
UMBRA_SERVER=http://127.0.0.1:10540 MIDNIGHT_NODE=ws://<node>:9944 npm run dev
```

An UmbraDB server answers a page on another origin only when its `apiCorsOrigins` setting allows the page's origin;
the public one allows `http://127.0.0.1:10572` and `http://localhost:10572`. For a server that does not, the dev server
forwards the page's own paths `/umbra` and `/midnight-node`, as it does `/srs` and `/prover`
([docs/library.md](docs/library.md#the-dev-server-and-its-addresses)). UmbraDB's
[reaching-a-server.md](https://github.com/midnightntwrk/umbradb/blob/main/docs/private-sync/reaching-a-server.md) says
how to run a server.

**The page must be cross-origin isolated** for its prover's threads: the dev server and `vite preview` send the two
headers that make it so. Anything else that serves a build must send them too.

**A build for a host that only serves files**: `npm run build:static` makes `dist/` (56 files, 92 MB) with the
proving material in `dist/srs/` (the wallet's 12 files and the 15 other public parameters a dApp's circuits may ask for),
each file checked, and the page's three headers in `dist/_headers`, the form Cloudflare Pages
and Netlify read. The page's prover then works there with nothing forwarded. A browser reads the material only when
its user asks for it, in Send's review or in Details. The public server answers a page from that host only once its
`apiCorsOrigins` allows the host's origin.

## How the privacy works

A sync reads every file at one block height T. The server answers three kinds of request:

- **Public files**, the same bytes for every wallet: the commitments and nullifier files, the Dust spend file, the
  first-coins map, the Merkle trees' group roots, the manifests. The wallet reads each from the bytes it already holds
  to the end, checks it against the server's `ETag` and the manifest, and scans it in the page: the scan of the
  commitments file with the wallet's key finds its coins, the nullifier file shows which are spent, the Dust spend file
  shows where each Dust chain goes. None of this sends anything of the wallet.
- **PIR calls** for the records the wallet needs (its coins, their Merkle paths, its Dust records): each call holds
  encrypted requests the server cannot read, the wallet's own padded with dummies to a count Config sets.
- **The WebSocket** of new heights, the same two topics for every wallet.
- **Unshielded outputs, by address**, when the server serves `mod-unshielded`: the wallet asks for the outputs of its
  unshielded address and subscribes to that address's changes. These requests name the address.

What the server learns: the address and times of the requests, the heights read, how far into each file the wallet
already held (at a first sync with a start date, about that date), and how many requests each PIR call carried (the
padding hides the exact count, except with `none`). An update between syncs that finds nothing sends no PIR call, so a
call after an update shows that something was found; Config's delay moves that read later. What it does not learn: the
wallet's keys, its shielded and Dust addresses, which coins and records are the wallet's, its shielded and Dust
balances, and whom it pays.

A server that serves `mod-unshielded` also learns the wallet's unshielded address, from the same connection as the
private sync: the address and its outputs are public on chain, and the server now knows that this private sync is
that address's holder's. A wallet opened from a Zswap seed has no unshielded key and sends none of these requests.

## What the server must serve

| Module | Its routes | Needed | What the wallet uses |
|---|---|---|---|
| `mod-shielded` | `/shielded/…` | For shielded tokens | Its files as of a height, its PIR calls, the topic `shielded.generations` |
| `mod-dust` | `/dust/…` | For Dust, and for any transfer (the fee) | Its files as of a height, its PIR calls, the topic `dust.generations` |
| `mod-unshielded` | `/unshielded/…` | No | `GET /unshielded/outputs` and `/unshielded/changes` by address, and the topic `unshielded.changes` subscribed with the address as its filter (UmbraDB's keyed topic messages) |
| `core-ledger-parameters` | `/chain/parameters` | For a transfer | The ledger parameters: how long a path stays valid, and the fee prices |

UmbraDB names a route by its area, not by its module: `/<area>/…` with no version in the path, and a topic
`<area>.<name>`.

The wallet names its unshielded address to `mod-unshielded` as the Bech32m text of its network (`mn_addr1…` on
Mainnet, `mn_addr_preprod1…` on Preprod), in the routes and in the topic's filter, and reads a message's `address` in
that form. A server of another network, or one whose module takes another form of address, refuses the routes with
`400`: the unshielded card then shows that refusal and no row is applied.

Without `mod-unshielded` (its routes answer `404`) the unshielded part says the server does not serve it and nothing
else changes. Without `mod-shielded` or `mod-dust` (its first request, the server's height, answers `404`) that part
shows Unavailable on the Wallet screen and is not counted as the sync's failure; the other parts sync and follow
their topics without it. A sync asks such a module again; an update does not. With no Dust, no transfer can pay its
fee. With the routes and no filtered topic (the subscription is refused), the wallet reads the route about
every 10 seconds while the socket is up.

The wallet's secret (its mnemonic or Zswap seed) stays in the memory of the page's Web Worker: it is typed again at
each session, and a reload or Logout drops it. What a sync reads is public chain data, kept in the browser's IndexedDB
under a digest of the wallet's public keys; Logout deletes it. A transfer's proofs are made in the page, so the
coins' secret keys go to no server. Beyond the addresses of Config the page asks no one for anything: its font is
served from its own origin, and it sends no referrer. The proving material's source sees one download of 12 public
files, the same for every wallet.

UmbraDB's [private-sync documents](https://github.com/midnightntwrk/umbradb/blob/main/docs/private-sync/README.md)
describe the files, the calls and what each one reveals.

## Configuration

Config's settings are kept in the browser's local storage; Save Changes applies them (with a wallet open, Save Changes
and Sync, with the keys the page holds), and Restore Default Settings brings the defaults back. Nothing in them is
secret.

| Setting | Default | What it does |
|---|---|---|
| UmbraDB server (base URL) | `https://preprod-umbradb.zkdojo.com` | The private-sync server. Test asks it, as typed, for its height, manifests and topics |
| Prover | In this page (WebAssembly) | Where a transfer is proved: in the page, or at an external proof server |
| Proving material (base URL) | The page's own path `/srs` | With the page's prover: where its 12 public files are downloaded from, once. Test reads the smallest and checks its hash |
| Threads of the page's prover | The processors the browser reports, 8 at most | The size of the prover's pool |
| Proof server (base URL) | The page's own path `/prover` | With an external proof server: its address. It is given the coins' secret keys, so it must be the user's own. Test asks its version and readiness |
| Midnight Node RPC | `wss://preprod-rpc.zkdojo.com` | Where a transfer's root is checked, its verdict asked and the transfer submitted. Empty: nothing can be sent. Test asks its chain, genesis and finalized height |
| Network | Preprod | Preprod, Preview, Mainnet or Undeployed: the addresses' prefix, and for Preprod the genesis it brings |
| Genesis expected | Preprod's | A server that names another genesis is refused. Empty takes the server's |
| Wallet's start date | Empty | A first sync reads the files from about that day on. Empty reads every file from its start |
| Scan of the commitments file | WebGPU, or the CPU's threads without it | Also "WebGPU only" and "The CPU's threads only". The GPU is used only after a known scan passed on it |
| Padding of the PIR calls | `pow2` | `full` (always 32 requests), `pad8` (8 or 32), `pad4` (4, 16 or 32), `pow2` (the next power of two), `none` (the exact count) |
| Keep what is synced in this browser | On | The synced files kept in IndexedDB (never the key), so the next sync reads only what is new |
| Follow new heights | On | The server's WebSocket of new heights, while the page is open |
| Blocks to wait before reading what the scan found | 0 | The delay before an update reads privately what it found; 0 reads it at once |

A default is the address the dev server was started with (`UMBRA_SERVER`, `MIDNIGHT_NODE`, `PROOF_SERVER`) when one was
given. Logout, in Config under "This wallet", asks first, stops what runs with no server waited for, and deletes the
wallet's key from the page and everything synced for it from the browser; the settings stay. It waits while a transfer
is being submitted.

## The connector page

The wallet can also be a dApp's wallet, through the DApp Connector API 4.1.0. The dApp's page frames the wallet's
connector page, `connector.html` on the wallet's origin (for example `http://127.0.0.1:10610/connector.html`), and a
shim the dApp bundles (`src/connector/shim.ts` with `src/connector/protocol.ts`, copied verbatim; they import nothing
else) puts the wallet under its fixed key of `window.midnight`. Each call crosses `postMessage` to the frame and back;
the keys stay on the wallet's origin. The frame is hidden until the wallet has a screen for the user.

```ts
import { installShim } from "./shim.js";
import { WALLET_KEY } from "./protocol.js";

installShim({ walletUrl: "http://127.0.0.1:10610/connector.html" });
const connected = await window.midnight[WALLET_KEY].connect("preprod");
```

The connector page answers its parent window only, and only the origin of the parent's first message; the shim takes
messages only from the frame's window and the wallet's origin. Byte arrays cross as copies, and a dApp's key material
provider crosses as a handle the wallet asks through.

| Method | What the wallet answers | Approval |
|---|---|---|
| `connect(networkId)` | Opens the wallet if none is open (the user types its words in the frame) and starts its sync; a network other than Config's is refused `InvalidRequest` naming both | Yes: the dApp's origin and the network |
| `getConfiguration` | `indexerUri` and `indexerWsUri`: `/api/v4/graphql` on Config's UmbraDB server, as `http(s)` and `ws(s)`, which UmbraDB answers with a plain refusal; `substrateNodeUri`: Config's node; `networkId`: Config's network | No |
| `getShieldedAddresses`, `getUnshieldedAddress`, `getDustAddress` | The wallet's Bech32m texts, the coin and encryption keys as the wallet SDK writes them | No |
| `getShieldedBalances`, `getDustBalance` | The last sync's, after the sync under way; `InternalError` "the wallet has not synced yet" when none passed | No |
| `submitTransaction(tx)` | Submitted to Config's node, resolved at finality or in a block; the node's refusal is `InvalidRequest` in its words | Only for a transaction this connection was not returned |
| `makeTransfer([output])` | One shielded output, built, proved, its fee paid in Dust, returned unsubmitted; more outputs, `payFees: false` or an unshielded output are refused `InvalidRequest` | Yes |
| `getConnectionStatus`, `hintUsage` | The connection and its network; `hintUsage` resolves at once | No |
| `getUnshieldedBalances`, `getTxHistory`, `signData`, `balanceSealedTransaction`, `makeIntent`, `balanceUnsealedTransaction`, `getProvingProvider` | Refused `InvalidRequest`, "`<method>` is not implemented by the Umbra web client yet" | — |

The UmbraDB server in Config must run `mod-chain`, which answers the GraphQL path. Approvals are queued and shown one
at a time; in Chromium their buttons work only once the frame has been visible and uncovered for half a second. "Log
out" on an approval logs the wallet out as the standalone page's Logout does, and fails every call waiting, and every
later call of the connection, `Disconnected`.

**The wallet's origin must send** `Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Resource-Policy:
cross-origin` on every answer, so the frame is cross-origin isolated inside a dApp's page that is (that page sends
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`, and frames the wallet with
`allow="cross-origin-isolated"`). The dev server and `vite preview` send both, with `Cross-Origin-Opener-Policy:
same-origin` for the standalone page. Another port than 10572 is given to the two port scripts:

```sh
npm run dev:port -- 10610         # or: npm run build && npm run preview:port -- 10610
```

## How it is built

TypeScript, served by Vite; the page has no framework. The wallet runs in a Web Worker and the page draws what the
worker reports.

- **The page** (`index.html`, `src/ui/`): the screens Wallet, Details and Config, the sheets Receive and Send, drawn
  from the worker's state. Styled with the Midnight design system's tokens.
- **The wallet** (`src/worker.ts`, `src/wallet.ts`): the keys, the shielded and Dust syncs, the unshielded outputs,
  the following of new heights, the reports of what each sync cost, the transfers.
- **UmbraDB's private-sync client library** (`vendor/umbradb/`), copied unchanged from UmbraDB: the table layout, the
  manifest, the record formats, the Merkle paths, the IPIR+SP client's TypeScript layer, and the test vectors.
- **The IPIR+SP client and the scan** (`vendor/universal-client/`): the WebAssembly and the WebGPU scan built by
  [universal-gpu-reinspire-client](https://github.com/midnight-experiments/universal-gpu-reinspire-client), copied
  unchanged.
- **The Midnight ledger** (`@midnightntwrk/ledger-v9`, from npm): the coins' decryption, the transfer's parts, the
  fee, the well-formedness check.
- **The ledger's prover** (`vendor/zkir-mt/`): the prover of midnight-ledger built for WebAssembly with a pool of
  threads, in a worker of the wallet's worker (`src/prove/`).

| Path | What |
|---|---|
| `index.html`, `src/ui/` | The page |
| `connector.html`, `src/connector/` | The connector page a dApp frames: the bridge, its protocol and the dApp's shim |
| `src/worker.ts`, `src/wallet.ts` | The wallet in a Web Worker |
| `src/sync/` | Each module's sync and update, the files read as of a height and checked against their `ETag` |
| `src/pir/`, `src/net/`, `src/lib/` | The masks file and a PIR call; the requests (the modules' files, the unshielded outputs by address), their refusals and their meter; the file `etag` |
| `src/scan/` | The scan: a pool of workers over the CPU kernel, and the check a GPU passes before the WebGPU scan is used |
| `src/send/` | A transfer: the coins and paths, the unshielded outputs and their signature, the Dust fee, the node, a proof server's client, the address book |
| `src/prove/` | The prover in the page: its worker, the proving material's download and checks, two test transactions of made-up keys |
| `src/platform/`, `src/storage/` | What differs between a browser (IndexedDB, WebGPU) and Node (memory, worker threads) |
| `scripts/` | A sync, a transfer and the page from the command line; the two scripts that copy the vendored parts in |
| `test/` | The unit tests and their stand-in module and socket |
| `vendor/` | `umbradb/`, `universal-client/`, `zkir-mt/`, `midnight-design-system/`: copied in, each with where it comes from |
| `docs/` | [library.md](docs/library.md), [measured.md](docs/measured.md), [tests.md](docs/tests.md), [screens.md](docs/screens.md), `app/` (the screenshots) |
| `round-trip.html`, `ps-wasm.mjs`, `node-run.mjs` | The round trip of the IPIR+SP client against the Rust repository's test server |
| `LICENSE`, `NOTICE` | The licence, and what the repository holds or loads of others |

[docs/library.md](docs/library.md) describes each part: the page's screens, a sync step by step, updates and following,
what is kept, the transfer, the prover in the page and the node's client.

## Sending and proving

Send takes a shielded token, an address (typed, pasted or picked from the address book) and an amount (a dot or a
comma as its decimal separator). Opening Send starts a sync, and Review waits for it.

**Review** makes no request and no proof. It shows what the transfer would spend, from what the wallet holds: the
amount, the coins, the change, the height of the root, and what the proofs will take in the page, from the last
proofs made there. With no proving material held it offers its download, and Send now waits for it.

**Send now** then runs every step:

1. **Sync**, only when the last sync is more than 3 minutes old;
2. **Coins and paths**: the coins the transfer spends and their Merkle paths, the payment and the change;
3. **Fee in Dust**, from one of the wallet's Dust chains: the fee shows here;
4. **Root against the node**: the node's Zswap root at the last sync's block is the one the coins' paths lead to;
5. **Proofs**, in the page: one a coin spent, one a new coin, one for the Dust spend, counted as they are made;
6. **Check**: the proved transaction is well-formed under the ledger parameters in force;
7. **Node's verdict**, asked without submitting;
8. **Submit**: the transaction goes to the node and is followed into a block and to finality.

Each step shows its state, its time and a note. A node that does not answer within 20 seconds fails its step. A verdict
that names a state the chain has moved past (an expired root, a Dust time or an intent's time to live) is said, and
the transfer is synced, built and proved again, three builds at most. Cancel shows until the submission starts: the
transfer stops before its next step, the proof under way is ended, and nothing is submitted. The sheet stays open
while the transfer runs, then says what came of it. The coins spent show as sent until a sync sees them spent, and
the transfer's record stays in Details, Transfers sent.

**The prover** is the ledger's own, the code a proof server runs, compiled to WebAssembly with a pool of threads. It
runs in a worker, one proof at a time, with its proving material read from the browser's store and checked again at
each transaction. Details, Prover, shows the material, the threads and the time of the last proofs, and proves two
test transactions of made-up keys ([docs/library.md](docs/library.md#the-prover-in-the-page)).

**An unshielded transfer** runs the same steps with three differences. Step 2 is **Outputs and signature**: the
unspent outputs of the wallet's address that pay the amount (the smallest that holds it, or the largest first), the
payment to the recipient's unshielded address and the change back to the wallet's, signed with the key of the
wallet's unshielded address, one signature an output spent. There is no root to check against the node, so step 4
is left out. The only proof is the Dust spend's. The outputs spent show as sent, and are left out of what the next
transfer can spend, until the server shows them spent or the chain stops taking the transfer.

**What leaves the page**: to the node, its genesis and root questions and the proved transaction (for its verdict,
then the submission); to the UmbraDB server, the sync's requests and none for the transfer; to no one, the coins'
secret keys. With an external proof server chosen in Config, that server is given the transaction's parts with the
coins' secret keys and the Dust secret key, which is why it must be the user's own.

## Measured

On an Apple M4 Max, in headless Chrome; no figure is from a phone.

- **A first sync** of the Preprod test wallet A: 25 requests, 5 PIR calls, 2.49 MB up, 5.71 MB down, in 1.24 s from a
  server on the same machine; 4.55 s from the public Preprod server (2026-12-02).
- **The scan on the GPU**: 2.27 µs an entry with WebGPU against 91 µs on 8 CPU threads, a file of 75,000 entries;
  1.84 µs an entry with WebGPU at 1,000,000 (2026-11-27).
- **A transfer proved in the page** on Preprod, 1 pssUSD from test wallet A: 4 proofs in 55.1 s with 8 threads (a
  Zswap spend 24.1 s, two Zswap outputs 13.2 and 12.4 s, a Dust spend 5.3 s), the prover's memory at 580 MiB, and
  the public node would take it (2026-12-02). With 2 threads the 3 proofs of the test transfer take 58.7 s, against
  49.8 to 56.0 s with 8.
- **The same transfer at a proof server** on the same machine: 4 proofs in 2.4 to 3.1 s (2026-12-02).
- **A transfer sent from the page** (2026-12-02, 1 pssUSD between two test wallets on Preprod): 78.8 s from Send now
  to the outcome, its 4 proofs 57.5 s of it; in a block 5.1 s after the submission, final 17.3 s after it.
- **A transfer submitted** from the command line (`scripts/send.ts --submit`, 2026-11-28): in a block 1.9 s after the
  submission, final 16.5 s after it.

Every figure, with its date and what it ran against: [docs/measured.md](docs/measured.md).

## Tests

`npm test` runs 152 unit tests in Node: UmbraDB's vectors against this client; the syncs, the updates, the following
of new heights and a transfer's pieces against a stand-in module and socket; the unshielded outputs, their topic and
an unshielded transfer's offer and signatures against a mock of `mod-unshielded`; the proving material's checks and
the prover's handling of its worker; the connector page, its methods and approvals, and the dApp's shim joined by two
stand-in windows. `npm run typecheck` checks the
types. Scripts sync a wallet from a real server in Node and in headless Chrome, compare its reading with a reference
wallet's, and prove a transfer in the page for the node's verdict without submitting it. No test types a test
wallet's words: a script reads them from an
environment variable and hands them to the wallet in memory. Each kind of test, the scripts and what no test covers:
[docs/tests.md](docs/tests.md).

## Known issues

- **Experimental**: tested on Preprod only, not audited.
- **The key is not kept**: the words are typed at each session. Keeping a key in a browser would need it wrapped by a
  passkey or a password, which is not built.
- **A transfer takes about a minute to prove in the page** on a laptop, some 20 times a proof server's time on the
  same machine; the prover's memory reaches about 0.6 GiB. No phone's browser was tried.
- **The prover needs a cross-origin isolated page** (two headers on every answer) and a browser with WebAssembly
  threads; without them a proof server can be set in Config. `npm run build:static` writes the headers for Cloudflare
  Pages and Netlify only; that build was served by a file server on a laptop, not by either host.
- **The prover's module is built from source**, with a pinned nightly Rust toolchain: no package of it is published.
- **One transfer was sent from the page**, on Preprod from headless Chrome on a laptop; the failures of a
  submission (an expired root, a node that does not answer) were seen only against a stand-in node.
- **The wallet was checked against a server of UmbraDB's `main` at `07fe2633`**, which names its routes and topics
  by area (`/shielded/…`, `/dust/…`, `/unshielded/…`, `/chain/parameters`; `shielded.generations`,
  `dust.generations`, `unshielded.changes`). A server that names its routes by module (`/mod-shielded/…`) answers
  `404` to each of these routes, and no sync is reported as failed: the page shows shielded tokens and Dust as
  Unavailable and the unshielded outputs as what an earlier read held, and a dApp still gets the saved shielded and
  Dust balances from the connector.
- **The public server answers the dev server's own origins only** (port 10572); a page on another origin reaches it
  through the forwarded path `/umbra`.
- **Run in Chrome on macOS only.** Without WebGPU the first sync's scan runs on the CPU's threads, about 40 times
  slower an entry.
- **One wallet key** (account 0, index 0) and one server; a wallet that changes servers syncs from nothing.
- **Unshielded tokens were read from three local servers, not followed by a wallet.** Against UmbraDB pull request
  151 at `f0b622d` on Preprod, Preview and Mainnet: every page of `outputs`, `changes`, the filtered subscription's
  acknowledgement and frames with no message of the address; and test wallet A's unshielded outputs and balances on
  Preprod (see `docs/tests.md`). A frame that carries the wallet's changes and an incomplete message were seen against
  a mock only. No unshielded transfer was proved, given to a node for its verdict or submitted. In a page, the
  unshielded card and Send's review were seen with made-up rows from a local stand-in, with no WebSocket.
- **Not built**: several token types in one transfer, a fee from two Dust coins when one does not
  hold it, a history beyond where a coin was spent and the transfers this browser sent.
- **Three token names**: a table of three Preprod test tokens; any other token type shows its first bytes and base
  units.
- **At a phone's width, with a wallet open**, the header's title is cut short ("UmbraDB PIR Wal…").

## Related repositories

| Repository | What it holds |
|---|---|
| [universal-gpu-reinspire-client](https://github.com/midnight-experiments/universal-gpu-reinspire-client) | The Rust library whose builds this page loads: the IPIR+SP client's WebAssembly, the scan kernel, the WebGPU scan |
| [umbra-ios-client](https://github.com/midnight-experiments/umbra-ios-client) | The iOS wallet, which ports this wallet's sync, screens and transfer, keeps its key in the Keychain and proves on the phone |
| [umbra-android-client](https://github.com/midnight-experiments/umbra-android-client) | Android: the same Rust client, over its library |
| [ios-shielded-umbra-sync](https://github.com/midnight-experiments/ios-shielded-umbra-sync) | The earlier iOS app, whose features this wallet first followed |
| [umbradb](https://github.com/midnightntwrk/umbradb) | UmbraDB: the server, the private-sync documents, the client library and the test vectors |

## Licence

Licensed under the Apache License, Version 2.0 ([`LICENSE`](LICENSE)). [`NOTICE`](NOTICE) names what the repository
holds of others and what the page loads of others.
