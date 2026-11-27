# The scan on WebGPU

`device.ts`, `field.ts`, `scan-wgsl.ts`, `scan.ts` and `scanner.ts` are the WebGPU ownership test of UmbraDB's earlier
private shielded sync proof of concept (`examples/private-shielded-sync/gpu/` on the branch `poc-dust-sync` of
`midnightntwrk/umbradb`, commit `4f362386`), copied unchanged; `poseidon-constants.json` is that example's
`test/fixtures/poseidon-constants.json` (the round constants and MDS matrix of `midnight-circuits` 7.3.0, Apache-2.0).
There the kernel was checked byte for byte against the CPU kernel on 86,384 entries, with entries for every refusal.

Here it tests the entries of `file/commitments`, whose 36 bytes are the same as that proof of concept's scan entries.
Before the wallet uses it, `../scan/gpu.ts` runs it on a known file (`self-test.ts`, from the documents' vectors), and
every match it gives is confirmed by the CPU kernel before it becomes a candidate.
