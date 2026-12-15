/**
 * The connector methods the wallet answers: the one place their handlers are registered. A method of the DApp
 * Connector API with no handler here is refused as not implemented.
 */

import { type MethodTable, notImplemented } from "./bridge.js";
import {
  balanceUnsealedTransaction,
  check,
  type ConnectorService,
  getConfiguration,
  getDustAddress,
  getDustBalance,
  getShieldedAddresses,
  getShieldedBalances,
  getProvingProvider,
  getUnshieldedAddress,
  makeTransfer,
  prove,
  submitTransaction,
} from "./service.js";

export const connectorMethods = (service: ConnectorService): MethodTable => ({
  connect: service.connect,
  getConnectionStatus: service.getConnectionStatus,
  hintUsage: service.hintUsage,

  getConfiguration: service.connected(getConfiguration),
  getShieldedAddresses: service.connected(getShieldedAddresses),
  getUnshieldedAddress: service.connected(getUnshieldedAddress),
  getDustAddress: service.connected(getDustAddress),
  getShieldedBalances: service.connected(getShieldedBalances),
  getDustBalance: service.connected(getDustBalance),
  submitTransaction: service.connected(submitTransaction),
  makeTransfer: service.connected(makeTransfer),
  balanceUnsealedTransaction: service.connected(balanceUnsealedTransaction),

  // Unshielded balances need the wallet to sync unshielded tokens, which it does not.
  getUnshieldedBalances: notImplemented("getUnshieldedBalances"),
  getTxHistory: notImplemented("getTxHistory"),
  signData: notImplemented("signData"),
  balanceSealedTransaction: notImplemented("balanceSealedTransaction"),
  makeIntent: notImplemented("makeIntent"),

  // A dApp's circuits, proved with its key material; `check` and `prove` take the proving provider's handle first.
  getProvingProvider: service.connected(getProvingProvider),
  check: service.connected(check),
  prove: service.connected(prove),
});
