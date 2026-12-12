import type { IModulePlugin } from "@sourceacademy/conductor/module";
import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { DataType, IDataHandler, TypedValue } from "@sourceacademy/conductor/types";
import { PyWasmEvaluator3 } from "../conductor/PyWasmEvaluator";
import { getJspi } from "../engines/wasm/moduleInterop";

/** Minimal IRunnerPlugin mock, mirroring pvml-modules.test.ts's: a
 * registerPlugin that hands loadImports a fake module loader bound to the
 * registering evaluator (the real ModuleLoaderRunnerPlugin likewise
 * captures the evaluator it's constructed with). `withModuleLoader: false`
 * omits registerPlugin entirely, for asserting that import-free chunks
 * never touch the plugin pathway. */
function makeMockConductor(withModuleLoader: boolean = true) {
  const results: unknown[] = [];
  const errors: unknown[] = [];
  const outputs: string[] = [];
  let dataHandler: IDataHandler | undefined;
  const conductor = {
    sendResult: (r: unknown) => results.push(r),
    sendError: (e: unknown) => errors.push(e),
    sendOutput: (m: string) => outputs.push(m),
    // Both also called by registerAutoCompletePlugin at construction time, regardless of
    // withModuleLoader - registerPlugin gets overridden below when the module loader is wanted.
    registerPlugin: () => undefined,
    hostLoadPlugin: () => Promise.resolve(),
    ...(withModuleLoader && {
      registerPlugin: (cls: { name: string }, _conductor: unknown, evaluator: IDataHandler) => {
        if (cls.name.includes("DataVisualizer")) return { resetRun: () => Promise.resolve() };
        dataHandler = evaluator;
        return makeFakeLoader(evaluator);
      },
    }),
  } as unknown as IRunnerPlugin;
  return { conductor, results, errors, outputs, getDataHandler: () => dataHandler! };
}

/** Builds a fake conductor module ("testmod") exercising the DataType
 * shapes the WASM converter (moduleInterop.ts) actually handles: a
 * constant, a plain function, a higher-order function (module -> Python
 * callback), and an opaque handle round-trip. ARRAY isn't included —
 * moduleInterop.ts's typedToHostValue doesn't support it yet. */
async function makeTestModule(dh: IDataHandler): Promise<IModulePlugin> {
  const num = (value: number): TypedValue<DataType.NUMBER> => ({ type: DataType.NUMBER, value });

  const double = await dh.closure_make(
    { returnType: DataType.NUMBER, args: [DataType.NUMBER] },
    // eslint-disable-next-line @typescript-eslint/require-await
    async function* (x: TypedValue<DataType.NUMBER>) {
      return num(x.value * 2);
    },
  );

  const onlyNumber = await dh.closure_make(
    { returnType: DataType.NUMBER, args: [DataType.NUMBER] },
    // eslint-disable-next-line @typescript-eslint/require-await
    async function* (x: TypedValue<DataType.NUMBER>) {
      return x;
    },
  );

  const applyTwice = await dh.closure_make(
    { returnType: DataType.NUMBER, args: [DataType.CLOSURE, DataType.NUMBER] },
    async function* (f: TypedValue<DataType.CLOSURE>, x: TypedValue<DataType>) {
      const once = yield* dh.closure_call(f, [x], DataType.NUMBER);
      const twice = yield* dh.closure_call(f, [once], DataType.NUMBER);
      return twice;
    },
  );

  const makeThing = await dh.closure_make(
    { returnType: DataType.OPAQUE, args: [] },
    async function* () {
      return dh.opaque_make({ secret: 7 });
    },
  );

  const readThing = await dh.closure_make(
    { returnType: DataType.NUMBER, args: [DataType.OPAQUE] },
    async function* (o: TypedValue<DataType.OPAQUE>) {
      return num(((await dh.opaque_get(o)) as { secret: number }).secret);
    },
  );

  // Calls its closure argument with 3 plain arguments at once (rather than
  // apply_twice's 1-argument-at-a-time calls) — checks argument-index
  // bookkeeping across more than a single slot.
  const callWithThree = await dh.closure_make(
    { returnType: DataType.NUMBER, args: [DataType.CLOSURE] },
    async function* (f: TypedValue<DataType.CLOSURE>) {
      return yield* dh.closure_call(f, [num(1), num(2), num(3)], DataType.NUMBER);
    },
  );

  return {
    exports: [
      { symbol: "answer", value: num(42) },
      { symbol: "flag", value: { type: DataType.BOOLEAN, value: true } },
      { symbol: "greeting", value: { type: DataType.CONST_STRING, value: "hello" } },
      { symbol: "double", value: double },
      { symbol: "only_number", value: onlyNumber },
      { symbol: "apply_twice", value: applyTwice },
      { symbol: "make_thing", value: makeThing },
      { symbol: "read_thing", value: readThing },
      { symbol: "call_with_three", value: callWithThree },
    ],
  } as unknown as IModulePlugin;
}

