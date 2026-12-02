/**
 * The client-side library of UmbraDB's private sync, as vendored unchanged from the commit `vendor/umbradb/COMMIT`
 * names (`scripts/vendor-umbradb.sh`): the table layer, the Merkle library, the date map's reader, the ledger hash
 * helper and the IPIR+SP client layer.
 */

export * from "../../vendor/umbradb/src/private-sync/tables/index.js";
export { decodeDateMap, dateMapDay, dateMapPointer, type DateMap } from "../../vendor/umbradb/src/private-sync/tables/files/date-map.js";
export {
  degrade,
  GROUP_SIZE,
  NODE_BYTES,
  type GroupRoots,
  type MerklePath,
  merklePath,
  type PathOptions,
  type TreeHash,
  type TreeId,
  UpperMemo,
} from "../../vendor/umbradb/src/private-sync/merkle/index.js";
export { generationValue, ledgerTreeHash, type LedgerHashFunctions } from "../../vendor/umbradb/src/ledger/merkle-hash.js";
export {
  instantiateIpirClient,
  type IpirClient,
  type IpirRequestState,
  type IpirTableClient,
  IPIR_CLIENT_WASM_SHA256,
} from "../../vendor/umbradb/src/private-sync/ipir-sp/client/index.js";

/**
 * The SHA-256 of the IPIR+SP client's WebAssembly this wallet ships (`vendor/universal-client/ipir-sp-client.wasm`, as
 * `universal-gpu-reinspire-client` builds it), given to every load in place of the client layer's own digest
 * ({@link IPIR_CLIENT_WASM_SHA256}, the WebAssembly UmbraDB commits): the two are the same code, in another order of
 * functions. A load refuses any other bytes; `scripts/import-universal-client.sh` checks a new build against it.
 */
export const IPIR_CLIENT_WASM = "1d01ff7e4462e3d6feeef9040d848e7d16a9c58e2195034b83efe416eb102f39";
