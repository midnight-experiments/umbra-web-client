# How the privacy works

Each kind of request a sync sends, what the server learns from it, and where the wallet's secret and its synced data
are kept.

A sync reads every file at one block height T. The server answers three kinds of request, and a fourth when it serves
`mod-unshielded`:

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

The wallet's secret (its mnemonic or Zswap seed) stays in the memory of the page's Web Worker: it is typed again at
each session, and a reload or Logout drops it. What a sync reads is public chain data, kept in the browser's IndexedDB
under a digest of the wallet's public keys; Logout deletes it. A transfer's proofs are made in the page, so the
coins' secret keys go to no server. Beyond the addresses of Config the page asks no one for anything: its font is
served from its own origin, and it sends no referrer. The proving material's source sees one download of 12 public
files, the same for every wallet.

UmbraDB's [private-sync documents](https://github.com/midnightntwrk/umbradb/blob/main/docs/private-sync/README.md)
describe the files, the calls and what each one reveals.
