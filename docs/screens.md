# Screens

Every screenshot in the repository, with what it shows.

All were taken on 2026-12-02 in headless Chrome on macOS (an Apple M4 Max), the window 412 by 892 points at two
pixels a point, the browser's time zone UTC, the scan on WebGPU. The wallet is the Preprod test wallet A, synced from
the public Preprod server (the page's default) at height 3,677,127; its balances, coins and Dust chains are public
chain data. A script written for the pictures, not kept in the repository, read the wallet's words from an
environment variable and handed them to the page's wallet in memory, through the page's hook for automated runs: no
picture shows the words, and none shows the Receive sheet. Send was taken to its review against the public Preprod
node and a proof server on the same machine; Send now was not pressed.

**`docs/wallet.png`**, the README's opening image, is `app/03-wallet.png`.

| | | |
|---|---|---|
| <img src="app/01-first-screen.png" width="230" alt="The first screen: Create new wallet, Restore wallet, the server's line"> | <img src="app/02-restore.png" width="230" alt="Restore wallet: the field, the eye, OK and Back"> | <img src="app/03-wallet.png" width="230" alt="The Wallet screen: the Dust total and one row a token"> |
| 01 The first screen: Create new wallet, Restore wallet, and the server's line at the foot | 02 Restore wallet: the field for the words, empty, with the eye at its corner; OK and Back | 03 The Wallet screen: the Dust total and one row a shielded token; the height at the top right; Receive and Send in the bar |
| <img src="app/04-wallet-rows-open.png" width="230" alt="The Dust chains opened under the Dust total"> | <img src="app/05-status.png" width="230" alt="The status's list: its rows and three buttons"> | <img src="app/06-send-form.png" width="230" alt="Send: the token, the address with the address book's button, the amount, Review"> |
| 04 The Dust chains, opened: each one's first coin, Night, current coin, check and worth | 05 The status's list: the last sync, the WebSocket, the files' height, what is incoming; Incremental Sync, Full Sync and Details | 06 Send, after its opening sync: the token, the address with the address book's button beside it, the amount with Max, Review |
| <img src="app/07-address-book.png" width="230" alt="The address book: two named addresses"> | <img src="app/08-send-filled.png" width="230" alt="Send with an address picked and an amount typed"> | <img src="app/09-send-checking.png" width="230" alt="The review while its checks run: Checking tokens, Cancel"> |
| 07 The address book: the entries without the wallet's own (test wallet A is "Wallet Bob"), each address shortened under its name | 08 Send with the whole address a choice put in the field, and an amount typed | 09 The review at once, while its checks run: the button reads "Checking tokens…", the verdict "checking…", Cancel beside it |
| <img src="app/10-send-review.png" width="230" alt="The review once the checks passed: Send now, the steps with their times"> | <img src="app/11-details.png" width="230" alt="Details: every section folded"> | <img src="app/12-details-last-full-sync.png" width="230" alt="Details: the last full sync phase by phase"> |
| 10 The review once the checks passed: the node's verdict, Send now, and the steps, each with its time, state and note | 11 Details: every section folded, the last full sync and the last incremental one at the top | 12 Details: the last full sync open, 4.55 s from the public server, phase by phase |
| <img src="app/13-config.png" width="230" alt="Config: the UmbraDB server, the proof server and the Midnight Node RPC"> | <img src="app/14-config-wallet.png" width="230" alt="Config: the switches, the delay, Save Changes and Sync, this wallet, Logout"> | <img src="app/15-logout-confirmation.png" width="230" alt="Logout's confirmation"> |
| 13 Config: the UmbraDB server, the proof server and the Midnight Node RPC, each with Test and its default | 14 Config's end: keeping what is synced, following new heights, the delay; Save Changes and Sync, Restore Default Settings; this wallet and Logout | 15 Logout's confirmation: the key and everything synced are deleted from this browser; the words open the wallet again |
