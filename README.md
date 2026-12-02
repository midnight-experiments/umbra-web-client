# umbra-web-client

UmbraDB PIR Wallet: a web wallet for Midnight that syncs its shielded tokens and Dust from an
[UmbraDB](https://github.com/midnightntwrk/umbradb) server by private information retrieval, in a browser page.

<img src="docs/wallet.png" width="300" alt="The Wallet screen of a synced Preprod test wallet: the bar of Wallet, Receive, Send, Details and Config, the Dust total, the shielded tokens, the height at the top right">

- **Private sync**: the wallet downloads the same public files as every wallet, finds its own coins in the page, and
  reads their records through padded PIR calls; the server never learns which coins are the wallet's.
- **Keys in the page's memory only**: the wallet's words are typed at each session and handed to a Web Worker; they
  are never stored, and never sent to the UmbraDB server or the node.
- **Proofs at a proof server of one's own**: a transfer is proved by a Midnight proof server the user runs, which is
  given the coins' secret keys. The page has no prover.
- **Experimental**: built and tested on Midnight's Preprod network, not audited, not for real funds.

## What it does

| | |
|---|---|
| Create or restore | 24 new words shown once, or a wallet restored from its mnemonic (12 to 24 words) or a 32-byte Zswap seed in hex. The words are hidden as dots until the eye shows them |
| Private sync | Shielded tokens and Dust synced from an UmbraDB server, every file read at one block height; new heights followed over the server's WebSocket |
| Receive | The shielded, unshielded and Dust addresses, each with a copy button |
| Send | A shielded token to a shielded address, typed or picked from the address book; reviewed, proved at the user's proof server, checked with a Midnight node, then submitted to it |
| Details | Each sync phase by phase with every request the server received, the WebSocket, the transfers sent, the tables' sizes, the scan, the ledger parameters |
| Config | The three addresses, each with Test; the network, the start date, the scan, the padding of the PIR calls, the following of new heights; Logout |

| | | | |
|---|---|---|---|
| <img src="docs/app/03-wallet.png" width="180" alt="The Wallet screen: the Dust total and one row a shielded token"> | <img src="docs/app/10-send-review.png" width="180" alt="Send's review: the amount, the fee, the coin spent, the node's verdict, Send now, the steps with their times"> | <img src="docs/app/12-details-last-full-sync.png" width="180" alt="Details: the last full sync phase by phase"> | <img src="docs/app/13-config.png" width="180" alt="Config: the UmbraDB server, the proof server and the Midnight node, each with Test"> |
| Wallet | Send's review | Details | Config |

Every screen is in [docs/screens.md](docs/screens.md).

## Quick start

Needs Node 24 and a browser; Chrome on macOS is the one it was run in.

```sh
git clone https://github.com/midnight-experiments/umbra-web-client
cd umbra-web-client
npm ci --ignore-scripts
npm run dev                                          # the page: http://127.0.0.1:10572/
```

**The default servers** are public Preprod servers, so a wallet syncs with no address typed:

| | Default |
|---|---|
| UmbraDB server | `https://preprod-umbradb.zkdojo.com` |
| Midnight node | `wss://preprod-rpc.zkdojo.com` |
| Proof server | The page's own path `/prover`, which the dev server forwards to `http://127.0.0.1:10573` |

**To send as well**, run a proof server of the chain's ledger release on this machine. There is no public one: it is
given the coins' secret keys.

```sh
docker run -d --name web-wallet-proof-server -p 127.0.0.1:10573:6300 midnightntwrk/proof-server:9.0.0
```

**Servers of one's own** are typed in Config, or given to the dev server, which makes them Config's defaults:

```sh
UMBRA_SERVER=http://127.0.0.1:10540 PROOF_SERVER=http://127.0.0.1:10573 MIDNIGHT_NODE=ws://<node>:9944 npm run dev
```

An UmbraDB server answers a page on another origin only when its `apiCorsOrigins` setting allows the page's origin;
the public one allows `http://127.0.0.1:10572` and `http://localhost:10572`. For a server that does not, the dev server
forwards the page's own paths `/umbra`, `/prover` and `/midnight-node`
([docs/library.md](docs/library.md#the-dev-server-and-the-three-addresses)). UmbraDB's
[reaching-a-server.md](https://github.com/midnightntwrk/umbradb/blob/main/docs/private-sync/reaching-a-server.md) says
how to run a server.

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

What the server learns: the address and times of the requests, the heights read, how far into each file the wallet
already held (at a first sync with a start date, about that date), and how many requests each PIR call carried (the
padding hides the exact count, except with `none`). An update between syncs that finds nothing sends no PIR call, so a
call after an update shows that something was found; Config's delay moves that read later. What it does not learn: the
wallet's keys and addresses, which coins and records are the wallet's, its balances, and whom it pays.

The wallet's secret (its mnemonic or Zswap seed) stays in the memory of the page's Web Worker: it is typed again at
each session, and a reload or Logout drops it. What a sync reads is public chain data, kept in the browser's IndexedDB
under a digest of the wallet's public keys; Logout deletes it. Beyond the three servers of Config the page asks no
one for anything: its font is served from its own origin, and it sends no referrer.

UmbraDB's [private-sync documents](https://github.com/midnightntwrk/umbradb/blob/main/docs/private-sync/README.md)
describe the files, the calls and what each one reveals.

## Configuration

Config's settings are kept in the browser's local storage; Save Changes applies them (with a wallet open, Save Changes
and Sync, with the keys the page holds), and Restore Default Settings brings the defaults back. Nothing in them is
secret.

| Setting | Default | What it does |
|---|---|---|
| UmbraDB server (base URL) | `https://preprod-umbradb.zkdojo.com` | The private-sync server. Test asks it, as typed, for its height, manifests and topics |
| Proof server (base URL) | The page's own path `/prover` | Where a transfer is proved. It is given the coins' secret keys, so it must be the user's own. Test asks its version and readiness |
| Midnight Node RPC | `wss://preprod-rpc.zkdojo.com` | Where a transfer's root is checked, its verdict asked and the transfer submitted. Empty: nothing can be sent. Test asks its chain, genesis and finalized height |
| Network | Preprod | Preprod, Preview, Mainnet or Undeployed: the addresses' prefix, and for Preprod the genesis it brings |
| Genesis expected | Preprod's | A server that names another genesis is refused. Empty takes the server's |
| Wallet's start date | Empty | A first sync reads the files from about that day on. Empty reads every file from its start |
| Scan of the commitments file | WebGPU, or the CPU's threads without it | Also "WebGPU only" and "The CPU's threads only". The GPU is used only after a known scan passed on it |
| Padding of the PIR calls | `pow2` | `full` (always 32 requests), `pad8` (8 or 32), `pad4` (4, 16 or 32), `pow2` (the next power of two), `none` (the exact count) |
| Keep what is synced in this browser | On | The synced files kept in IndexedDB (never the key), so the next sync reads only what is new |
| Follow new heights | On | The server's WebSocket of new heights, while the page is open |
| Blocks to wait before reading what the scan found | 0 | The delay before an update reads privately what it found; 0 reads it at once |

A default is the address the dev server was started with (`UMBRA_SERVER`, `PROOF_SERVER`, `MIDNIGHT_NODE`) when one was
given. Logout, in Config under "This wallet", asks first, stops what runs with no server waited for, and deletes the
wallet's key from the page and everything synced for it from the browser; the settings stay. It waits while a transfer
is being submitted.

## How it is built

TypeScript, served by Vite; the page has no framework. The wallet runs in a Web Worker and the page draws what the
worker reports.

- **The page** (`index.html`, `src/ui/`): the screens Wallet, Details and Config, the sheets Receive and Send, drawn
  from the worker's state. Styled with the Midnight design system's tokens.
- **The wallet** (`src/worker.ts`, `src/wallet.ts`): the keys, the shielded and Dust syncs, the following of new
  heights, the reports of what each sync cost, the transfers.
- **UmbraDB's private-sync client library** (`vendor/umbradb/`), copied unchanged from UmbraDB: the table layout, the
  manifest, the record formats, the Merkle paths, the IPIR+SP client's TypeScript layer, and the test vectors.
- **The IPIR+SP client and the scan** (`vendor/universal-client/`): the WebAssembly and the WebGPU scan built by
  [universal-gpu-reinspire-client](https://github.com/midnight-experiments/universal-gpu-reinspire-client), copied
  unchanged.
- **The Midnight ledger** (`@midnightntwrk/ledger-v9`, from npm): the coins' decryption, the transfer's parts, the
  fee, the well-formedness check.

| Path | What |
|---|---|
| `index.html`, `src/ui/` | The page |
| `src/worker.ts`, `src/wallet.ts` | The wallet in a Web Worker |
| `src/sync/` | Each module's sync and update, the files read as of a height and checked against their `ETag` |
| `src/pir/`, `src/net/`, `src/lib/` | The masks file and a PIR call; the requests, their refusals and their meter; the file `etag` |
| `src/scan/` | The scan: a pool of workers over the CPU kernel, and the check a GPU passes before the WebGPU scan is used |
| `src/send/` | A transfer: the coins and paths, the Dust fee, the proof server, the node, the address book |
| `src/platform/`, `src/storage/` | What differs between a browser (IndexedDB, WebGPU) and Node (memory, worker threads) |
| `scripts/` | A sync, a transfer and the page from the command line; the two scripts that copy the vendored parts in |
| `test/` | The unit tests and their stand-in module and socket |
| `vendor/` | `umbradb/`, `universal-client/`, `midnight-design-system/`: copied in, each with where it comes from |
| `docs/` | [library.md](docs/library.md), [measured.md](docs/measured.md), [tests.md](docs/tests.md), [screens.md](docs/screens.md), `app/` (the screenshots) |
| `round-trip.html`, `ps-wasm.mjs`, `node-run.mjs` | The round trip of the IPIR+SP client against the Rust repository's test server |
| `LICENSE`, `NOTICE` | The licence, and what the repository holds or loads of others |

[docs/library.md](docs/library.md) describes each part: the page's screens, a sync step by step, updates and following,
what is kept, the transfer and the node's client.

## Sending and proving

Send takes a shielded token, an address (typed, pasted or picked from the address book) and an amount (a dot or a
comma as its decimal separator). Opening Send starts a sync, and Review waits for it. **Review** then runs:

1. **Sync**, only when the last sync is more than 3 minutes old;
2. **Coins and paths**: the coins the transfer spends and their Merkle paths, the payment and the change;
3. **Fee in Dust**, from one of the wallet's Dust chains. The review is on screen after this step, about 0.2 s in;
4. **Root against the node**: the node's Zswap root at the last sync's block is the one the coins' paths lead to;
5. **Proofs**, at the proof server: one a coin spent, one a new coin, one for the Dust spend;
6. **Check**: the proved transaction is well-formed under the ledger parameters in force;
7. **Node's verdict**, asked without submitting.

When they pass, the button reads **Send now**, which submits the transaction and follows it into a block and to
finality. Nothing is sent before it is pressed.

Each step shows its state, its time and a note. A node that does not answer within 20 seconds fails its step. A verdict
that names a state the chain has moved past (an expired root, a Dust time or an intent's time to live) is said, and
the transfer is synced, built and proved again, three builds at most. Cancel stops the checks before their next step.
The sheet stays open from Send now to the submission's end, then says what came of it. The coins spent show as sent
until a sync sees them spent, and the transfer's record stays in Details, Transfers sent.

**What leaves the page**: to the proof server, the transaction's parts with the coins' secret keys and the Dust
secret key, which is why it must be the user's own; to the node, its genesis and root questions and the proved
transaction (for its verdict, then the submission); to the UmbraDB server, the sync's requests and none for the
transfer.

## Measured

On an Apple M4 Max, in headless Chrome; no figure is from a phone.

- **A first sync** of the Preprod test wallet A: 25 requests, 5 PIR calls, 2.49 MB up, 5.71 MB down, in 1.24 s from a
  server on the same machine; 4.55 s from the public Preprod server (2026-12-02).
- **The scan on the GPU**: 2.27 µs an entry with WebGPU against 91 µs on 8 CPU threads, a file of 75,000 entries;
  1.84 µs an entry with WebGPU at 1,000,000 (2026-11-27).
- **A transfer's review** on Preprod, 1 pssUSD from test wallet A: 4 proofs in 2.5 to 3.1 s at a proof server on the
  same machine, the public node's verdict in 1.1 to 1.2 s, the checks passed about 5 s after the review showed
  (2026-12-02).
- **A transfer submitted** from the command line (`scripts/send.ts --submit`, 2026-11-28): in a block 1.9 s after the
  submission, final 16.5 s after it.

Every figure, with its date and what it ran against: [docs/measured.md](docs/measured.md).

## Tests

`npm test` runs 89 unit tests in Node: UmbraDB's vectors against this client, and the syncs, the updates, the
following of new heights and a transfer's pieces against a stand-in module and socket. `npm run typecheck` checks the
types. Scripts sync a wallet from a real server in Node and in headless Chrome, compare its reading with a reference
wallet's, and take a transfer to its review. No test types a test wallet's words: a script reads them from an
environment variable and hands them to the wallet in memory. Each kind of test, the scripts and what no test covers:
[docs/tests.md](docs/tests.md).

## Known issues

- **Experimental**: tested on Preprod only, not audited.
- **The key is not kept**: the words are typed at each session. Keeping a key in a browser would need it wrapped by a
  passkey or a password, which is not built.
- **A transfer needs a proof server of the user's own**, which is given the coins' secret keys; the page has no prover.
- **No transfer was submitted from the page**: Send now was pressed only against a stand-in node. The same code
  submitted one from the command line.
- **The server must be of UmbraDB's build `96998ed9` or later**, a test build with changes not yet on UmbraDB's `main`:
  an earlier server gives other `ETag`s and has no route as of a height.
- **The public server answers the dev server's own origins only** (port 10572); a page on another origin reaches it
  through the forwarded path `/umbra`.
- **Run in Chrome on macOS only.** Without WebGPU the first sync's scan runs on the CPU's threads, about 40 times
  slower an entry.
- **One wallet key** (account 0, index 0) and one server; a wallet that changes servers syncs from nothing.
- **Not built**: unshielded Night, several token types in one transfer, a fee from two Dust coins when one does not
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
