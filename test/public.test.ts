import { describe, expect, it } from "vitest";

import { defaultAddress, PUBLIC_NODE, PUBLIC_SERVER } from "../src/net/public.js";

describe("an address's default in Config", () => {
  const proxy = "http://127.0.0.1:10572/umbra";

  it("is the public one, called directly, when the dev server was given none", () => {
    expect(defaultAddress("", proxy, PUBLIC_SERVER)).toBe("https://preprod-umbradb.zkdojo.com");
    expect(defaultAddress("", "ws://127.0.0.1:10572/midnight-node", PUBLIC_NODE)).toBe("wss://preprod-rpc.zkdojo.com");
  });

  it("is the page's proxy when none was given and there is no public one", () => {
    expect(defaultAddress("", "http://127.0.0.1:10572/prover")).toBe("http://127.0.0.1:10572/prover");
  });

  it("is the given address when it is on this machine", () => {
    for (const given of ["http://127.0.0.1:10540", "http://localhost:10540", "http://[::1]:10540"]) {
      expect(defaultAddress(given, proxy, PUBLIC_SERVER)).toBe(given);
    }
  });

  it("is the page's proxy for a given address on another machine, or one that is no address", () => {
    expect(defaultAddress("ws://192.168.1.20:9944", proxy, PUBLIC_NODE)).toBe(proxy);
    expect(defaultAddress("not an address", proxy, PUBLIC_SERVER)).toBe(proxy);
    // A build for a host that only serves files has no proxy: the address given is the default as it is.
    expect(defaultAddress("https://preview.umbradb.example", proxy, PUBLIC_SERVER, true)).toBe("https://preview.umbradb.example");
    expect(defaultAddress("", proxy, PUBLIC_SERVER, true)).toBe(PUBLIC_SERVER);
  });
});
