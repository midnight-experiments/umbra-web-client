# The scan kernel

`pss-kernel.wasm` is the Rust scan kernel of UmbraDB's earlier private shielded sync proof of concept
(`examples/private-shielded-sync/kernel/` on the branch `poc-dust-sync` of `midnightntwrk/umbradb`, commit `4f362386`),
copied unchanged with its recorded SHA-256. Its source is also public as `kernel/` of
`midnight-experiments/ios-shielded-umbra-sync`. It is built from the ledger's own crates, so its test of an entry, its
pads, its Poseidon and its coin commitment are the ledger's.

The wallet checks the bytes against `pss-kernel.wasm.sha256` before it compiles them (`src/kernel/kernel.ts`).
`src/kernel/secret-key.ts` is the same proof of concept's reader of the encryption secret key's scalar.
