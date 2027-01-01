import pynterwasm from "@sourceacademy/pynter-wasm";
import wasm from "@sourceacademy/pynter-wasm/pynterwasm.wasm";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type EmscriptenModule = any;

export type PynterValue =
  | { type: "undefined" }
  | { type: "NoneType" }
  | { type: "bool"; value: boolean }
  | { type: "int"; value: number }
  | { type: "float"; value: number }
  | { type: "string"; value: string };

export interface PynterSession {
  /** Where the next binary will be loaded: the `baseAddress` to assemble it with. */
  nextOffset: () => number;
  run: (binary: Uint8Array) => PynterValue;
  /**
   * Where the last run faulted, as addresses: the faulting instruction, then the calls that led to
   * it, innermost first.
   */
  faultOffsets: () => number[];
}

const HEAP_SIZE = 0x100000;
const SESSION_CODE_SIZE = 0x100000;

interface PynterModule {
  createSession: () => PynterSession;
  module: EmscriptenModule;
  alloc_heap: (size: number) => void;
  alloc: (size: number) => number;
  free: (ptr: number) => void;
  run: (ptr: number, size: number) => number;
  runBinary: (buffer: Uint8Array) => PynterValue;
}

// Initialize the Pynter WASM module
export default async function init(props: Record<string, unknown> = {}): Promise<PynterModule> {
  // Emscripten's generated createWasm() (pynterwasm.js) only resolves via the
  // success callback passed to Module.instantiateWasm — it never observes
  // the promise instantiateWasm itself returns. So if `wasm(imports)` below
  // rejects (WASM unsupported, a fetch/network failure, a malformed binary,
  // ...), the success callback never fires and this whole pynterwasm(...)
  // call — and thus init() — hangs forever instead of ever resolving or
  // rejecting. Race it against a promise we control so a genuine
  // instantiation failure still rejects init(), rather than leaving a caller
  // (e.g. PyPvmlPynterEvaluator.evaluateChunk) awaiting it indefinitely.
  let onInstantiateFailure: (err: unknown) => void = () => {};
  const instantiateFailure = new Promise<never>((_resolve, reject) => {
    onInstantiateFailure = reject;
  });

  const modulePromise = pynterwasm({
    instantiateWasm(
      imports: WebAssembly.Imports,
      callback: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
    ) {
      return wasm(imports).then((result: WebAssembly.WebAssemblyInstantiatedSource) => {
        callback(result.instance, result.module);
        return result.instance.exports;
      }, onInstantiateFailure);
    },
    ...props,
  });

  const module = await Promise.race([modulePromise, instantiateFailure]);

  if (!module.cwrap) {
    console.error("module has no cwrap", module);
    throw new Error("module has no cwrap");
  }

  // These are the WASM-exported symbol names actually compiled into
  // pynterwasm.wasm (see Pynter's devices/wasm/wasm/lib.c); they keep
  // Pynter's internal "si"-prefix convention, which this rename didn't touch.
  //
  // `undefined` (not `null`) for a void return type: Emscripten's own
  // upstream cwrap JSDoc types returnType as `{string=}`, narrower than
  // ccall's `{string|null=}` — an asymmetry that carries through to the
  // --emit-tsd output @sourceacademy/pynter-wasm actually ships (verified
  // directly against its published .d.ts), so `null` doesn't type-check
  // here even though it's the more common Emscripten convention elsewhere
  // (see the equivalent README example in source-academy/pynter#18, which
  // isn't bound to this package's real, narrower shipped types the way
  // this call site is).
  const alloc_heap = module.cwrap("siwasm_alloc_heap", undefined, ["number"]);
  const alloc = module.cwrap("siwasm_alloc", "number", ["number"]);
  const free = module.cwrap("siwasm_free", undefined, ["number"]);
  const run = module.cwrap("siwasm_run", "number", ["number", "number"]);

  // Initialise the Pynter heap (required before any run call)
  alloc_heap(HEAP_SIZE);

  const readReturnValue = (resPtr: number): PynterValue => {
    const u8 = module.HEAPU8;
    const dv = new DataView(u8.buffer);
    const type = dv.getUint32(resPtr, true);
    // pynter_value_t's union starts at offset 8 (the NaN-box is 64-bit, so
    // the union is 8-byte aligned); it was offset 4 with the old 32-bit layout.
    const valuePtr = resPtr + 8;
    const raw32 = dv.getUint32(valuePtr, true);

    switch (type) {
      case 1: // pynter_type_undefined
        return { type: "undefined" };
      case 2: // pynter_type_none
        return { type: "NoneType" };
      case 3: // pynter_type_boolean
        return { type: "bool", value: raw32 === 1 };
      case 4: // pynter_type_integer (32-bit signed)
        return { type: "int", value: dv.getInt32(valuePtr, true) };
      case 5: // pynter_type_float (IEEE-754 float64)
        return { type: "float", value: dv.getFloat64(valuePtr, true) };
      case 6: {
        // pynter_type_string: raw32 is a pointer to null-terminated string
        const bytearray = module.HEAPU8.subarray(raw32, module.HEAPU8.indexOf(0, raw32));
        return { type: "string", value: new TextDecoder("utf-8").decode(bytearray) };
      }
      case 7: // pynter_type_array
        throw new Error("Type not yet supported");
      case 8: // pynter_type_function
        throw new Error("Type not yet supported");
      default:
        throw new Error(`Unknown return type: ${type}`);
    }
  };

  const runBinary = (buffer: Uint8Array): PynterValue => {
    const ptr = alloc(buffer.length);
    if (!ptr) {
      throw new Error("Failed to allocate WASM memory");
    }

    try {
      module.HEAPU8.set(buffer, ptr);
      const resPtr = run(ptr, buffer.length);
      return readReturnValue(resPtr);
    } finally {
      free(ptr);
    }
  };

  // A session keeps every binary that it has run, at a fixed address, because values on the heap
  // point into them. runBinary ends the session.
  const createSession = (): PynterSession => {
    const sessionRun = module.cwrap("siwasm_session_run", "number", ["number", "number", "number"]);
    const code = alloc(SESSION_CODE_SIZE);
    if (!code) {
      throw new Error("Failed to allocate WASM memory");
    }
    const faultOffset = module.cwrap("siwasm_fault_offset", "number", ["number"]);
    alloc_heap(HEAP_SIZE);
    let end = 0;
    const nextOffset = () => (end + 3) & ~3;

    return {
      nextOffset,
      faultOffsets: () => {
        const offsets: number[] = [];
        for (let offset = faultOffset(0); offset >= 0; offset = faultOffset(offsets.length)) {
          offsets.push(offset);
        }
        return offsets;
      },
      run: binary => {
        const offset = nextOffset();
        if (offset + binary.length > SESSION_CODE_SIZE) {
          throw new Error("The session is too long for Pynter. Run the program again.");
        }
        module.HEAPU8.set(binary, code + offset);
        end = offset + binary.length;
        return readReturnValue(sessionRun(code, offset, end));
      },
    };
  };

  return {
    createSession,
    module,
    alloc_heap,
    alloc,
    free,
    run,
    runBinary,
  };
}
