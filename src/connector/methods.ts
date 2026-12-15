/**
 * The connector methods the wallet answers: the one place their handlers are registered. Every method is refused as
 * not implemented until its handler is written here.
 */

import { type MethodTable, notImplemented } from "./bridge.js";
import { BRIDGE_METHODS } from "./protocol.js";

export const connectorMethods = (): MethodTable => Object.fromEntries(BRIDGE_METHODS.map((method) => [method, notImplemented(method)]));
