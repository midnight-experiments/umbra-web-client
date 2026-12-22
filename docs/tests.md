# Tests

How each kind of test is run, how a test wallet's words are passed, what was checked by hand in a browser, and what no
test covers. The figures the tests gave are in [measured.md](measured.md).

## Kinds of test

| Kind | Command | Needs |
|---|---|---|
| The unit tests, 152 in 17 files | `npm test` | Node 24; nothing running |
| The types | `npm run typecheck` | Node 24 |
| A wallet synced in Node against a real server | `scripts/headless-sync.ts` | An UmbraDB server; a test wallet's words |
| The page in headless Chrome against a real server | `scripts/browser-sync.ts` | The dev server running, Chrome, an UmbraDB server; a test wallet's words; for a transfer proved in the page, a node and the proving material's source |
| A wallet's reading against a reference wallet's | `scripts/compare-reference.ts` | A reading written by `headless-sync.ts --out` and a reference reading of the same wallet |
| A transfer prepared and checked in Node, submitted only with `--submit` | `scripts/send.ts` | An UmbraDB server, a proof server (Node has no prover of its own), a node; a test wallet's words |
| The IPIR+SP client's round trip, in Node and Chrome | `scripts/test.sh` | The Rust repository beside this one, for its test server |

## The unit tests

They run in Node on the code the page runs: `src/platform/` and `src/storage/` give the wallet memory in place of
IndexedDB and worker threads in place of Web Workers. `test/stand-in.ts` is a stand-in UmbraDB module and topic
socket, with the routes as of a height, whose files grow with UmbraDB's fixture chain.

