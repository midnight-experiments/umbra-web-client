/**
 * The connector methods the wallet answers: the one place their handlers are registered. A method of the DApp
 * Connector API with no handler here is refused as not implemented.
 */

import { type MethodTable, notImplemented } from "./bridge.js";
import {
  balanceUnsealedTransaction,
  type ConnectorService,
  getConfiguration,
  getDustAddress,
  getDustBalance,
  getShieldedAddresses,
  getShieldedBalances,
  getUnshieldedAddress,
  makeTransfer,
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

  // Proving a dApp's circuits through its key material: each refused as not implemented until its handler is
  // registered here, as `service.connected(<handler>)`.
  getProvingProvider: notImplemented("getProvingProvider"),
  check: notImplemented("check"),
  prove: notImplemented("prove"),
});
