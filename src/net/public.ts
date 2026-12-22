/**
 * The addresses a wallet starts with when none is named: the public Preprod server and node. There is no public proof
 * server: it is given the coins' secret keys.
 */
export const PUBLIC_SERVER = "https://preprod-umbradb.zkdojo.com";
export const PUBLIC_NODE = "wss://preprod-rpc.zkdojo.com";

/**
 * An address's default in Config, from the one the dev server was started with (`given`, empty for none):
 * - none given: the public one, called directly, or this page's proxy where there is no public one;
 * - one on this machine: itself, which a browser reaches with no permission of the system's or its own;
 * - one on another machine: this page's proxy (a browser may refuse a page on this machine a connection to the local
 *   network, and gives no reason). A build for a host that only serves files (`direct`) has no proxy: the address
 *   given is called as it is.
 */
export function defaultAddress(given: string, proxy: string, open?: string, direct = false): string {
  if (given === "") return open ?? proxy;
  if (direct) return given;
  try {
    const host = new URL(given).hostname;
    return host === "localhost" || host === "[::1]" || /^127\./.test(host) ? given : proxy;
  } catch {
    return proxy;
  }
}
