/**
 * The proofs of a transfer, made by a proof server of the chain's ledger release (`midnightntwrk/proof-server:9.0.0`
 * for ledger 9), and the check a wallet makes before it submits.
 *
 * - **Proving**: the ledger package walks the transaction and hands each proof's input to the provider, which posts it
 *   to the server's `/prove` (`createProvingPayload`), as the wallet SDK's HTTP prover does. The server holds the
 *   ledger's own circuits' keys. A circuit it does not hold, a dApp's, is sent with its key material: its ZKIR in the
 *   check's payload and its three files in the proof's, as midnight-js's HTTP prover sends them. A spend's proof input holds the coin secret key and the Dust secret key, so the server must be the
 *   user's own: the page's default is one on this machine, reached through the dev server.
 * - **Binding**: the proven transaction is bound, after which nothing in it can change.
 * - **The check** (as the SDK's `validateTransaction`): well-formed against a blank ledger state holding the ledger
 *   parameters in force, with balancing, signatures and limits enforced. A blank state holds no roots, so the roots
 *   the inputs state are checked only by the chain. A dApp's balanced transaction is checked against a blank state
 *   that holds the NIGHT its Dust registrations let pay a fee, at its creation times (`./balance.ts` `checkHandBack`).
 */

import type { FinalizedTransaction, LedgerParameters, LedgerState, ProvingKeyMaterial, ProvingProvider, UnprovenTransaction } from "@midnightntwrk/ledger-v9";

import type { Ledger } from "../platform/types.js";

/** One request a prover answered, for the page's costs. */
export interface ProofCall {
  readonly circuit: string;
  readonly up: number;
  readonly down: number;
  readonly ms: number;
}

async function post(fetcher: typeof fetch, url: string, body: Uint8Array, what: string): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetcher(url, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: body as Uint8Array<ArrayBuffer> });
  } catch (cause) {
    throw new Error(`the proof server at ${url} is unreachable`, { cause });
  }
  if (response.status !== 200) throw new Error(`the proof server refused to ${what} (${response.status}): ${(await response.text()).slice(0, 300)}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** What a proof server is sent of a key location: its ZKIR for a check, its three files for a proof. */
export interface ServerKeyMaterial {
  readonly ir?: Uint8Array | undefined;
  readonly keys?: ProvingKeyMaterial | undefined;
}

/**
 * A provider that proves at the proof server at `base` (its `/prove` and `/check`); `keyMaterial` gives what is sent of
 * a key location the server does not hold, nothing for one it holds.
 */
export function proofServer(
  ledger: Ledger,
  fetcher: typeof fetch,
  base: string,
  now: () => number,
  calls: ProofCall[] = [],
  keyMaterial: (keyLocation: string, use: "check" | "prove") => ServerKeyMaterial = () => ({}),
): ProvingProvider {
  const at = (path: string) => `${base.replace(/\/+$/, "")}/${path}`;
  return {
    async check(serializedPreimage, keyLocation) {
      const { ir } = keyMaterial(keyLocation, "check");
      return ledger.parseCheckResult(await post(fetcher, at("check"), ledger.createCheckPayload(serializedPreimage, ir), "check a proof's input"));
    },
    async prove(serializedPreimage, keyLocation, overwriteBindingInput) {
      const started = now();
      const payload = ledger.createProvingPayload(serializedPreimage, overwriteBindingInput, keyMaterial(keyLocation, "prove").keys);
      const proof = await post(fetcher, at("prove"), payload, `prove ${keyLocation}`);
      calls.push({ circuit: keyLocation, up: payload.length, down: proof.length, ms: now() - started });
      return proof;
    },
    // The server finds a circuit it holds by the input's key location; one it does not hold came in the payload.
    lookupKey: () => Promise.resolve(undefined),
  };
}

/** A proof server's checks and proofs of single key locations, a dApp's sent with its key material. */
export function serverProver(ledger: Ledger, fetcher: typeof fetch, now: () => number): {
  check(base: string, preimage: Uint8Array, location: string, ir: Uint8Array | undefined): Promise<(bigint | undefined)[]>;
  prove(base: string, preimage: Uint8Array, location: string, overwriteBindingInput: bigint | undefined, keys: ProvingKeyMaterial | undefined): Promise<Uint8Array>;
} {
  return {
    check: (base, preimage, location, ir) => proofServer(ledger, fetcher, base, now, [], () => ({ ir })).check(preimage, location),
    prove: (base, preimage, location, overwriteBindingInput, keys) => proofServer(ledger, fetcher, base, now, [], () => ({ keys })).prove(preimage, location, overwriteBindingInput),
  };
}

/** Proves `transaction` with `provider` and binds it. */
export async function proveAndBind(ledger: Ledger, provider: ProvingProvider, transaction: UnprovenTransaction): Promise<FinalizedTransaction> {
  const proven = await transaction.prove(provider, ledger.CostModel.initialCostModel());
  return proven.bind();
}

/**
 * The wallet SDK's own check of a finished transaction; throws the ledger's refusal. `contractProofs: false` leaves
 * contract proofs unverified: their verifier keys are in the contracts' states, which a blank state does not hold.
 * `state` is the reference state, a blank one of `network` when none is given (`./ledger-state.ts` gives one holding
 * unshielded outputs); its parameters are set to `parameters`.
 */
export function checkWellFormed(
  ledger: Ledger,
  transaction: FinalizedTransaction,
  network: string,
  parameters: LedgerParameters,
  now: Date,
  options: { readonly contractProofs?: boolean; readonly state?: LedgerState } = {},
): void {
  const state = options.state ?? ledger.LedgerState.blank(network);
  state.parameters = parameters;
  const strictness = new ledger.WellFormedStrictness();
  strictness.enforceBalancing = true;
  strictness.verifySignatures = true;
  strictness.enforceLimits = true;
  strictness.verifyContractProofs = options.contractProofs ?? true;
  transaction.wellFormed(state, strictness, now);
}