| File | Tests | What it checks |
|---|---|---|
| `etag.test.ts` | 5 | The file `etag` against UmbraDB's vectors, with WebCrypto |
| `pir.test.ts` | 2 | The setup identifiers of the profile; a masks file put together from its blocks and the recorded answers decoded |
| `shielded.test.ts` | 2 | The scan of the fixture chain's commitments file with each wallet's secret; each match settled with its record |
| `dust.test.ts` | 4 | A first coin's nonce, commitment and generation leaf; the spend file's chunks; Merkle paths to their roots, the generation tree's included |
| `padding.test.ts` | 2 | Each padding policy's count; the wallet's rows first, then dummies |
| `http.test.ts` | 13 | A file read by its tail: ranges, `416`, `Content-Range`, `If-Match` and `412`; `409 height-ahead` asked again after 1, 2, 4 and 8 times the first wait, then every 10; every route of `mod-shielded` and of `mod-dust` by its path as sent (`/shielded/…`, `/dust/…`), and the ledger parameters at `/chain/parameters` |
| `sync-files.test.ts` | 13 | Every file read as of one target height and checked against its `ETag`; `409` and `410`; another chain; a failed update leaves storage as it was; a save is every value or none; everything stored for a wallet deleted; an update after a topic message reading the group roots as of T before its check when a group filled since they were read |
| `spends.test.ts` | 8 | The spend file read from the chunk still filling and kept as its bytes; a block that rewrites the chunk between two answers; a start date's chunk; a Dust update after a topic message, against a stand-in `mod-dust`, reading the group roots as of T before its check when a group filled since they were read, and throwing a failed read of them only once the spend file's read has ended |
| `follow.test.ts` | 18 | The one update path: in step and out of step with the topic, the delay, a missed height, a return to the page, the socket down, a frame that breaks the schema, the private calls made once a sync, a failed half put back, the last three reports kept apart, a sent transfer's record settled by the syncs after it; the topics of the subscription by their names as sent (`shielded.generations`, `dust.generations`, `unshielded.changes`); `/chain/parameters` asked once by a sync that read the tables, and its answer kept for the fee |
| `progress.test.ts` | 6 | A first sync's progress: the phases counted (21 with Dust, 10 without) and named |
| `public.test.ts` | 4 | An address's default in Config: the public one, the given one, or the page's forwarded path |
| `send.test.ts` | 3 | A path's root from collapsed updates alone; the SCALE compact integers; the choice of coins |
| `send-steps.test.ts` | 16 | A node that does not answer in its time; the four codes of a state the chain has moved past; what is said of a transfer that failed, was cancelled or was submitted; an amount as typed; the address book |
| `register.test.ts` | 6 | A registration of Night for Dust applied to the ledger's own state with every check on: one guaranteed input, the others fallible, the fee taken from the Dust the Night would have generated, a Dust coin for each new output; Night too recent for its fee, with the time still needed; which Night generates no Dust, and when that cannot be told |
| `unshielded.test.ts` | 22 | Against a mock of `mod-unshielded` (its two routes in pages, the frames of its topic, the address as Bech32m text and any other form refused `400`): every page of `outputs` as of the first page's height, then `changes`; the catch-up since the synced height, a row given twice held once; the address as text in a request, in the filter and in a message, with Mainnet's prefix; a frame that spends and creates applied with no request; a missed height, `incompleteResponse` and a reconnect read by `changes`; the outputs of a sent transfer marked, left out of what can be spent, freed when spent or expired; a server without the module or without the topic, the topic's refusal told by its name; a row and a change that carry `registeredForDustGeneration`, read as one without; a server that serves this module only (shielded and Dust not served, the topic followed alone); the offer a transfer builds (inputs, payment, change) and its signatures verified by the ledger, a wrong key refused |
| `prover.test.ts` | 15 | The proving material: the ledger's 12 files; a download checked, kept with its source and resumed; a file missing, cut short, too long or of another hash names itself and keeps nothing; a file read by a prover is checked again and deleted when it no longer matches. The prover's worker, against a stand-in: started at the first proof, one proof at a time, given the material it asks for, ended by a stop or an error, started anew for another pool size. The estimate from the last proof of each circuit. The material collected for a static build: every file checked, or none returned and the failing file named; its list holds the wallet's files and the parameters of every size |
| `connector.test.ts` | 10 | The connector page and the dApp's shim joined by two stand-in windows: a call and its answer; a refusal rebuilt as a `DAppConnectorAPIError` with its code and reason; calls from another window or another origin ignored on both sides; an unknown method or a malformed call refused `InvalidRequest`; the frame shown and hidden; a proving provider by handles, the dApp's key material asked for and its arrays left usable, `prove` with `overwriteBindingInput`; calls held until the page is ready; waiting calls and old connections `Disconnected` after a reload |
| `connector-service.test.ts` | 20 | The connector methods through the shim and the bridge, over a stand-in worker and scripted approvals: `connect` with the words field shown in the frame, approved, refused (`Rejected`), the words closed, another network refused; `getConfiguration` accepted by midnight-js's checks; the Bech32m addresses and keys; balances waiting for the sync under way, or `InternalError` with none; `makeTransfer` and its refusals (two outputs, `payFees: false`, unshielded, `InsufficientFunds`); `submitTransaction` without an approval for a returned transaction and with one for another, the node's refusal; the methods not implemented; approvals queued one at a time, and the 500 ms rule with a stand-in visibility report and fake timers; a logout failing waiting calls and approvals `Disconnected`, with and without the shim's notice |
| `connector-home.test.ts` | 6 | The connector page's view of an open wallet: the three addresses, each with its Copy button; Dust, Night and shielded tokens as figures, an unnamed token by its type's first bytes; what it says without a Dust key, an unshielded key or a served module; the button under the Night balance that registers Night that generates no Dust, a registration's steps and outcome; escaping |
| `balance.test.ts` | 11 | A dApp's proven, unbound transaction balanced: its fee paid with Dust in the lowest segment left free, bound, and applied by the ledger; a fee that covers the finished transaction; the refusals (`InvalidRequest`, `InsufficientFunds`, `InternalError`); two balances at once, and the Dust chain a returned transaction holds. The answer of `/chain/parameters`, Preprod's as recorded, read through the route: a balance drafted with it pays the fee its prices give, and nothing is submitted |

## Against a real server

