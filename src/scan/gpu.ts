/**
 * The scan of the commitments file on the device's GPU, through WebGPU, where the browser has it. The scanner is used
 * only after it gave the known matches of a known file, and the wallet confirms every match with the CPU kernel.
 */

import { openGpu } from "../../vendor/universal-client/scan/webgpu/device.ts";
import type { PoseidonConstants } from "../../vendor/universal-client/scan/webgpu/field.ts";
import poseidon from "../../vendor/universal-client/scan/webgpu/poseidon-constants.json";
import { GpuScanner } from "../../vendor/universal-client/scan/webgpu/scan.ts";
import { SELF_TEST } from "../../vendor/universal-client/scan/webgpu/self-test.ts";
import { fromHex } from "../lib/bytes.js";
import type { Scanner } from "../platform/types.js";

export interface GpuScan {
  readonly scan: Scanner;
  /** The adapter, for the page. */
  readonly description: string;
}

/** A GPU scanner that passed its check, or a reason there is none here. */
export async function gpuScan(): Promise<GpuScan | { readonly unavailable: string }> {
  try {
    const gpu = await openGpu();
    if (gpu === null) return { unavailable: "this browser has no WebGPU adapter" };
    const scanner = await GpuScanner.create(gpu.device, poseidon as PoseidonConstants);
    const found = await scanner.scan(fromHex(SELF_TEST.file), fromHex(SELF_TEST.secret, 32));
    if (found.length !== SELF_TEST.matches.length || found.some((p, i) => p !== SELF_TEST.matches[i])) {
      await scanner.close();
      return { unavailable: "the GPU scanner did not give the known matches of its check" };
    }
    return {
      description: gpu.description,
      scan: async (entries, secret, progress) => {
        const hits = await scanner.scan(entries, secret);
        progress?.(entries.length / 36, entries.length / 36);
        return hits;
      },
    };
  } catch (error) {
    return { unavailable: (error as Error).message };
  }
}
