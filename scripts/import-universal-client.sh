#!/usr/bin/env bash
# Copies what the Rust repository builds for the Web into vendor/universal-client/, unchanged:
#
#   ipir-sp-client.wasm   the IPIR+SP client (with its .sha256)
#   pss-kernel.wasm       the scan kernel (with its .sha256)
#   scan/web/             the kernel's wrapper and the reader of the encryption secret key
#   scan/webgpu/          the scan on WebGPU
#   COMMIT                the Rust repository's commit
#
#   scripts/import-universal-client.sh [path to universal-gpu-reinspire-client]
#
# The path defaults to RUST_CLIENT, then to ../universal-gpu-reinspire-client. Its dist/web/ is made by its
# scripts/build-web.sh, which this script does not run. Before anything is copied, each WebAssembly is checked against
# the digest beside it and against the digest this repository's code refuses to load another for: the wallet's
# IPIR_CLIENT_WASM (src/lib/umbradb.ts) and the kernel wrapper's own. A new build of the IPIR+SP client is imported
# with that constant changed to its digest in the same commit.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
RUST="$(cd "${1:-${RUST_CLIENT:-$HERE/../universal-gpu-reinspire-client}}" && pwd)"
SRC="$RUST/dist/web"
OUT="$HERE/vendor/universal-client"
[[ -f "$SRC/ipir-sp-client.wasm" && -f "$SRC/pss-kernel.wasm" && -d "$SRC/scan" ]] || {
  echo "$SRC is not built: run scripts/build-web.sh in $RUST" >&2
  exit 1
}
sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
for name in ipir-sp-client pss-kernel; do
  [[ "$(sha256 "$SRC/$name.wasm")" == "$(cut -d' ' -f1 "$SRC/$name.wasm.sha256")" ]] || {
    echo "$SRC/$name.wasm does not match its .sha256" >&2
    exit 1
  }
done
grep -q "IPIR_CLIENT_WASM = \"$(sha256 "$SRC/ipir-sp-client.wasm")\"" "$HERE/src/lib/umbradb.ts" || {
  echo "the IPIR+SP WebAssembly is not the one the wallet loads (IPIR_CLIENT_WASM in src/lib/umbradb.ts)" >&2
  exit 1
}
grep -q "\"$(sha256 "$SRC/pss-kernel.wasm")\"" "$SRC/scan/web/kernel.ts" || {
  echo "the scan kernel is not the one its wrapper loads (scan/web/kernel.ts)" >&2
  exit 1
}
rm -rf "$OUT"
mkdir -p "$OUT"
cp "$SRC/ipir-sp-client.wasm" "$SRC/ipir-sp-client.wasm.sha256" "$SRC/pss-kernel.wasm" "$SRC/pss-kernel.wasm.sha256" "$SRC/COMMIT" "$OUT/"
cp -R "$SRC/scan" "$OUT/scan"
echo "imported universal-gpu-reinspire-client $(cat "$OUT/COMMIT") into $OUT"