/** A fake module loader that serves "testmod" (built against `dh`) and
 * rejects everything else — what the mock conductor's registerPlugin hands
 * back to loadImports. */
function makeFakeLoader(dh: IDataHandler) {
  return {
    requestModule: async (moduleName: string) => {
      if (moduleName !== "testmod") {
        throw new Error(`no such module: ${moduleName}`);
      }
      return makeTestModule(dh);
    },
  };
}

describe("PyWasmEvaluator module imports", () => {
  test("imports a numeric constant", async () => {
    const { conductor, errors, outputs } = makeMockConductor();
    const evaluator = new PyWasmEvaluator3(conductor);

    await evaluator.evaluateChunk("from testmod import answer\nprint(answer)\n");

    expect(errors).toEqual([]);
    // evaluateChunk runs in interactive mode, so the chunk's own final
    // expression value (print()'s own None return) is rendered too, after
    // whatever print() itself already sent to output.
    expect(outputs).toEqual(["42.0", "None"]);
  });

  test("imports a bool and a string constant", async () => {
    const { conductor, errors, outputs } = makeMockConductor();
    const evaluator = new PyWasmEvaluator3(conductor);

    await evaluator.evaluateChunk(
      "from testmod import flag, greeting\nprint(flag)\nprint(greeting)\n",
    );

    expect(errors).toEqual([]);
    expect(outputs).toEqual(["True", "hello", "None"]);
  });

  test("imports under an alias", async () => {
    const { conductor, errors, outputs } = makeMockConductor();
    const evaluator = new PyWasmEvaluator3(conductor);

    await evaluator.evaluateChunk("from testmod import answer as a\nprint(a)\n");

    expect(errors).toEqual([]);
    expect(outputs).toEqual(["42.0", "None"]);
  });

  test("a chunk with no imports never touches the module loader", async () => {
    const { conductor, errors, outputs } = makeMockConductor(false);
    const evaluator = new PyWasmEvaluator3(conductor);

    await evaluator.evaluateChunk("print(1 + 1)\n");

    expect(errors).toEqual([]);
    expect(outputs).toEqual(["2", "None"]);
  });

  test("an unknown module reports an error", async () => {
    const { conductor, errors } = makeMockConductor();
    const evaluator = new PyWasmEvaluator3(conductor);

    await evaluator.evaluateChunk("from nope import x\nprint(x)\n");

    expect(errors.length).toBeGreaterThan(0);
  });

  test("an unknown export name reports an error", async () => {
    const { conductor, errors } = makeMockConductor();
    const evaluator = new PyWasmEvaluator3(conductor);

    await evaluator.evaluateChunk("from testmod import nonexistent\nprint(nonexistent)\n");

    expect(errors.length).toBeGreaterThan(0);
  });

  test("a relative import ('from .foo import x') is rejected, not silently treated as a conductor module", async () => {
    // WASM doesn't implement local-file imports (see py2js) — this must
    // reject explicitly rather than requesting a conductor module literally
    // named "foo".
    const { conductor, errors } = makeMockConductor(false);
    const evaluator = new PyWasmEvaluator3(conductor);

    await evaluator.evaluateChunk("from .foo import x\n");

    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toMatch(/relative imports/);
  });

  // Calling an imported module *function* requires JSPI (WebAssembly.Suspending/
  // promising) — absent on this runtime, it's supposed to fail loudly (see
  // index.ts) rather than hang or silently misbehave; present, the call must
  // actually go through, JSPI suspend-and-resume included.
  if (getJspi()) {
    test("calls an imported module function (JSPI available)", async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyWasmEvaluator3(conductor);

      await evaluator.evaluateChunk("from testmod import double\nprint(double(21))\n");

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["42.0", "None"]);
    });

    test("imported functions keep their identity across REPL chunks", async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyWasmEvaluator3(conductor);

      await evaluator.evaluateChunk("from testmod import double\n");
      await evaluator.evaluateChunk("from testmod import only_number\n");
      outputs.length = 0;
      await evaluator.evaluateChunk("print(double(21))\nprint(only_number(5))\n");

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["42.0", "5.0", "None"]);
    });

    test("a later chunk with no imports calls a module function through an earlier chunk's function", async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyWasmEvaluator3(conductor);

      await evaluator.evaluateChunk(
        "from testmod import double\ndef f(x):\n    return double(x)\n",
      );
      outputs.length = 0;
      await evaluator.evaluateChunk("print(f(21))\nprint(double(4))\n");

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["42.0", "8.0", "None"]);
    });

    test("reports the defining chunk's source location for a retained module call", async () => {
      const { conductor, errors } = makeMockConductor();
      const evaluator = new PyWasmEvaluator3(conductor);

      await evaluator.evaluateChunk(
        'from testmod import only_number\ndef f():\n    return only_number("not a number")\n',
      );
      await evaluator.evaluateChunk("x = 1\nf()\n");

      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toContain("TypeError at line 3");
      expect(String(errors[0])).toContain('only_number("not a number")');
    });

    test("a function compiled before the first import can call an imported function passed to it", async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyWasmEvaluator3(conductor);

      await evaluator.evaluateChunk("def invoke(f):\n    return f(21)\n");
      outputs.length = 0;
      await evaluator.evaluateChunk("from testmod import double\nprint(invoke(double))\n");

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["42.0", "None"]);
    });

    test("an imported function bound in an earlier chunk prints and calls later", async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyWasmEvaluator3(conductor);

      await evaluator.evaluateChunk(
        "from testmod import double, make_thing, read_thing\nt = make_thing()\n",
      );
      outputs.length = 0;
      await evaluator.evaluateChunk("print(read_thing(t))\nprint(double)\n");

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["7.0", "<built-in function double>", "None"]);
    });

    test("reports the Python source location for a module argument error", async () => {
      const { conductor, errors } = makeMockConductor();
      const evaluator = new PyWasmEvaluator3(conductor);

      await evaluator.evaluateChunk(
        'from testmod import only_number\nonly_number("not a number")\n',
      );

      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toContain("TypeError at line 2");
      expect(String(errors[0])).toContain('only_number("not a number")');
      expect(String(errors[0])).toContain(
        "Expected argument 0 to have type 'int' or 'float', got 'str'",
      );
    });

    test("rejects a module function called with the wrong number of arguments", async () => {
      const { conductor, errors } = makeMockConductor();
      const evaluator = new PyWasmEvaluator3(conductor);

      await evaluator.evaluateChunk("from testmod import double\ndouble(1, 2)\n");

      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toContain("TypeError at line 2");
      expect(String(errors[0])).toContain("Expected 1 argument");
    });

    test("a higher-order module function calls back into a Python closure", async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyWasmEvaluator3(conductor);

      await evaluator.evaluateChunk(
        "from testmod import apply_twice\n" +
          "def add_one(x):\n    return x + 1\n" +
          "print(apply_twice(add_one, 5))\n",
      );

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["7.0", "None"]);
    });

    test("an opaque handle round-trips through two module functions", async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyWasmEvaluator3(conductor);

      await evaluator.evaluateChunk(
        "from testmod import make_thing, read_thing\nprint(read_thing(make_thing()))\n",
      );

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["7.0", "None"]);
    });

    test("a closure argument called with more than one argument at once", async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyWasmEvaluator3(conductor);

      await evaluator.evaluateChunk(
        "from testmod import call_with_three\n" +
          "def sum3(a, b, c):\n    return a + b + c\n" +
          "print(call_with_three(sum3))\n",
      );

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["6.0", "None"]);
    });
  } else {
    test("calling an imported module function without JSPI fails loudly", async () => {
      const { conductor, errors } = makeMockConductor();
      const evaluator = new PyWasmEvaluator3(conductor);

      await evaluator.evaluateChunk("from testmod import double\nprint(double(21))\n");

      expect(errors.length).toBeGreaterThan(0);
    });
  }
});