A test wallet's words are in an environment variable, set by the caller; `--env NAME` names it (default
`PSS_MNEMONIC_A`). No script prints them, writes them or puts them in a URL: `browser-sync.ts` hands them to the
page's wallet in memory, through the page's hook for automated runs, and never types them in the field.

```sh
# Node: first sync, a second one, where coins were spent, and the wallet's reading as JSON
node --env-file=<secrets file> --import tsx scripts/headless-sync.ts --server http://127.0.0.1:10540 \
     --syncs 2 --wait 20 --history --out results/wallet.json
# then the topics for 75 s: nothing sent in step for nothing of the wallet's, updates while the socket is down; then a
# sync, as a Sync now; --delay N waits N blocks before reading what the scan found
node --env-file=<secrets file> --import tsx scripts/headless-sync.ts --follow 75 --delay 0
# a return to the page after 70 s away: one update
node --env-file=<secrets file> --import tsx scripts/headless-sync.ts --update-after 70
# the comparison with a reference reading of the same wallet by the ordinary wallet sync
node --import tsx scripts/compare-reference.ts --wallet results/wallet.json --reference <classic-sync.json>
# the page in headless Chrome (the dev server running): first sync, second sync, a reload, the scan measured
node --env-file=<secrets file> --import tsx scripts/browser-sync.ts --measure --out results/browser.json
# a transfer prepared and checked, not submitted (add --submit to send it); --amount is in base units
node --env-file=<secrets file> --import tsx scripts/send.ts --to <shielded address> --token <64 hex> --amount 1 \
     --prover http://127.0.0.1:10573 --node ws://<node>:9944
# the same for an unshielded token, from a server that serves mod-unshielded: the outputs it would spend, the fee,
# the node's verdict; nothing is submitted
node --env-file=<secrets file> --import tsx scripts/send.ts --unshielded --to <unshielded address> --token <64 hex> \
     --amount 1 --prover http://127.0.0.1:10573 --node ws://<node>:9944
# the page's Send sheet up to its review (Send now is never pressed), then the same transfer built, proved in the
# page and checked through the page's hook: the node's verdict is asked and nothing is submitted
node --env-file=<secrets file> --import tsx scripts/browser-sync.ts --screenshot results/page.png \
     --send-to <shielded address> --send-token <64 hex> --send-amount 1
# a fee played on the Dust line, as after a transfer (nothing is sent); the fee in specks
node --env-file=<secrets file> --import tsx scripts/browser-sync.ts --screenshot results/page.png --dip 385628000000000
# a wallet's public addresses
node --env-file=<secrets file> --import tsx scripts/addresses.ts PSS_MNEMONIC_A PSS_MNEMONIC_B
```

- `--padding full|pad8|pad4|pow2|none` sets how calls are padded; `--start-date YYYY-MM-DD` syncs as a wallet with a
  start date; `--scanner cpu` or `webgpu` picks the browser's scan.
- `browser-sync.ts --server ADDRESS` names the server the page's wallet syncs from (default the page's own `/umbra`),
  and `--chrome PATH` the browser.
- `scripts/compare-reference.ts` compares at one height by tree position; on 2026-11-27 the two readings were equal in
  all 30 checks ([measured.md](measured.md)).

To take a new build of the Rust repository (after its `scripts/build-web.sh`), and to run the round trip of the
IPIR+SP client against its test server:

```sh
scripts/import-universal-client.sh ../universal-gpu-reinspire-client   # into vendor/universal-client/
scripts/test.sh                                                        # builds there, imports, Node and Chrome
```

### Checked against a real `mod-unshielded`

On 2026-12-11, read-only, against three local servers that run UmbraDB pull request 151 at `f0b622d` (the address as
Bech32m text), with `d414308`'s client. The address asked for was 32 zero bytes, which holds outputs on all three
chains, named as each network writes it (`mn_addr_preprod1…`, `mn_addr_preview1…`, `mn_addr1…`); no wallet's words
were used for these.

