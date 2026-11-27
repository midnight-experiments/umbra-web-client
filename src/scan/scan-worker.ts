/// <reference lib="webworker" />
/** One thread of the scan: its own instance of the kernel, given the compiled module once, then ranges of entries. */

import { Kernel } from "../kernel/kernel.js";

let kernel: Kernel | undefined;

self.onmessage = (event: MessageEvent<{ module?: WebAssembly.Module; id?: number; entries?: Uint8Array; secret?: Uint8Array }>) => {
  const { module, id, entries, secret } = event.data;
  if (module !== undefined) {
    kernel = new Kernel(module);
    return;
  }
  try {
    const hits = kernel!.scan(entries!, secret!);
    secret!.fill(0);
    (self as unknown as Worker).postMessage({ id, hits });
  } catch (error) {
    (self as unknown as Worker).postMessage({ id, error: (error as Error).message });
  }
};
