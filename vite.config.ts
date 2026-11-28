import { defineConfig } from "vite";
import wasm from "vite-plugin-wasm";

// The ledger package's browser entry imports its `.wasm` as a module; `vite-plugin-wasm` loads it. The package is
// kept out of the dependency pre-bundle, which cannot load WebAssembly.
// A browser page cannot call an UmbraDB server on another origin: the server sends no CORS headers. The dev server
// forwards `/umbra/…` (HTTP and the topics' WebSocket) to the server UMBRA_SERVER names, so the page calls its own
// origin.
//
// Sending goes the same way: `/prover/…` to the proof server PROOF_SERVER names (the user's own: it is given the
// coins' secrets), and `/midnight-node`, a WebSocket, to the node MIDNIGHT_NODE names. The node is sent no `Origin` header,
// which it would compare with its own list.
const target = process.env.UMBRA_SERVER ?? "http://127.0.0.1:10570";
const prover = process.env.PROOF_SERVER ?? "http://127.0.0.1:10573";
const node = process.env.MIDNIGHT_NODE;
type Proxied = { on(event: "proxyReqWs", handler: (request: { removeHeader(name: string): void }) => void): void };
const proxy = {
  "/umbra": { target, changeOrigin: true, ws: true, rewrite: (path: string) => path.replace(/^\/umbra/, "") },
  "/prover": { target: prover, changeOrigin: true, rewrite: (path: string) => path.replace(/^\/prover/, "") },
  ...(node === undefined
    ? {}
    : {
        "/midnight-node": {
          target: node,
          changeOrigin: true,
          ws: true,
          rewrite: (path: string) => path.replace(/^\/midnight-node/, ""),
          configure: (proxied: Proxied) => proxied.on("proxyReqWs", (request) => request.removeHeader("origin")),
        },
      }),
};

export default defineConfig({
  plugins: [wasm()],
  worker: { format: "es", plugins: () => [wasm()] },
  build: { target: "esnext" },
  optimizeDeps: { exclude: ["@midnightntwrk/ledger-v9"] },
  server: { host: "127.0.0.1", port: 10572, strictPort: true, proxy },
  preview: { host: "127.0.0.1", port: 10572, strictPort: true, proxy },
});
