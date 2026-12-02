# zkir-mt: the ledger's prover, built for WebAssembly with threads

The prover the page proves a transfer with (`src/prove/`). It is the Midnight ledger's own: the crate
`wasm-proving-demos/zkir-mt` of [midnight-ledger](https://github.com/midnightntwrk/midnight-ledger) at tag
`ledger-9.1.0.2` (commit `055e413d`), which is `midnight-zkir-wasm` plus a pool of threads
(`wasm-bindgen-rayon`). No package of it is published, so it is built from source and its output is kept here.

| File | What it is |
|---|---|
| `midnight_zkir_wasm_mt_bg.wasm` | The prover, 5,667,188 bytes (1.5 MB compressed). SHA-256 `5f1d3a552b535012a9daa5b3eab12771b2a915cf37848c2d44e2128defa9ca62`. It imports a shared memory: 27 pages at first, 65,536 at most |
| `midnight_zkir_wasm_mt.js`, `*.d.ts` | The loader `wasm-bindgen` wrote, and its types |
| `snippets/wasm-bindgen-rayon-*/src/workerHelpers.js` | The script each thread of the pool runs. It loads the package by `../../..`, so the folders stay as they are |
| `package.json` | The package's own, which names the loader as its entry: the bundler follows it from `workerHelpers.js` |

## How it was built

Built on 2026-12-02 on macOS (Apple silicon), from a copy of the checkout at the tag with one file added,
`rust-toolchain.toml`, which pins the toolchain:

```toml
[toolchain]
channel = "nightly-2026-04-23"
components = ["rust-src"]
targets = ["wasm32-unknown-unknown"]
profile = "minimal"
```

In `wasm-proving-demos/zkir-mt`, with wasm-pack 0.14.0, wasm-bindgen-cli 0.2.108 and wasm-opt (binaryen `version_117`):

```sh
RUSTFLAGS="-C target-feature=+atomics,+bulk-memory \
  -C link-arg=--shared-memory -C link-arg=--max-memory=4294967296 -C link-arg=--import-memory \
  -C link-arg=--export=__wasm_init_tls -C link-arg=--export=__tls_size \
  -C link-arg=--export=__tls_align -C link-arg=--export=__tls_base \
  --remap-path-prefix=$HOME/.cargo/registry/src=/cargo --remap-path-prefix=$HOME/.cargo=/cargo \
  --remap-path-prefix=$HOME/.rustup/toolchains=/rustup --remap-path-prefix=$PWD/../..=/midnight-ledger" \
wasm-pack build --target web --mode no-install . -- -Z build-std=panic_abort,std
```

- **The toolchain** is rustc 1.97.0-nightly (`913e4bea8`, 2026-04-22): the standard library is rebuilt with atomics
  (`-Z build-std`), which needs a nightly, and the ledger's lock file needs 1.95 or later.
- **The linker arguments** give the module a shared, imported memory. The demonstration's own script passes only
  `-C target-feature=+atomics,+bulk-memory`; with this toolchain that alone builds a module whose memory is its own,
  and the pool cannot share it.
- **`--remap-path-prefix`** keeps the building machine's folders out of the module's panic messages.
- Nothing in the ledger's source is changed.

## What the page must do for it

- Be cross-origin isolated, or the browser hides `SharedArrayBuffer`: the headers
  `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (`vite.config.ts`).
- Start the pool from inside a worker (`src/prove/prover-worker.ts`): that worker's thread waits for the pool while a
  proof runs. The pool's size is fixed once started.
- Hand it the proving material (`src/prove/material.ts`): the circuits' keys and the public parameters.

## Licence

midnight-ledger is licensed under the Apache License, Version 2.0, and so is `workerHelpers.js` (wasm-bindgen-rayon,
copyright 2022 Google Inc.). The module holds the compiled crates the ledger's prover is made of, each under the
licence its own source names.
