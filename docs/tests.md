# Tests

How each kind of test is run, how a test wallet's words are passed, what was checked by hand in a browser, and what no
test covers. The figures the tests gave are in [measured.md](measured.md).

## Kinds of test

| Kind | Command | Needs |
|---|---|---|
| The unit tests, 89 in 13 files | `npm test` | Node 24; nothing running |
| The types | `npm run typecheck` | Node 24 |
| A wallet synced in Node against a real server | `scripts/headless-sync.ts` | An UmbraDB server; a test wallet's words |
| The page in headless Chrome against a real server | `scripts/browser-sync.ts` | The dev server running, Chrome, an UmbraDB server; a test wallet's words; for a transfer's review, a proof server and a node |
| A wallet's reading against a reference wallet's | `scripts/compare-reference.ts` | A reading written by `headless-sync.ts --out` and a reference reading of the same wallet |
| A transfer prepared and checked, submitted only with `--submit` | `scripts/send.ts` | An UmbraDB server, a proof server, a node; a test wallet's words |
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
| `http.test.ts` | 11 | A file read by its tail: ranges, `416`, `Content-Range`, `If-Match` and `412`; `409 height-ahead` asked again after 1, 2, 4 and 8 times the first wait, then every 10 |
| `sync-files.test.ts` | 12 | Every file read as of one target height and checked against its `ETag`; `409` and `410`; another chain; a failed update leaves storage as it was; a save is every value or none; everything stored for a wallet deleted |
| `spends.test.ts` | 6 | The spend file read from the chunk still filling and kept as its bytes; a block that rewrites the chunk between two answers; a start date's chunk |
| `follow.test.ts` | 16 | The one update path: in step and out of step with the topic, the delay, a missed height, a return to the page, the socket down, a frame that breaks the schema, the private calls made once a sync, a failed half put back, the last three reports kept apart, a sent transfer's record settled by the syncs after it |
| `progress.test.ts` | 6 | A first sync's progress: the phases counted (21 with Dust, 10 without) and named |
| `public.test.ts` | 4 | An address's default in Config: the public one, the given one, or the page's forwarded path |
| `send.test.ts` | 3 | A path's root from collapsed updates alone; the SCALE compact integers; the choice of coins |
| `send-steps.test.ts` | 16 | A node that does not answer in its time; the four codes of a state the chain has moved past; what is said of a transfer that failed, was cancelled or was submitted; an amount as typed; the address book |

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
# the same through the page's Send sheet, up to the review (Send now is never pressed)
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

## Checked by hand in a browser

2026-12-02, headless Chrome and the page's hook, test wallet A on Preprod.

- **Send now, against a stand-in node.** A script written for the check, not kept in the repository, forwarded reads
  to the Preprod node and answered the verdict and the submission itself, so nothing reached the chain. A verdict of
  `Custom 241` once and then accepted: one note, a new sync, a second build, the sheet held open through Escape, a
  click beside it and a change of screen, Logout disabled, then the outcome and where the record is kept. A submission
  never answered: "no answer" after 20 s. A node that answers nothing: the root's step fails after 20 s and the review
  cannot be sent. Cancel during the proofs: back to the form with its values, and no verdict asked.
- **The form.** The line of the opening sync, and its failure's text with a server that cannot be reached (a wallet
  of a random seed); the address
  book without the wallet's own address, a second choice replacing the first; "1,0" shown as "1.0".
- **The public defaults.** With no address given to the dev server, the page on `http://localhost:10572` syncs from
  the public Preprod server called directly, and its review's checks pass against the public node.
- **Logout** with nothing running, during a sync, and with a server that never answers.

## Not covered

- **A transfer submitted from the page** to a real node. `scripts/send.ts --submit` submitted one with the same code.
- **The whole loop of a transfer** (the builds after an expired root, the rebuild at Send now once the Dust spend's
  time has passed, Cancel during that rebuild) has no unit test: `test/` has no stand-in proof server or node.
- **The Dust half's put-back after a failed pass**, and its calls made once a sync: `test/` has no stand-in `mod-dust`.
- **On a page**: the incoming banner's texts, a sent transfer's rows in Details, the status's rows while an update
  runs.
- **Browsers other than Chrome on macOS**, and any phone.
