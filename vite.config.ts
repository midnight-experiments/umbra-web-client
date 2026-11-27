import { defineConfig } from "vite";
import wasm from "vite-plugin-wasm";

// The ledger package's browser entry imports its `.wasm` as a module; `vite-plugin-wasm` loads it. The package is
// kept out of the dependency pre-bundle, which cannot load WebAssembly.
export default defineConfig({
  plugins: [wasm()],
  worker: { format: "es", plugins: () => [wasm()] },
  build: { target: "esnext" },
  optimizeDeps: { exclude: ["@midnightntwrk/ledger-v9"] },
  server: { host: "127.0.0.1", port: 10570, strictPort: true },
});