| | Preprod, height 3,762,639 | Preview, height 500,239 | Mainnet, height 3,842,652 |
|---|---|---|---|
| First read | 605 rows: 7 pages of `outputs`, then `changes` | 3,185 rows: 32 pages, then `changes` | 1,603 rows: 17 pages, then `changes` |
| The rows | 256 token types, in creation order, one row a key, all unspent | 129 token types, the same; a value of 18,446,664,113,709,551,615 read exactly | 13 token types, the same |
| Second read | `changes` since the height: no row | The same | The same |
| The topic | The filtered subscription acknowledged with the height; no frame in 20 s (that chain's copy does not advance) | Acknowledged; 10 frames in 60 s at the next heights, each with no message of the address, applied | The same, 10 frames |

Before the servers moved to `f0b622d`, the same reads with the client's earlier form (`c8fe4b4`, the address as `0x`
hex) against the module's earlier build gave the same rows on all three. The earlier build refused the Bech32m text
with `400 invalid-request`; the client then kept no row and no height, and gave the refusal as the read's error.

A wallet, the same day: `scripts/headless-sync.ts --server http://127.0.0.1:10540 --syncs 2 --follow 20` with test
wallet A's words. The unshielded half read 108 outputs in 3 requests at height 3,762,639 (104 of them spent, three
token types, NIGHT among them), then `changes` with no row at the second sync. The shielded and Dust halves were
refused `503 not-ready` (that server had published no height since it restarted, its chain not moving), which left
the unshielded half's rows and balances as read: a failure of one half does not touch the other. The run stopped
before following, so the wallet's own subscription was not seen there. The balances were not compared with another
wallet's reading.

Not seen on a real server: a frame with a message of the address, an incomplete message, a refusal of `since`.

## Checked by hand in a browser

2026-12-02, headless Chrome and the page's hook, test wallet A on Preprod, the page on `http://localhost:10572`
syncing from the public Preprod server. Scripts written for the checks, not kept in the repository, drove the page.

- **The prover in the page.** The proving material downloaded through the page (12 files, each checked); the two test
  transactions proved, with 8 threads and with 2, from the dev server and from a production build served by
  `vite preview`. The Zswap test transfer as proved was given to the ledger package in Node, outside the page: accepted
  and applied, its hash the one the page showed, and all 65 copies with one byte changed refused. The static build
  (`npm run build:static`) served by a file server that forwards nothing and sends only what `_headers` names: the
  page cross-origin isolated, the material downloaded from its own `/srs`, both test transactions proved. With the
  connector page of that build framed by a dApp: a contract circuit of 2^6 rows proved by the page's prover, its
  parameters read from the build's `/srs`, the approval refused. A material source
  that answers every path with a page of its own: the first file named with its size, nothing kept.
- **A real transfer proved in the page, not submitted.** Through the page's hook: 1 base unit of pssUSD built, its
  root checked with the public node, its 4 proofs made in the page, checked, and the node's verdict asked: the node
  would take it. The same with an external proof server chosen: the same verdict.
- **A real transfer sent from the page.** From the Send sheet, once: test wallet A's 1 pssUSD to test wallet B (the
  address book's entry), the public Preprod node. Review made no request; Send now ran every step with the page's
  prover and the transfer was finalized in block 3,679,483. A sync of each wallet afterwards: A's pssUSD 1 lower,
  and a new coin of 1 in B. The run checked first that the node was the Preprod one, the address B's, and the
  review's amount the one asked for.
- **Send now, against a stand-in node.** A script forwarded reads to the Preprod node and answered the verdict and
  the submission itself, so nothing reached the chain. With the page's prover: Review shows at once and makes no
  request; with no proving material held, its download from the review and Send now disabled until it is held; the
  proofs counted as they are made; the sheet held open through Escape and a click beside it, its Close button
  disabled; the outcome and where the record is kept. Cancel during the proofs: the transfer ends cancelled with its
  steps, the proofs' as cancelled, nothing submitted, and Back to the form keeps what was typed. With a proof server
  chosen: a verdict of `Custom 241` once and then accepted (one note, a new sync, a second build); a submission never
  answered ("no answer" after 20 s).
