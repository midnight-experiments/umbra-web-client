# Test fixtures

- `register.verifier` (2,313 bytes, SHA-256 `604144aea28ca5a09de6fcee9f896f106a7cabdbe1794b22dca575044a40b91a`): the verifier key of the `register` circuit of OpenZeppelin's confidential fungible token, compiled with Compact 0.36.1 (compiler `7fa3a11`), copied as the compiler wrote it. The balancing tests give it to the contract operation of the contracts they deploy and call: the ledger refuses a deploy whose operation has no verifier key.
