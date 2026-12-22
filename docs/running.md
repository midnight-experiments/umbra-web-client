# Running the page

The defaults, a proof server in place of the page's prover, servers of one's own, the headers the page needs, and a
build for a host that only serves files. Every setting is in [configuration.md](configuration.md).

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
([docs/library.md](library.md#the-dev-server-and-its-addresses)). UmbraDB's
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

**A build for another network or other servers** names them, and they become Config's defaults. A static build calls
them as given, since its host forwards nothing:

```sh
UMBRA_NETWORK=preview UMBRA_SERVER=https://<umbradb> MIDNIGHT_NODE=wss://<node> PROOF_SERVER=https://<proof server> npm run build:static
```

`UMBRA_NETWORK` is `preprod` (the default), `preview`, `mainnet` or `undeployed`. The UmbraDB server must serve
`mod-shielded`, `mod-dust` and `mod-unshielded` for that network and allow the page's origin. A browser that
already holds settings keeps them: "Restore Default Settings" in Config takes the build's.
