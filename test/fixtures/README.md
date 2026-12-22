# Test fixtures

- `register.verifier` (2,313 bytes, SHA-256 `604144aea28ca5a09de6fcee9f896f106a7cabdbe1794b22dca575044a40b91a`): the verifier key of the `register` circuit of OpenZeppelin's confidential fungible token, compiled with Compact 0.36.1 (compiler `7fa3a11`), copied as the compiler wrote it. The balancing tests give it to the contract operation of the contracts they deploy and call: the ledger refuses a deploy whose operation has no verifier key.
- `counter/`: midnight-js's test counter, compiled with Compact 0.36.1, as the example dApp holds it (repository
  `umbra-dapp-example`, branch `00089-counter-page` at `b1b671b`, `contracts/counter/managed/`). `increment.bzkir` (102
  bytes, SHA-256 `5a47eac4…`), `increment.prover` (58,166 bytes, `6fa13f54…`), `increment.verifier` (1,353 bytes,
  `e5e72349…`) and `decrement.verifier` (1,353 bytes, a key that does not match `increment`'s) are the compiler's own
  files. `counter-deploy.unproven` (4,547 bytes) and `counter-increment.unproven`
  (634 bytes, an `increment` call at the deployed address `fa47391b…0d0b91`, TTL one hour after it was built) were built
  offline with midnight-js 5.0.1 (`createUnprovenDeployTxFromVerifierKeys`, then `createUnprovenCallTxFromInitialStates`
  on the deploy's initial state, a blank Zswap state and the initial ledger parameters, sample keys, network
  `preprod`) and serialized unproven and unbound. `bls_midnight_2p6` (12,676 bytes, `cf2ad6be…`, the hash the ledger
  lists for k = 6) is the public parameters file the circuit's 2^6 rows need, from `https://srs.midnight.network`.
- `fee-cases.json` (6,989 bytes, SHA-256 `9536817…`): the Dust fee choice's shared cases (spec 00105, F1), each a
  pool of abstract coins, a price and the coins midnight-wallet `c553042` takes with what each pays, written by
  `reference.mjs` (spec 00105's working files, `fee-cases/`), its port of midnight-wallet's selection. Copied as written;
  the Rust library tests its choice against the same file.
- `dapp-fee-cases.json` (3,697 bytes, SHA-256 `bf521511…`): the same choice's cases for a dApp's fee (spec 00105,
  Decision 6), each with the Dust the transaction already carries (`price.existing`), netted on every pass, written by
  `reference.mjs carried`. Copied as written.

Where the fixtures come from, and their licences:

| File | Origin | Licence |
|---|---|---|
| `counter/increment.bzkir`, `counter/increment.prover`, `counter/increment.verifier`, `counter/decrement.verifier` | Compact 0.36.1's output for midnight-js's test contract `testkit-js/testkit-js-e2e/src/contract/counter.compact` | midnight-js, Apache-2.0 |
| `counter/counter-deploy.unproven`, `counter/counter-increment.unproven` | Built here from that contract with midnight-js 5.0.1 and the ledger's sample keys; they hold no key of any wallet | Apache-2.0, as the contract and midnight-js |
| `counter/bls_midnight_2p6` | The public parameters (SRS) the ledger names by SHA-256 for k = 6 (`base-crypto` `data_provider.rs`), served openly at `https://srs.midnight.network`; no licence file accompanies them | Public setup material, published for every prover |
| `register.verifier` | Compact 0.36.1's output for OpenZeppelin's confidential fungible token | The source repository (`cft-client`) carries no licence file: see the run's Decisions |
| `fee-cases.json`, `dapp-fee-cases.json` | Expected results from a port of midnight-wallet `c553042`'s Dust coin choice (`packages/dust-wallet/src/v2/Transacting.ts`, `CoinsAndBalances.ts`, `packages/capabilities/src/balancer/`) onto made-up coins | midnight-wallet, Apache-2.0 |
