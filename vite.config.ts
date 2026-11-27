import { defineConfig } from "vite";
import wasm from "vite-plugin-wasm";

// The ledger package's browser entry imports its `.wasm` as a module; `vite-plugin-wasm` loads it. The package is
// kept out of the dependency pre-bundle, which cannot load WebAssembly.
// A browser page cannot call an UmbraDB server on another origin: the server sends no CORS headers. The dev server
// forwards `/umbra/…` (HTTP and the topics' WebSocket) to the server UMBRA_SERVER names, so the page calls its own
// origin.
const target = process.env.UMBRA_SERVER ?? "http://127.0.0.1:10570";
const proxy = { "/umbra": { target, changeOrigin: true, ws: true, rewrite: (path: string) => path.replace(/^\/umbra/, "") } };

export default defineConfig({
  plugins: [wasm()],
  worker: { format: "es", plugins: () => [wasm()] },
  build: { target: "esnext" },
  optimizeDeps: { exclude: ["@midnightntwrk/ledger-v9"] },
  server: { host: "127.0.0.1", port: 10572, strictPort: true, proxy },
  preview: { host: "127.0.0.1", port: 10572, strictPort: true, proxy },
});
