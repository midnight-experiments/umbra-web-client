# The connector page

The wallet as a dApp's wallet: how a dApp's page reaches it, what each method answers, and the headers the wallet's
origin must send.

The wallet can also be a dApp's wallet, through the DApp Connector API 4.1.0. The dApp's page frames the wallet's
connector page, `connector.html` on the wallet's origin (for example `http://127.0.0.1:10610/connector.html`), and a
shim the dApp bundles (`src/connector/shim.ts` with `src/connector/protocol.ts`, copied verbatim; they import nothing
else) puts the wallet under its fixed key of `window.midnight`. Each call crosses `postMessage` to the frame and back;
the keys stay on the wallet's origin. The frame is hidden until the wallet has a screen for the user.

```ts
import { installShim } from "./shim.js";
import { WALLET_KEY } from "./protocol.js";

installShim({ walletUrl: "http://127.0.0.1:10610/connector.html" });
const connected = await window.midnight[WALLET_KEY].connect("preprod");
```

The connector page answers its parent window only, and only the origin of the parent's first message; the shim takes
messages only from the frame's window and the wallet's origin. Byte arrays cross as copies, and a dApp's key material
provider crosses as a handle the wallet asks through.

| Method | What the wallet answers | Approval |
|---|---|---|
| `connect(networkId)` | Opens the wallet if none is open (the user types its words in the frame) and starts its sync; a network other than Config's is refused `InvalidRequest` naming both | Yes: the dApp's origin and the network |
| `getConfiguration` | `indexerUri` and `indexerWsUri`: `/api/v4/graphql` on Config's UmbraDB server, as `http(s)` and `ws(s)`, which UmbraDB answers with a plain refusal; `substrateNodeUri`: Config's node; `networkId`: Config's network | No |
| `getShieldedAddresses`, `getUnshieldedAddress`, `getDustAddress` | The wallet's Bech32m texts, the coin and encryption keys as the wallet SDK writes them | No |
| `getShieldedBalances`, `getDustBalance` | The last sync's, after the sync under way; `InternalError` "the wallet has not synced yet" when none passed | No |
| `submitTransaction(tx)` | Submitted to Config's node, resolved at finality or in a block; the node's refusal is `InvalidRequest` in its words | Only for a transaction this connection was not returned |
| `makeTransfer([output])` | One shielded output, built, proved, its fee paid in Dust, returned unsubmitted; more outputs, `payFees: false` or an unshielded output are refused `InvalidRequest` | Yes |
| `getConnectionStatus`, `hintUsage` | The connection and its network; `hintUsage` resolves at once | No |
| `balanceUnsealedTransaction(tx)` | A dApp's proven, unbound transaction with its fee paid in Dust by an intent of the wallet's, bound, returned unsubmitted; `payFees: false` is refused `InvalidRequest` | Yes: the contracts it deploys and calls, and the fee |
| `getProvingProvider(keyMaterialProvider)` | A proving provider whose `check` and `prove` the wallet answers, in the page's prover or at Config's proof server, with the circuit's key material asked of the dApp's provider | No |
| `getUnshieldedBalances`, `getTxHistory`, `signData`, `balanceSealedTransaction`, `makeIntent` | Refused `InvalidRequest`, "`<method>` is not implemented by the Umbra web client yet" | — |

The UmbraDB server in Config must run `mod-chain`, which answers the GraphQL path. Approvals are queued and shown one
at a time; in Chromium their buttons work only once the frame has been visible and uncovered for half a second. "Log
out" on an approval logs the wallet out as the standalone page's Logout does, and fails every call waiting, and every
later call of the connection, `Disconnected`.

## The wallet's own screens in the frame

Besides the approvals, the frame draws three screens of the wallet's own:

- **Open your wallet**: the words field `connect` waits for. "Create new wallet" under it makes 24 words in the frame,
  shows them once to be written down, and opens the wallet with them.
- **The open wallet**: its Dust, Night and shielded balances with "Sync now", and its unshielded, shielded and Dust
  addresses, each with a Copy button. The frame is hidden while no call needs a screen, so this shows only in a dApp
  page that keeps the frame on screen. Copy needs `clipboard-write` in the frame's `allow`; without it the address is
  selected instead.
- **Register for Dust**: a button under the Night balance when the wallet holds Night that generates no Dust, as a
  new wallet's Night from a faucet does. It sends one transaction that registers the wallet's Night key
  to its Dust address and pays that Night back to the wallet (`src/send/register.ts`). Its fee is taken from the Dust
  the Night would have generated since it arrived, so Night that arrived moments ago has to wait: the screen says how
  long. On Preprod, 1,000 NIGHT covers the fee after about 45 seconds. The registration needs Config's node; it has
  no proof.

**The wallet's origin must send** `Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Resource-Policy:
cross-origin` on every answer, so the frame is cross-origin isolated inside a dApp's page that is (that page sends
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`, and frames the wallet with
`allow="cross-origin-isolated"`). The dev server and `vite preview` send both, with `Cross-Origin-Opener-Policy:
same-origin` for the standalone page. Another port than 10572 is given to the two port scripts:

```sh
npm run dev:port -- 10610         # or: npm run build && npm run preview:port -- 10610
```
