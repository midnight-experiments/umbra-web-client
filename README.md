# umbra-web-client

UmbraDB PIR Wallet: a web wallet for Midnight that syncs its shielded tokens and Dust from an
[UmbraDB](https://github.com/midnightntwrk/umbradb) server by private information retrieval, in a browser page.

<img src="docs/wallet.png" width="300" alt="The Wallet screen of a synced Preprod test wallet: the bar of Wallet, Receive, Send, Details and Config, the Dust total, the shielded tokens, the height at the top right">

- **Private sync**: the server never learns which coins are the wallet's.
- **Keys in the page's memory only**: the wallet's words are typed at each session, never stored and never sent.
- **Proofs made in the page**: a transfer is proved in the page in about a minute on a laptop, or at a proof server
  of one's own in a few seconds.
- **Unshielded tokens by address**: read from a server that serves them. That read is not private: it names the
  address, which is public on chain.
- **A dApp's wallet**: a dApp's page reaches the wallet through the DApp Connector API 4.1.0.
- **Experimental**: built and tested on Midnight's Preprod network, not audited, not for real funds.

## What it does

| | |
|---|---|
| Create or restore | 24 new words shown once, or a wallet restored from its mnemonic or a Zswap seed |
| Private sync | Shielded tokens and Dust, read at one block height and followed as new blocks arrive |
| Unshielded tokens | The balance of each token type at the wallet's unshielded address |
| Receive | The shielded, unshielded and Dust addresses |
| Send | A shielded or an unshielded token to an address: reviewed, proved, checked with a Midnight node, submitted |
| Details | Each sync request by request, the transfers sent, the prover |
| Config | The servers, the prover, the network and the sync's settings; Logout |

| | | | |
|---|---|---|---|
| <img src="docs/app/03-wallet.png" width="180" alt="The Wallet screen: the Dust total and one row a shielded token"> | <img src="docs/app/11-send-review.png" width="180" alt="Send's review: the amount, the coin it would spend, the change, what the proofs take in this page, Send now"> | <img src="docs/app/12-send-proving.png" width="180" alt="A transfer being sent: its steps, the proofs counted as they are made, Cancel"> | <img src="docs/app/18-config.png" width="180" alt="Config: the UmbraDB server, the prover in this page and its proving material"> |
| Wallet | Send's review | Proving in the page | Config |

Every screenshot is in [docs/screens.md](docs/screens.md).

## Quick start

Needs Node 24 and a browser; Chrome on macOS is the one it was run in.

```sh
git clone https://github.com/midnight-experiments/umbra-web-client
cd umbra-web-client
npm ci --ignore-scripts
npm run dev          # the page: http://127.0.0.1:10572/
```

The defaults are public Preprod servers and the prover in the page, so a wallet syncs and sends with no address typed.
The first transfer downloads the prover's proving material once: 12 public files, 29.95 MB.

Servers of one's own are typed in Config, or given to the dev server:

```sh
UMBRA_SERVER=http://127.0.0.1:10540 MIDNIGHT_NODE=ws://<node>:9944 npm run dev
```

[docs/running.md](docs/running.md) covers a proof server in place of the page's prover, a server on another origin, the
headers the page needs, and a build for a host that only serves files.

## Configuration

Settings are changed on the Config screen and kept in the browser's local storage. The ones changed first:

| Setting | Default | What it does |
|---|---|---|
| UmbraDB server | `https://preprod-umbradb.zkdojo.com` | The private-sync server |
| Midnight Node RPC | `wss://preprod-rpc.zkdojo.com` | Where a transfer is checked and submitted |
| Prover | In this page | Where a transfer is proved: in the page, or at a proof server of one's own |
| Network | Preprod | Preprod, Preview, Mainnet or Undeployed |
| Wallet's start date | Empty | A first sync reads the files from about that day on |
| Padding of the PIR calls | `pow2` | The count each PIR call is padded to with dummy requests |

Every setting: [docs/configuration.md](docs/configuration.md).

## UmbraDB server configuration

The UmbraDB server the wallet reads from needs these modules in its configuration:

| Module | Needed for |
|---|---|
| `mod-shielded` | Shielded tokens |
| `mod-dust` | Dust, and so the fee of any transfer |
| `core-ledger-parameters` | Any transfer |
| `mod-unshielded` | Unshielded tokens; optional |
| `mod-chain` | A dApp, through the connector page |

A part whose module the server lacks shows as unavailable, and the rest still syncs.
[docs/server.md](docs/server.md) lists the routes and topics the wallet uses, and UmbraDB's
[reaching-a-server.md](https://github.com/midnightntwrk/umbradb/blob/main/docs/private-sync/reaching-a-server.md) says
how to run a server.

## How the privacy works

The wallet downloads the same public files as every wallet, finds its own coins in the page, and reads their records
through PIR calls: encrypted requests the server cannot read, padded with dummies.

- **The server learns** the address and times of the requests, the heights read, how much of each file the wallet
  already held, and the padded count of each PIR call.
- **The server does not learn** the wallet's keys, its shielded and Dust addresses, which coins are the wallet's, its
  shielded and Dust balances, or whom it pays.
- **Unshielded tokens are not private**: reading them names the wallet's unshielded address to the server.

Each kind of request and what it reveals: [docs/privacy.md](docs/privacy.md).

## Sending

Send takes a token, an address and an amount. Review shows what the transfer would spend and makes no request. Send
now then builds the transfer, pays its fee in Dust, proves it in the page, asks the node's verdict and submits it;
Cancel works until the submission starts. Each step, the prover, and what leaves the page:
[docs/sending.md](docs/sending.md).

## The connector page

A dApp's page frames the wallet's `connector.html` and bundles a small shim that puts the wallet in `window.midnight`.
The keys stay on the wallet's origin, and the user approves the connection and each transaction the wallet builds.

```sh
npm run dev:port -- 10610     # the connector page: http://127.0.0.1:10610/connector.html
```

The methods, the approvals and the headers the wallet's origin must send: [docs/connector.md](docs/connector.md).

## How it is built

TypeScript, served by Vite, with no framework: the wallet runs in a Web Worker and the page draws what the worker
reports. It uses UmbraDB's private-sync client library, the IPIR+SP client and WebGPU scan of
[universal-gpu-reinspire-client](https://github.com/midnight-experiments/universal-gpu-reinspire-client), the Midnight
ledger (`@midnightntwrk/ledger-v9`) and the ledger's prover built for WebAssembly.
[docs/library.md](docs/library.md) describes each part and where its files are.

## Benchmarks

On an Apple M4 Max, in headless Chrome:

| | |
|---|---|
| A first sync of a Preprod test wallet, from the public server | 4.55 s |
| The scan of the commitments file | 2.27 µs an entry with WebGPU, 91 µs on 8 CPU threads |
| A transfer's 4 proofs in the page, with 8 threads | 55.1 s |
| The same 4 proofs at a proof server | 2.4 to 3.1 s |

Every figure, with its date and what it ran against: [docs/measured.md](docs/measured.md).

## Tests

```sh
npm test            # the unit tests, in Node; nothing else needs to run
npm run typecheck
```

Scripts also sync a wallet from a real UmbraDB server and check a transfer with a Midnight node without submitting it.
[docs/tests.md](docs/tests.md) lists each kind of test, its command, what it needs, and what no test covers.

## Known issues

- **Experimental**: tested on Preprod only, not audited.
- **The key is not kept**: the words are typed at each session.
- **Run in Chrome on macOS only**; no phone's browser was tried.
- **One wallet key and one server**; a wallet that changes servers syncs from nothing.
- **Not built**: several token types in one transfer, a fee from two Dust coins, a full history.

The full list: [docs/known-issues.md](docs/known-issues.md).

## Related repositories

| Repository | What it holds |
|---|---|
| [umbradb](https://github.com/midnightntwrk/umbradb) | The server, its private-sync documents and its client library |
| [universal-gpu-reinspire-client](https://github.com/midnight-experiments/universal-gpu-reinspire-client) | The Rust library behind the IPIR+SP client and the scan |
| [umbra-ios-client](https://github.com/midnight-experiments/umbra-ios-client) | The iOS wallet |
| [umbra-android-client](https://github.com/midnight-experiments/umbra-android-client) | The Android wallet |
| [ios-shielded-umbra-sync](https://github.com/midnight-experiments/ios-shielded-umbra-sync) | The earlier iOS app |

## Licence

Licensed under the Apache License, Version 2.0 ([`LICENSE`](LICENSE)). [`NOTICE`](NOTICE) names what the repository
holds of others and what the page loads of others.
