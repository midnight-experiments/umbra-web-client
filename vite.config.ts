import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";
import wasm from "vite-plugin-wasm";

import { PUBLIC_NODE, PUBLIC_SERVER } from "./src/net/public.js";

// The ledger package's browser entry imports its `.wasm` as a module; `vite-plugin-wasm` loads it. The package is
// kept out of the dependency pre-bundle, which cannot load WebAssembly.
// An UmbraDB server answers a page on another origin only when its `apiCorsOrigins` setting allows that origin. The
// dev server forwards `/umbra/…` (HTTP and the topics' WebSocket) to the server UMBRA_SERVER names, so a page that
// calls that path of its own origin needs no such setting. With no UMBRA_SERVER it forwards to the public Preprod
// server, which allows only this dev server's own origins (port 10572).
//
// Sending goes the same way: `/midnight-node`, a WebSocket, to the node MIDNIGHT_NODE names, by default the public
// Preprod node; the node is sent no `Origin` header, which it would compare with its own list. A transfer is proved in
// the page; `/srs/…` goes to the source of the prover's public proving material, PROVING_MATERIAL, by default the
// ledger's own (`https://srs.midnight.network`), which answers no page on another origin. `/prover/…` goes to the
// proof server PROOF_SERVER names, for a wallet set to use one (the user's own: it is given the coins' secrets).
//
// The page's prover runs on threads that share one WebAssembly memory. A browser gives a page shared memory only when
// it is cross-origin isolated. The standalone page, a top-level document, is isolated by `Cross-Origin-Opener-Policy`
// and `Cross-Origin-Embedder-Policy`. The connector page (`connector.html`) is framed by a dApp's page on another
// origin: there the opener policy does not apply, and the frame is isolated when the dApp's page is, the frame is
// allowed `cross-origin-isolated`, and its own document sends `Cross-Origin-Embedder-Policy: require-corp` and
// `Cross-Origin-Resource-Policy: cross-origin` (an isolated page loads a document of another origin only when it says
// so). The three headers go on every answer: workers and their scripts take their embedder policy from their own
// response, and the resource policy opens to other origins only files that hold no secret.
const target = process.env.UMBRA_SERVER ?? PUBLIC_SERVER;
const prover = process.env.PROOF_SERVER ?? "http://127.0.0.1:10573";
const node = process.env.MIDNIGHT_NODE ?? PUBLIC_NODE;
const material = process.env.PROVING_MATERIAL ?? "https://srs.midnight.network";
const headers = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "cross-origin",
};
type Proxied = { on(event: "proxyReqWs", handler: (request: { removeHeader(name: string): void }) => void): void };
const proxy = {
  "/umbra": { target, changeOrigin: true, ws: true, rewrite: (path: string) => path.replace(/^\/umbra/, "") },
  "/prover": { target: prover, changeOrigin: true, rewrite: (path: string) => path.replace(/^\/prover/, "") },
  "/srs": { target: material, changeOrigin: true, rewrite: (path: string) => path.replace(/^\/srs/, "") },
  "/midnight-node": {
    target: node,
    changeOrigin: true,
    ws: true,
    rewrite: (path: string) => path.replace(/^\/midnight-node/, ""),
    configure: (proxied: Proxied) => proxied.on("proxyReqWs", (request) => request.removeHeader("origin")),
  },
};

// The page's default addresses in Config (`defaultAddress`, `src/net/public.ts`) are the three this server was
// started with, called directly when they are on this machine: an UmbraDB server whose `apiCorsOrigins` allows the
// page, a proof server and a node that take a browser's requests. One on another machine defaults to its proxy path
// here. One not given defaults to the public Preprod server or node, called directly; the proof server, which has no
// public one, to its proxy path.
const define = {
  __UMBRA_SERVER__: JSON.stringify(process.env.UMBRA_SERVER ?? ""),
  __PROOF_SERVER__: JSON.stringify(process.env.PROOF_SERVER ?? ""),
  __MIDNIGHT_NODE__: JSON.stringify(process.env.MIDNIGHT_NODE ?? ""),
  // The network Config starts on (preprod, preview, mainnet, undeployed); none named is Preprod. A network other
  // than Preprod has no public server or node here: UMBRA_SERVER and MIDNIGHT_NODE name them.
  __NETWORK__: JSON.stringify(process.env.UMBRA_NETWORK ?? ""),
  // Set by `npm run build:static`: a host that only serves files forwards nothing, so the addresses given are
  // Config's defaults as they are.
  __STATIC__: JSON.stringify(process.env.UMBRA_STATIC === "1"),
};

const page = (name: string): string => fileURLToPath(new URL(name, import.meta.url));

// The ZKIR v3 prover's module and its bindings, inside the installed package `@midnightntwrk/zkir-v3`, whose `exports`
// name only its two entries: `src/prove/zkir-v3.ts` instantiates the module itself, to measure its memory.
export const zkirV3 = { find: /^@zkir-v3\//, replacement: `${dirname(createRequire(import.meta.url).resolve("@midnightntwrk/zkir-v3"))}/` };

export default defineConfig({
  define,
  plugins: [wasm()],
  resolve: { alias: [zkirV3] },
  worker: { format: "es", plugins: () => [wasm()] },
  // Two pages: the standalone wallet, and the connector page a dApp frames.
  build: { target: "esnext", rollupOptions: { input: { main: page("index.html"), connector: page("connector.html") } } },
  optimizeDeps: { exclude: ["@midnightntwrk/ledger-v9"] },
  server: { host: "127.0.0.1", port: 10572, strictPort: true, proxy, headers },
  preview: { host: "127.0.0.1", port: 10572, strictPort: true, proxy, headers },
});
