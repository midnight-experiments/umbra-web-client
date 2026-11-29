/// <reference lib="webworker" />
/**
 * One thread of the scan: its own instance of the kernel. The page makes these workers and hands each a port whose
 * other end the wallet's worker holds; over it come the compiled kernel, once, then pieces of entries to test.
 */

import { Kernel } from "../../vendor/universal-client/scan/web/kernel.ts";

interface Job {
  readonly module?: WebAssembly.Module;
  readonly id?: number;
  readonly entries?: Uint8Array;
  readonly secret?: Uint8Array;
}

function serve(port: MessagePort): void {
  let kernel: Kernel | undefined;
  port.onmessage = (event: MessageEvent<Job>) => {
    const { module, id, entries, secret } = event.data;
    if (module !== undefined) {
      try {
        kernel = new Kernel(module);
        port.postMessage({ ready: true });
      } catch (error) {
        port.postMessage({ ready: false, error: (error as Error).message });
      }
      return;
    }
    try {
      if (kernel === undefined) throw new Error("the scan worker holds no kernel yet");
      const hits = kernel.scan(entries!, secret!);
      secret!.fill(0);
      port.postMessage({ id, hits });
    } catch (error) {
      port.postMessage({ id, error: (error as Error).message });
    }
  };
}

self.onmessage = (event: MessageEvent<{ port?: MessagePort }>) => {
  if (event.data.port !== undefined) serve(event.data.port);
};
