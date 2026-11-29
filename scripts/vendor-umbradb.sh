#!/usr/bin/env bash
# Copies, unchanged, the client-side files of UmbraDB's private sync into vendor/umbradb/:
#   the table layer, the Merkle library, the ledger hash helper, the IPIR+SP client's TypeScript layer, and the test
#   vectors a client runs against its own code. The IPIR+SP client's WebAssembly is not copied from UmbraDB: it comes
#   from universal-gpu-reinspire-client, which builds the same bytes (scripts/import-universal-client.sh).
#
#   scripts/vendor-umbradb.sh <path to an export of the UmbraDB commit> <commit id>
#
# An export is made with: git -C <UmbraDB> archive <commit> | tar -x -C <folder>
set -euo pipefail
SRC="$(cd "$1" && pwd)"
COMMIT="$2"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$HERE/vendor/umbradb"
rm -rf "$OUT"
copy() { mkdir -p "$OUT/$(dirname "$1")"; cp "$SRC/$1" "$OUT/$1"; }
for f in profile shape placement cells capacity manifest derive shielded dust-spends dust-first-coins changes call refusals routes index; do
  copy "src/private-sync/tables/$f.ts"
done
for f in date-map checks leb128; do copy "src/private-sync/tables/files/$f.ts"; done
for f in hash path stored tree index; do copy "src/private-sync/merkle/$f.ts"; done
for f in client index sizes wasm-digest; do copy "src/private-sync/ipir-sp/client/$f.ts"; done
copy "src/ledger/merkle-hash.ts"
copy "LICENSE"
mkdir -p "$OUT/test/private-sync"
cp -R "$SRC/test/private-sync/vectors" "$OUT/test/private-sync/vectors"
# The server's own vectors, which no client reads.
rm -rf "$OUT/test/private-sync/vectors/table-follow" "$OUT/test/private-sync/vectors/answer-at-a-height"
printf '%s\n' "$COMMIT" > "$OUT/COMMIT"
echo "vendored UmbraDB $COMMIT into $OUT"
