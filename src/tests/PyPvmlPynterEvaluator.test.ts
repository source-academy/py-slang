import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import {
  isPynterWasmResultTrailer,
  matchPynterWasmFaultTrailer,
  PyPvmlPynterEvaluator,
} from "../conductor/PyPvmlPynterEvaluator";
import OpCodes from "../engines/pvml/opcodes";

/** Minimal IRunnerPlugin mock: PyPvmlPynterEvaluator calls sendResult/
 * sendError/sendOutput on its `conductor`, plus registerPlugin/hostLoadPlugin
 * once at construction time (registerAutoCompletePlugin). */
function makeMockConductor() {
  const results: unknown[] = [];
  const errors: unknown[] = [];
  const outputs: string[] = [];
  const conductor = {
    sendResult: (r: unknown) => results.push(r),
    sendError: (e: unknown) => errors.push(e),
    sendOutput: (m: string) => outputs.push(m),
    registerPlugin: () => undefined,
    hostLoadPlugin: () => Promise.resolve(),
  } as unknown as IRunnerPlugin;
  return { conductor, results, errors, outputs };
}

// Pynter only actually runs as a compiled WASM binary, and Jest stubs the
// .wasm import out entirely (see src/tests/__mocks__/wasm.js) — Pynter's
// computational correctness is exercised elsewhere, against the native
// binary (native-pynter.test.ts, operator-conformance-pynter.test.ts). These
// tests can't check computed results; they check evaluateChunk's own
// behavior around compilation and WASM instantiation.
describe("PyPvmlPynterEvaluator", () => {
  test("a WASM instantiation failure reports via sendError rather than hanging forever", async () => {
    const { conductor, errors } = makeMockConductor();
    const evaluator = new PyPvmlPynterEvaluator(conductor);

    await evaluator.evaluateChunk("print(1)\n");

    expect(errors).toHaveLength(1);
  });

  test("a genuine compile-time error (e.g. name error) reports via sendError, not a thrown exception", async () => {
    const { conductor, errors } = makeMockConductor();
    const evaluator = new PyPvmlPynterEvaluator(conductor);

    await evaluator.evaluateChunk("undefined_name\n");

    expect(errors).toHaveLength(1);
  });
});

describe("isPynterWasmResultTrailer", () => {
  // The success trailer is pure noise — evaluateChunk already reads the
  // result value directly off siwasm_run's return pointer — so it's just
  // dropped, with nothing captured out of it.
  test.each([
    "Program exited with result type undefined: undefined",
    "Program exited with result type integer: 42",
  ])("matches the WASM success trailer line %j", text => {
    expect(isPynterWasmResultTrailer(text)).toBe(true);
  });

  test.each(["42", "Program exited early", "Program exited unsuccessfully: divide by zero"])(
    "does not match %j",
    text => {
      expect(isPynterWasmResultTrailer(text)).toBe(false);
    },
  );
});

describe("matchPynterWasmFaultTrailer", () => {
  // On a fault, siwasm_run's return pointer is left zeroed (type 0), so this
  // trailer is the ONLY place the fault name (e.g. "divide by zero",
  // "program called error()") appears — it must be captured, not just
  // dropped like the success trailer, or the fault reason is lost entirely
  // rather than merely mislabeled as program output.
  test.each([
    ["Program exited unsuccessfully: divide by zero", "divide by zero"],
    ["Program exited unsuccessfully: program called error()", "program called error()"],
    ["Program exited unsuccessfully: index error", "index error"],
  ])("captures the fault name out of %j", (text, expected) => {
    expect(matchPynterWasmFaultTrailer(text)).toBe(expected);
  });

  test.each(["42", "Program exited early", "Program exited with result type undefined: undefined"])(
    "does not match %j",
    text => {
      expect(matchPynterWasmFaultTrailer(text)).toBeUndefined();
    },
  );
});

