# The UmbraDB server

The modules of an UmbraDB server the wallet reads, what it uses of each, and what it shows when one is missing.
UmbraDB's [reaching-a-server.md](https://github.com/midnightntwrk/umbradb/blob/main/docs/private-sync/reaching-a-server.md)
says how to run a server.

| Module | Its routes | Needed | What the wallet uses |
|---|---|---|---|
| `mod-shielded` | `/shielded/…` | For shielded tokens | Its files as of a height, its PIR calls, the topic `shielded.generations` |
| `mod-dust` | `/dust/…` | For Dust, and for any transfer (the fee) | Its files as of a height, its PIR calls, the topic `dust.generations` |
| `mod-unshielded` | `/unshielded/…` | No | `GET /unshielded/outputs` and `/unshielded/changes` by address, and the topic `unshielded.changes` subscribed with the address as its filter (UmbraDB's keyed topic messages) |
| `core-ledger-parameters` | `/chain/parameters` | For a transfer | The ledger parameters: how long a path stays valid, and the fee prices |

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

A dApp that reaches the wallet through the [connector page](connector.md) also needs `mod-chain` on the server.
