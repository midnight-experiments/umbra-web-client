# Sending and proving

A transfer step by step, the prover in the page, an unshielded transfer, and what leaves the page.

Send takes a shielded token, an address (typed, pasted or picked from the address book) and an amount (a dot or a
comma as its decimal separator). Opening Send starts a sync, and Review waits for it.

**Review** makes no request and no proof. It shows what the transfer would spend, from what the wallet holds: the
amount, the coins, the change, the height of the root, and what the proofs will take in the page, from the last
proofs made there. With no proving material held it offers its download, and Send now waits for it.

**Send now** then runs every step:

1. **Sync**, only when the last sync is more than 3 minutes old;
2. **Coins and paths**: the coins the transfer spends and their Merkle paths, the payment and the change;
3. **Fee in Dust**, from one of the wallet's Dust chains: the fee shows here;
4. **Root against the node**: the node's Zswap root at the last sync's block is the one the coins' paths lead to;
5. **Proofs**, in the page: one a coin spent, one a new coin, one for the Dust spend, counted as they are made;
6. **Check**: the proved transaction is well-formed under the ledger parameters in force;
7. **Node's verdict**, asked without submitting;
8. **Submit**: the transaction goes to the node and is followed into a block and to finality.

Each step shows its state, its time and a note. A node that does not answer within 20 seconds fails its step. A verdict
that names a state the chain has moved past (an expired root, a Dust time or an intent's time to live) is said, and
the transfer is synced, built and proved again, three builds at most. Cancel shows until the submission starts: the
transfer stops before its next step, the proof under way is ended, and nothing is submitted. The sheet stays open
while the transfer runs, then says what came of it. The coins spent show as sent until a sync sees them spent, and
the transfer's record stays in Details, Transfers sent.

**The prover** is the ledger's own, the code a proof server runs, compiled to WebAssembly with a pool of threads. It
runs in a worker, one proof at a time, with its proving material read from the browser's store and checked again at
each transaction. Details, Prover, shows the material, the threads and the time of the last proofs, and proves two
test transactions of made-up keys ([docs/library.md](library.md#the-prover-in-the-page)).

**An unshielded transfer** runs the same steps with three differences. Step 2 is **Outputs and signature**: the
unspent outputs of the wallet's address that pay the amount (the smallest that holds it, or the largest first), the
payment to the recipient's unshielded address and the change back to the wallet's, signed with the key of the
wallet's unshielded address, one signature an output spent. There is no root to check against the node, so step 4
is left out. The only proof is the Dust spend's. The outputs spent show as sent, and are left out of what the next
transfer can spend, until the server shows them spent or the chain stops taking the transfer.

**What leaves the page**: to the node, its genesis and root questions and the proved transaction (for its verdict,
then the submission); to the UmbraDB server, the sync's requests and none for the transfer; to no one, the coins'
secret keys. With an external proof server chosen in Config, that server is given the transaction's parts with the
coins' secret keys and the Dust secret key, which is why it must be the user's own.
