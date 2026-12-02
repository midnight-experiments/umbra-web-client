# The prover's test transactions

Two unproved transactions that Details' Prover section proves, to time the page's prover with nothing of a wallet in
them. They are of made-up keys (fixed seeds, the SHA-256 of a label), for the network `local-test`, and were made on
2026-12-01 with `@midnightntwrk/ledger-v9` 1.0.2 in Node, each on a synthetic ledger state built the way the ledger's
own integration tests build theirs. Nothing here belongs to a real wallet or a real network, and neither can be
submitted anywhere.

| File | What it is | Proofs |
|---|---|---|
| `zswap-transfer.unproven.bin` | A shielded coin of the ledger's test token spent: a payment to a second made-up wallet and the change back. No fee | 3: one Zswap spend, two Zswap outputs |
| `dust-spend.unproven.bin` | A Dust coin spent in an intent that pays its own fee | 1: one Dust spend |

The page reads them with `Transaction.deserialize("signature", "pre-proof", "pre-binding", bytes)`, proves them
(`prove`), binds them (`bind`) and shows the hash of what was proved.
