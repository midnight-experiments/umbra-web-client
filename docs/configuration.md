# Configuration

Every setting of the Config screen, and Logout.

Config's settings are kept in the browser's local storage; Save Changes applies them (with a wallet open, Save Changes
and Sync, with the keys the page holds), and Restore Default Settings brings the defaults back. Nothing in them is
secret.

| Setting | Default | What it does |
|---|---|---|
| UmbraDB server (base URL) | `https://preprod-umbradb.zkdojo.com` | The private-sync server. Test asks it, as typed, for its height, manifests and topics |
| Prover | In this page (WebAssembly) | Where a transfer is proved: in the page, or at an external proof server |
| Proving material (base URL) | The page's own path `/srs` | With the page's prover: where its 12 public files are downloaded from, once. Test reads the smallest and checks its hash |
| Threads of the page's prover | The processors the browser reports, 8 at most | The size of the prover's pool |
| Largest dApp circuit in this page (2^n rows) | 17, the largest | With the page's prover: a dApp's circuit above this size, or one the page cannot prove, goes to the proof server below |
| Proof server (base URL) | The page's own path `/prover` | With an external proof server: its address. It is given the coins' secret keys, so it must be the user's own. Test asks its version and readiness |
| Midnight Node RPC | `wss://preprod-rpc.zkdojo.com` | Where a transfer's root is checked, its verdict asked and the transfer submitted. Empty: nothing can be sent. Test asks its chain, genesis and finalized height |
| Network | Preprod | Preprod, Preview, Mainnet or Undeployed: the addresses' prefix, and for Preprod the genesis it brings |
| Genesis expected | Preprod's | A server that names another genesis is refused. Empty takes the server's |
| Wallet's start date | Empty | A first sync reads the files from about that day on. Empty reads every file from its start |
| Scan of the commitments file | WebGPU, or the CPU's threads without it | Also "WebGPU only" and "The CPU's threads only". The GPU is used only after a known scan passed on it |
| Padding of the PIR calls | `pow2` | To each table of a call, whose full count is 32 while the name has one table: `full` (always the full count), `pad8` (8, or the full count), `pad4` (4, 16, or the full count), `pow2` (the next power of two), `none` (the exact count) |
| Keep what is synced in this browser | On | The synced files kept in IndexedDB (never the key), so the next sync reads only what is new |
| Follow new heights | On | The server's WebSocket of new heights, while the page is open |
| Blocks to wait before reading what the scan found | 0 | The delay before an update reads privately what it found; 0 reads it at once |

A default is the address the dev server or the build was started with (`UMBRA_SERVER`, `MIDNIGHT_NODE`,
`PROOF_SERVER`) when one was given, and the network `UMBRA_NETWORK` names ([running.md](running.md)). Logout, in Config under "This wallet", asks first, stops what runs with no server waited for, and deletes the
wallet's key from the page and everything synced for it from the browser; the settings stay. It waits while a transfer
is being submitted.
