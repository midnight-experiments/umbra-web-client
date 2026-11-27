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
