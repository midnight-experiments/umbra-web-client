# Screens

Every screenshot in the repository, with what it shows.

All were taken on 2026-12-02 in headless Chrome on macOS (an Apple M4 Max), the window 412 by 892 points at two
pixels a point, the browser's time zone UTC, the scan on WebGPU, the page's prover with 8 threads. The wallet is the
Preprod test wallet A, synced from the public Preprod server (the page's default) at heights 3,678,501 to 3,678,516;
its balances, coins and Dust chains are public chain data. A script written for the pictures, not kept in the
repository, read the wallet's words from an environment variable and handed them to the page's wallet in memory,
through the page's hook for automated runs: no picture shows the words, and none shows the Receive sheet.

Send's review (09 to 11) is of a wallet whose node is the public Preprod node; Send now was not pressed there. The
transfer being sent (12, 13) is of the same wallet with a stand-in node in place of the public one, which forwards
reads to the Preprod node and submits nothing ([tests.md](tests.md)): its root was checked and its proofs were made
as for any transfer, and it was cancelled during the proofs. The transfer sent (22, 23) is a real one, from this
wallet to test wallet B through the public Preprod node, taken later the same day at height 3,679,485.

**`docs/wallet.png`**, the README's opening image, is `app/03-wallet.png`.

| | | |
|---|---|---|
| <img src="app/01-first-screen.png" width="230" alt="The first screen: Create new wallet, Restore wallet, the server's line"> | <img src="app/02-restore.png" width="230" alt="Restore wallet: the field, the eye, OK and Back"> | <img src="app/03-wallet.png" width="230" alt="The Wallet screen: the Dust total and one row a token"> |
| 01 The first screen: Create new wallet, Restore wallet, and the server's line at the foot | 02 Restore wallet: the field for the words, empty, with the eye at its corner; OK and Back | 03 The Wallet screen: the Dust total and one row a shielded token; the height at the top right; Receive and Send in the bar |
| <img src="app/04-wallet-rows-open.png" width="230" alt="The Dust chains opened under the Dust total"> | <img src="app/05-status.png" width="230" alt="The status's list: its rows and three buttons"> | <img src="app/06-send-form.png" width="230" alt="Send: the token, the address with the address book's button, the amount, Review"> |
| 04 The Dust chains, opened: each one's first coin, Night, current coin, check and worth | 05 The status's list: the last sync, the WebSocket, the files' height, what is incoming; Incremental Sync, Full Sync and Details | 06 Send, after its opening sync: the token, the address with the address book's button beside it, the amount with Max, Review |
| <img src="app/07-address-book.png" width="230" alt="The address book: two named addresses"> | <img src="app/08-send-filled.png" width="230" alt="Send with an address picked and an amount typed"> | <img src="app/09-send-review-no-material.png" width="230" alt="The review before the proving material is held: its download, Send now disabled"> |
| 07 The address book: the entries without the wallet's own (test wallet A is "Wallet Bob"), each address shortened under its name | 08 Send with the whole address a choice put in the field, and an amount typed | 09 The review in a browser that holds no proving material yet: what the transfer would spend, the material's download, Send now disabled |
| <img src="app/10-send-material-downloading.png" width="230" alt="The review while the proving material is downloaded: the bar and the bytes"> | <img src="app/11-send-review.png" width="230" alt="The review with the material held: the estimate of the proofs, Send now"> | <img src="app/12-send-proving.png" width="230" alt="A transfer being sent: its steps, 2 of 4 proofs made, Cancel"> |
| 10 The same review while the material is downloaded: the files held so far, the bar, the megabytes read | 11 The review with the material held: the coin it would spend, the change, the root's height, about 56 s of proofs from the last ones made here, Send now | 12 A transfer being sent: the build's steps done with the fee, the root checked with the node, 2 of 4 proofs made, Cancel |
| <img src="app/13-send-cancelled.png" width="230" alt="A transfer cancelled during its proofs: nothing submitted, the steps it went through"> | <img src="app/14-details.png" width="230" alt="Details: every section folded"> | <img src="app/15-details-last-full-sync.png" width="230" alt="Details: the last full sync phase by phase"> |
| 13 The same transfer cancelled during its proofs: nothing was submitted, and the steps it went through, the proofs' as cancelled | 14 Details: every section folded, the last full sync and the last incremental one at the top | 15 Details: the last full sync open, from the public server, phase by phase |
| <img src="app/16-details-prover.png" width="230" alt="Details, Prover: the proving material held, Downloaded and Delete, the threads"> | <img src="app/17-details-prover-tests.png" width="230" alt="Details, Prover: the last proofs and the two test transactions with their times, memory and hashes"> | <img src="app/18-config.png" width="230" alt="Config: the UmbraDB server, the prover in this page, the proving material's source"> |
| 16 Details, Prover: what the prover is, its proving material (12 of 12 files, where from), Downloaded and Delete, the threads | 17 The same section's end: the last proof of each circuit, and the two test transactions proved (52.07 s and 5.45 s, 534 MiB), each with its hash | 18 Config: the UmbraDB server; the prover, in this page, with its last proofs' times; the proving material's source |
| <img src="app/19-config-prover.png" width="230" alt="Config: the prover's threads and the Midnight Node RPC"> | <img src="app/20-config-wallet.png" width="230" alt="Config: the switches, the delay, Save Changes and Sync, this wallet, Logout"> | <img src="app/21-logout-confirmation.png" width="230" alt="Logout's confirmation"> |
| 19 Config, further down: the prover's threads and the Midnight Node RPC with its Test | 20 Config's end: keeping what is synced, following new heights, the delay; Save Changes and Sync, Restore Default Settings; this wallet and Logout | 21 Logout's confirmation: the key and everything synced are deleted from this browser; the words open the wallet again |
| <img src="app/22-send-sent.png" width="230" alt="A transfer sent: finalized in a block, every step done with its time"> | <img src="app/23-details-transfer-sent.png" width="230" alt="Details: the transfer sent, finalized, above the Prover section"> | |
| 22 A transfer sent: 1 pssUSD finalized in block 3,679,483, and its steps with their times, the 4 proofs made in this page in 57.53 s | 23 Details afterwards: the transfer under Transfers sent, finalized; the prover's memory and the last proofs' times | |
