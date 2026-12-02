/* tslint:disable */
/* eslint-disable */
/**
 * The `ReadableStreamType` enum.
 *
 * *This API requires the following crate features to be activated: `ReadableStreamType`*
 */

type ReadableStreamType = "bytes";

export class IntoUnderlyingByteSource {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    pull(controller: ReadableByteStreamController): Promise<any>;
    start(controller: ReadableByteStreamController): void;
    readonly autoAllocateChunkSize: number;
    readonly type: ReadableStreamType;
}

export class IntoUnderlyingSink {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    abort(reason: any): Promise<any>;
    close(): Promise<any>;
    write(chunk: any): Promise<any>;
}

export class IntoUnderlyingSource {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    pull(controller: ReadableStreamDefaultController): Promise<any>;
}

export class WrappedProvingProvider {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    check(ser_preimage: Uint8Array, _key_location: string): Promise<any[]>;
    getParams(k: number): Promise<any>;
    lookupKey(key_location: string): Promise<any>;
    prove(ser_preimage: Uint8Array, _key_location: string, overwrite_binding_input?: bigint | null): Promise<Uint8Array>;
}

export class Zkir {
    free(): void;
    [Symbol.dispose](): void;
    static deserialize(bytes: Uint8Array): Zkir;
    static fromJson(json: string): Zkir;
    getK(): number;
    constructor();
    serialize(): Uint8Array;
}

export function check(ser_preimage: Uint8Array, provider: any): Promise<any[]>;

export function initThreadPool(num_threads: number): Promise<any>;

export function jsonIrToBinary(json: string): Uint8Array;

export function prove(ser_preimage: Uint8Array, provider: any, overwrite_binding_input?: bigint | null): Promise<Uint8Array>;

export function provingProvider(km_provider: any): WrappedProvingProvider;

export class wbg_rayon_PoolBuilder {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    build(): void;
    numThreads(): number;
    receiver(): number;
}

export function wbg_rayon_start_worker(receiver: number): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly __wbg_wrappedprovingprovider_free: (a: number, b: number) => void;
    readonly __wbg_zkir_free: (a: number, b: number) => void;
    readonly check: (a: any, b: any) => any;
    readonly jsonIrToBinary: (a: number, b: number) => [number, number, number];
    readonly prove: (a: any, b: any, c: number) => any;
    readonly wrappedprovingprovider_check: (a: number, b: any, c: number, d: number) => any;
    readonly wrappedprovingprovider_getParams: (a: number, b: number) => [number, number, number];
    readonly wrappedprovingprovider_lookupKey: (a: number, b: number, c: number) => [number, number, number];
    readonly wrappedprovingprovider_prove: (a: number, b: any, c: number, d: number, e: number) => any;
    readonly zkir_deserialize: (a: any) => [number, number, number];
    readonly zkir_fromJson: (a: number, b: number) => [number, number, number];
    readonly zkir_getK: (a: number) => number;
    readonly zkir_new: () => [number, number, number];
    readonly zkir_serialize: (a: number) => [number, number, number];
    readonly provingProvider: (a: any) => number;
    readonly __wbg_intounderlyingbytesource_free: (a: number, b: number) => void;
    readonly intounderlyingbytesource_autoAllocateChunkSize: (a: number) => number;
    readonly intounderlyingbytesource_cancel: (a: number) => void;
    readonly intounderlyingbytesource_pull: (a: number, b: any) => any;
    readonly intounderlyingbytesource_start: (a: number, b: any) => void;
    readonly intounderlyingbytesource_type: (a: number) => number;
    readonly __wbg_intounderlyingsink_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingsource_free: (a: number, b: number) => void;
    readonly intounderlyingsink_abort: (a: number, b: any) => any;
    readonly intounderlyingsink_close: (a: number) => any;
    readonly intounderlyingsink_write: (a: number, b: any) => any;
    readonly intounderlyingsource_cancel: (a: number) => void;
    readonly intounderlyingsource_pull: (a: number, b: any) => any;
    readonly __wbg_wbg_rayon_poolbuilder_free: (a: number, b: number) => void;
    readonly initThreadPool: (a: number) => any;
    readonly wbg_rayon_poolbuilder_build: (a: number) => void;
    readonly wbg_rayon_poolbuilder_numThreads: (a: number) => number;
    readonly wbg_rayon_poolbuilder_receiver: (a: number) => number;
    readonly wbg_rayon_start_worker: (a: number) => void;
    readonly wasm_bindgen_2ebf3c53f41397a5___closure__destroy___dyn_core_4b2fe4402c7466d3___ops__function__FnMut__wasm_bindgen_2ebf3c53f41397a5___JsValue____Output_______: (a: number, b: number) => void;
    readonly wasm_bindgen_2ebf3c53f41397a5___convert__closures_____invoke___wasm_bindgen_2ebf3c53f41397a5___JsValue__wasm_bindgen_2ebf3c53f41397a5___JsValue_____: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_2ebf3c53f41397a5___convert__closures_____invoke___wasm_bindgen_2ebf3c53f41397a5___JsValue_____: (a: number, b: number, c: any) => void;
    readonly memory: WebAssembly.Memory;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_thread_destroy: (a?: number, b?: number, c?: number) => void;
    readonly __wbindgen_start: (a: number) => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput, memory?: WebAssembly.Memory, thread_stack_size?: number }} module - Passing `SyncInitInput` directly is deprecated.
 * @param {WebAssembly.Memory} memory - Deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput, memory?: WebAssembly.Memory, thread_stack_size?: number } | SyncInitInput, memory?: WebAssembly.Memory): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput>, memory?: WebAssembly.Memory, thread_stack_size?: number }} module_or_path - Passing `InitInput` directly is deprecated.
 * @param {WebAssembly.Memory} memory - Deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput>, memory?: WebAssembly.Memory, thread_stack_size?: number } | InitInput | Promise<InitInput>, memory?: WebAssembly.Memory): Promise<InitOutput>;