- **The form.** The line of the opening sync, and its failure's text with a server that cannot be reached (a wallet
  of a random seed); the address book without the wallet's own address, a second choice replacing the first; "1,0"
  shown as "1.0".
- **Config.** The prover's choice shows the proving material's source and the threads, or the proof server's
  address. With no address given to the dev server, the page syncs from the public Preprod server called directly,
  cross-origin isolated.
- **Logout** with nothing running, during a sync, and with a server that never answers (checked before the prover
  was added; not again since).

2026-12-11, the app's browser pane, a new wallet of 24 words made in the page and deleted after, the page syncing
from a local stand-in not kept in the repository: it answered the routes as they were named then,
`/mod-unshielded/v1/outputs` and `/mod-unshielded/v1/changes`, with made-up
rows for any address and forwarded every other request to the public Preprod server; it had no WebSocket.

- **The unshielded card and Send's review.** The Wallet screen's card showed NIGHT and a second token type with
  their balances and, opened, each output as spent or unspent; an output the stand-in added a minute later showed
  without a reload (the route read at an update, the socket being down). Receive showed the unshielded address. Send
  offered the two unshielded tokens, refused the wallet's own address, and its review of 3 NIGHT showed the two
  outputs it would spend (2.5 and 1), the change of 0.5 and the height the outputs were synced to. Details showed
  the unshielded outputs' section. Send now was not pressed: the wallet held no Dust, and nothing was built.
- **A server that serves `mod-unshielded` only** (the local Preview server at UmbraDB pull request 151's `f0b622d`,
  through the dev server's `/umbra`), with a new wallet: the first sync passed, Dust and Shielded tokens showed
  Unavailable, the unshielded card showed no output at height 501,769, the WebSocket connected, and the frames moved
  that height to 501,785 with no request. No error in the console.
- **The public Preprod server, which has no `mod-unshielded`**, asked directly: the route answered `404` with code
  `not-found`, and the filtered subscription was answered `{ "type": "error", "error": { "code": "invalid-request" } }`
  after the first subscription's acknowledgement, the connection left open. The server's height did not move during
  the check, so no frame was seen after the refusal.

## Not covered

- **Unshielded tokens against a real server, in part**: the routes, the filtered subscription and empty frames were
  read from three local servers (see "Checked against a real `mod-unshielded`"); a frame with a message of the
  wallet's address, `incompleteResponse`, and the wallet's own subscription on a server whose other modules answer
  were seen against the mock only. No unshielded transfer went
  through `draftTransfer` in a test: the Dust fee over a signed unshielded offer, its proof, the node's verdict and
  the marking of the outputs at a submission have no unit test (`test/` has no stand-in prover or node, and no
  stand-in `mod-dust` holding a wallet's Dust chains).
  In a page they were opened against made-up rows only (see "Checked by hand in a browser").

- **A submission's failures at a real node**: an expired root, a submission never answered and a node that answers
  nothing were seen against a stand-in node only.
- **The whole loop of a transfer** (the builds after an expired root, Cancel at each step, the submission) has no unit
  test: `test/` has no stand-in proof server or node. The prover's own WebAssembly runs in no unit test: `test/`
  drives its manager against a stand-in worker.
- **The Dust half's put-back after a failed pass**, and its calls made once a sync: the stand-in `mod-dust` of
  `spends.test.ts` serves one update, with no wallet around it.
- **The prover's limits**: a page short of memory (the prover reports an error and is ended; not provoked here), a
  proof that runs past 15 minutes, a material file that changes in the store between two transfers (covered by a
  unit test of the store, not in a page).
- **Logout while a proof runs**, and a page that is not cross-origin isolated (the texts are written; neither was
  opened in a browser).
- **On a page**: the incoming banner's texts, a sent transfer's rows in Details, the status's rows while an update
  runs.
- **Browsers other than Chrome on macOS**, and any phone.
