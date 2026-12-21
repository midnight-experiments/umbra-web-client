# Known issues

What is missing, untested, or tested in one place only.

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