describe("PyPvmlPynterEvaluator fault handling", () => {
  // Simulates what the real WASM print callback would receive on a fault
  // (see lib.c: it prints the fault trailer, then siwasm_run returns a
  // zeroed result pointer, so readReturnValue's default case throws
  // "Unknown return type: 0" — reproduced here directly since Jest can't run
  // the actual WASM module). Confirms the evaluator turns that opaque throw
  // into an error naming the actual fault, using the trailer text it
  // captured along the way, rather than losing the fault name once the
  // trailer line itself stops being forwarded to sendOutput.
  test("a captured fault trailer produces a fault-named error instead of the raw 'Unknown return type' throw", async () => {
    const { conductor, errors, outputs } = makeMockConductor();
    const evaluator = new PyPvmlPynterEvaluator(conductor);
    const mutableEvaluator = evaluator as unknown as {
      lastFault: string | undefined;
      preludeLoaded: boolean;
      session: unknown;
    };

    // evaluateChunk resets lastFault right before running the chunk, then
    // the real print callback would set it back during that synchronous
    // WASM call (before siwasm_run's return throws readReturnValue's generic
    // error) — reproduced here by having the mock session do the same.
    mutableEvaluator.preludeLoaded = true;
    mutableEvaluator.session = {
      nextOffset: () => 0,
      faultOffsets: () => [],
      run: () => {
        mutableEvaluator.lastFault = "program called error()";
        throw new Error("Unknown return type: 0");
      },
    };

    await evaluator.evaluateChunk("error('asdf')\n");

    expect(outputs).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain("program called error()");
    expect(String(errors[0])).not.toMatch(/Unknown return type/);
  });
});

describe("PyPvmlPynterEvaluator fault lines", () => {
  // A session that loads what it is given, and faults where `fault` says.
  function makeFakeSession(fault: (binaries: Uint8Array[]) => number[] | undefined) {
    const binaries: Uint8Array[] = [];
    let end = 0;
    let offsets: number[] = [];
    let onFault = () => {};
    return {
      binaries,
      setOnFault: (callback: () => void) => (onFault = callback),
      nextOffset: () => (end + 3) & ~3,
      faultOffsets: () => offsets,
      run(binary: Uint8Array) {
        end = this.nextOffset() + binary.length;
        binaries.push(binary);
        const faulted = fault(binaries);
        if (faulted) {
          offsets = faulted;
          onFault();
          throw new Error("Unknown return type: 0");
        }
        return { type: "undefined" as const };
      },
    };
  }

  // The address of the first instruction with `opcode`, which must be nowhere else in the binary.
  function addressOf(binary: Uint8Array, base: number, opcode: OpCodes) {
    const index = binary.indexOf(opcode, binary.length - 20);
    expect(index).toBeGreaterThan(0);
    return base + index;
  }

  async function run(chunks: string[], session: ReturnType<typeof makeFakeSession>) {
    const { conductor, errors } = makeMockConductor();
    const evaluator = new PyPvmlPynterEvaluator(conductor);
    const internals = evaluator as unknown as { lastFault?: string; session: unknown };
    internals.session = session;
    session.setOnFault(() => (internals.lastFault = "type error"));
    for (const chunk of chunks) await evaluator.evaluateChunk(chunk);
    return errors as { message: string; line?: number }[];
  }

  test("a fault is placed at the line of the faulting instruction, in an earlier chunk too", async () => {
    let base = 0;
    let address = 0;
    const session = makeFakeSession(binaries => {
      // 0 is the library, 1 the chunk that declares f, 2 the chunk that calls it.
      if (binaries.length === 2) {
        address = addressOf(binaries[1], base, OpCodes.NEGG);
      }
      base = session.nextOffset();
      // An address in the library has no line, so the next one places the error.
      return binaries.length === 3 ? [20, address] : undefined;
    });

    const errors = await run(["def f(x):\n    y = 1\n    return -x\n", "f(None)\n"], session);

    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe("Pynter fault: type error");
    expect(errors[0].line).toBe(3);
  });

  test("a fault with no known line has none", async () => {
    const session = makeFakeSession(binaries => (binaries.length === 2 ? [20] : undefined));

    const errors = await run(["1\n"], session);

    expect(errors[0].line).toBeUndefined();
  });
});
