import { execFileSync } from "node:child_process";
import path from "node:path";
import { ConductorError, ErrorType } from "@sourceacademy/conductor/common";
import { ExprNS, StmtNS } from "../ast-types";
import { Context } from "../engines/cse/context";
import { CSEResultPromise, evaluate, IOptions } from "../engines/cse/interpreter";
import { Stash, Value } from "../engines/cse/stash";
import { displayError } from "../engines/cse/streams";
import { PVMLCompiler } from "../engines/pvml/pvml-compiler";
import { PVMLInterpreter } from "../engines/pvml/pvml-interpreter";
import { PVMLBoxType } from "../engines/pvml/types";
import { RuntimeSourceError } from "../errors";
import { parse } from "../parser/parser-adapter";
import { analyzeWithEnvironments, Resolver } from "../resolver";
import { RunError, VARIANT_GROUPS } from "../runner";
import { runCodePvmlDetailed } from "../pvml-runner";
import math from "../stdlib/math";
import misc from "../stdlib/misc";
import { Group, toPythonFloat, toPythonString } from "../stdlib/utils";
import { Token, TokenType } from "../tokenizer";
import { PyComplexNumber, RecursivePartial, Result } from "../types";
import { FeatureNotSupportedError, makeValidatorsForChapter } from "../validator";
import { BreakContinueOutsideLoopError } from "../validator/types";
import Stmt = StmtNS.Stmt;

/** Test-local runner: loads the groups, then parses, resolves and evaluates `code`. */
async function runInContext(
  code: string,
  context: Context,
  options: RecursivePartial<IOptions> = {},
): Promise<Result> {
  // Load groups into context (builtins + preludes)
  if (!options.isPrelude && options.groups) {
    let prelude = "";
    for (const group of options.groups as Group[]) {
      for (const [name, value] of group.builtins) {
        context.nativeStorage.builtins.set(name, value);
      }
      prelude += group.prelude + "\n";
    }
    if (prelude.trim()) {
      await runInContext(prelude, context, { ...options, isPrelude: true, groups: [] });
    }
  }

  let pyAst: Stmt;
  try {
    const script = code + "\n";
    pyAst = parse(script);
    if (!options.isPrelude) {
      const resolver = new Resolver(
        script,
        pyAst,
        makeValidatorsForChapter(options.variant ?? 1),
        (options.groups as Group[]) ?? [],
        Object.keys(context.runtime.environments[0].head),
      );
      const errors = resolver.resolve(pyAst);
      if (errors.length > 0) throw errors[0];
    }
  } catch (error) {
    await displayError(context, error, ErrorType.EVALUATOR_SYNTAX);
    return CSEResultPromise(context, { type: "error", message: String(error) });
  }

  const result = await evaluate(code, pyAst, context, options);
  return CSEResultPromise(context, result);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Class<T> = new (...args: any[]) => T;

export type TestOutputValue =
  | bigint
  | number
  | boolean
  | string
  | null
  | PyComplexNumber
  | TestOutputValue[];

export type TestErrorValue = Class<RuntimeSourceError> | Class<Error>;

export type TestExpectedValue = TestOutputValue | TestErrorValue;
/**
 * TestCases is a mapping from arguments to `describe` blocks, which map to an array of tuples of the form [code, expected, output], where:
 * - `code` is the code to be executed
 * - `expected` is the expected value of the expression, which can be a primitive value, null (for None), or an error class (for expected errors)
 * - `output` is the expected output to be printed to the console, or null if no output is expected
 */
export type TestCases = Record<string, [string, TestExpectedValue, string[] | null][]>;

export function toPythonAst(text: string): Stmt {
  const script = text + "\n";
  return parse(script);
}

export function toPythonAstAndResolve(text: string, variant: number): Stmt {
  const script = text + "\n";
  const ast = toPythonAst(text);
  const resolver = new Resolver(script, ast, makeValidatorsForChapter(variant), [misc, math]);
  const errors = resolver.resolve(ast);
  if (errors.length > 0) {
    throw errors[0];
  }
  return ast;
}

type InternalTestCase = {
  label: TestExpectedValue;
  code: string;
  expected: TestExpectedValue;
  output: string[] | null;
};

export const createInternalTestCases = (tests: TestCases[string]): InternalTestCase[] => {
  return tests.map(([code, expected, output]) => ({
    label:
      JSON.stringify(code) +
      " should " +
      (expected instanceof Function &&
      (expected.prototype instanceof RuntimeSourceError || expected.prototype instanceof Error)
        ? "throw " + expected.name
        : "return " + expected),
    code,
    expected,
    output,
  }));
};

type OutputType =
  | {
      type: "stdout";
      value: string;
    }
  | {
      type: "stderr";
      value: ConductorError;
    };
export const generateMockStreams = (context: Context, output: OutputType[]) => {
  const stdOutStream = new WritableStream<string>({
    write: (data: string) => {
      output.push({ type: "stdout", value: data });
    },
  });

  const stdErrStream = new WritableStream<ConductorError>({
    write: (data: ConductorError) => {
      output.push({ type: "stderr", value: data });
    },
  });

  const stdinStream = new ReadableStream<string>({
    start() {
      // No-op: we won't be pushing any data to stdin in our tests
    },
    pull() {
      // No-op
    },
    cancel() {
      // No-op
    },
  });
  context.streams = {
    initialised: true,
    stdout: {
      stream: stdOutStream,
      writer: stdOutStream.getWriter(),
    },
    stderr: {
      stream: stdErrStream,
      writer: stdErrStream.getWriter(),
    },
    stdin: {
      stream: stdinStream,
      reader: stdinStream.getReader(),
      setNextPrompt: () => {},
    },
  };
};

/**
 * Generates test cases for a given variant of the CSE evaluator based on the provided TestCases object.
 * @param testCases The test cases to generate, organized by function name and consisting of tuples of [code, expected, output].
 * @param variant The variant of the CSE evaluator to test (e.g., 1 for Python §1)
 * @param groups The groups to load into the context before running the test cases (e.g., [`linkedList`, `list`]).
 */
export const generateTestCases = (testCases: TestCases, variant: number, groups: Group[]) => {
  for (const [funcName, tests] of Object.entries(testCases)) {
    describe(funcName, () => {
      afterEach(() => {
        jest.restoreAllMocks(); // Automatically restores all spyOn mocks
      });
      test.each(createInternalTestCases(tests))(`$label`, async ({ code, expected, output }) => {
        const spy = jest.spyOn(Stash.prototype, "pop");
        const context = new Context();

        const outputLst: OutputType[] = [];
        generateMockStreams(context, outputLst);
        const result = await runInContext(code, context, { variant, groups });
        expect(result.status).toBe("finished");

        if (typeof expected === "function" && expected.prototype instanceof RuntimeSourceError) {
          expect(context.errors.length).toBeGreaterThan(0);
          expect(context.errors[0]).toHaveProperty("constructor", expected);
          return;
        }
        if (typeof expected === "function" && expected.prototype instanceof Error) {
          expect(result).toHaveProperty("value.message", expect.stringContaining(expected.name));
          return;
        }
        expect(outputLst.filter(item => item.type === "stderr")).toStrictEqual([]);

        expect(result.status).not.toHaveProperty("value.type", "error");
        if (output !== null) {
          expect(outputLst).toEqual(output.map(line => ({ type: "stdout", value: line + "\n" })));
        }

        const generateExpectedValueAssertion = (expected: TestOutputValue): Value => {
          if (expected === null) {
            return { type: "none" };
          }

          if (typeof expected === "bigint") {
            return { type: "bigint", value: expected };
          }

          if (typeof expected === "number") {
            if (isNaN(expected)) {
              return { type: "number", value: NaN };
            }
            return { type: "number", value: expect.closeTo(expected) };
          }

          if (typeof expected === "boolean") {
            return { type: "bool", value: expected };
          }

          if (expected instanceof PyComplexNumber) {
            return {
              type: "complex",
              value: expect.objectContaining({
                real: isNaN(expected.real) ? NaN : expect.closeTo(expected.real),
                imag: isNaN(expected.imag) ? NaN : expect.closeTo(expected.imag),
              }),
            };
          }

          if (Array.isArray(expected)) {
            return {
              type: "list",
              value: expected.map(generateExpectedValueAssertion),
            };
          }

          return { type: "string", value: expected };
        };
        expect(spy).toHaveLastReturnedWith(
          expect.objectContaining(generateExpectedValueAssertion(expected as TestOutputValue)),
        );
        return;
      });
    });
  }
};

// ---------------------------------------------------------------------------
// PVML test utilities
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ErrorClass = new (...args: any[]) => Error;

/**
 * Marks a whole-number PVMLTestExpectedValue as a Python float, not an int (`asFloat(180)` for
 * `math_degrees(math_pi) == 180.0`). A plain whole-number `number` in these tables means an int
 * (`["1 + 1", 2, null]` is the bigint `2n`), and `Number.isInteger(180)` cannot tell 180 from 180.0.
 * CPython's `math_fmod`, `math_remainder`, `math_copysign`, `math_ldexp`, `math_exp2`, `math_gamma`,
 * `math_degrees`, `math_erf`, `math_erfc` and `math_fabs` return a float even for whole-number
 * results (verified against CPython).
 */
class PyFloatMarker {
  constructor(public readonly value: number) {}
}
export function asFloat(value: number): PyFloatMarker {
  return new PyFloatMarker(value);
}

/**
 * Expected value of a PVML test case. A Python `int` result comes back from toJSValue as a `bigint`
 * (see PVMLType.BIGINT); here it is a plain `number` for brevity, and runTestCase() compares it by
 * value (`Number(result) === expected`). A whole-number float needs `asFloat(...)`; a fractional
 * `number` such as `3.14` does not. Assert complex results through str() (`["str(1+2j)", "(1+2j)",
 * null]`). `undefined` means do not check a result (the last statement is not an expression, or is a
 * print() whose return value is not the point); for Python `None` use `null`.
 */
export type PVMLTestExpectedValue =
  | number
  | boolean
  | string
  | null
  | undefined
  | ErrorClass
  | PyFloatMarker;

/**
 * Same shape as TestCases but with PVML-compatible expected values.
 * Each tuple: [code, expected, output].
 *   - expected: a JS primitive, undefined, null, or an Error subclass (for expected throws)
 *   - output: expected print outputs, or null if none expected
 */
export type PVMLTestCases = Record<string, [string, PVMLTestExpectedValue, string[] | null][]>;

/** Reasons a test case is skipped for the PVML compiler + PVMLInterpreter pathway, checked in order,
 * as NATIVE_PYNTER_SKIP_REASONS below: a case out of this pathway's scope is a labeled skip, not a
 * failure to re-diagnose. Empty because parse()/tokenize()/apply_in_underlying_python() are wired up
 * (builtins.ts); PARSE_FEATURE_CALL_RE serves only native Pynter, which does not support them. */
const PVML_SKIP_REASONS: {
  matches: (code: string) => boolean;
  reason: string;
}[] = [];

/**
 * A script has no return value (see visitFileInputStmt in pvml-compiler.ts), so PVMLInterpreter.execute()
 * yields `undefined`. To check what the last expression evaluated to, this rewrites a bare last top-level
 * expression into `print(<expr>)` in the parsed AST (not in the source text, so a side-effecting expression
 * runs once). The last captured output line is then compared with `expected`'s Python str() form (see
 * expectedToPythonStr). Needs `print` in scope, i.e. the `misc` group.
 */
function wrapLastExpressionInPrint(ast: StmtNS.FileInput): boolean {
  const last = ast.statements[ast.statements.length - 1];
  if (!(last instanceof StmtNS.SimpleExpr)) return false;
  const token = new Token(TokenType.NAME, "print", last.startToken.line, 0, -1);
  token.synthetic = true;
  const printCallee = new ExprNS.Variable(token, token, token);
  const call = new ExprNS.Call(last.startToken, last.endToken, printCallee, [last.expression]);
  ast.statements[ast.statements.length - 1] = new StmtNS.SimpleExpr(
    last.startToken,
    last.endToken,
    call,
  );
  return true;
}

/**
 * The string print()/str() would produce for a PVMLTestExpectedValue (not the ErrorClass case, which a throw
 * check handles), compared against captured print() output. A whole-number `number` is taken to be an int
 * (`5` -> `"5"`), the more common case, but it may be a float (math_remainder always returns one). Such a case
 * needs a non-integer-shaped expectation: run it, check the output against CPython, and fix the table.
 */
function expectedToPythonStr(expected: number | boolean | string | null): string {
  if (expected === null) return "None";
  if (typeof expected === "boolean") return expected ? "True" : "False";
  if (typeof expected === "string") return expected;
  if (Number.isInteger(expected)) return String(expected);
  return toPythonFloat(expected);
}

/**
 * @param variant The Python chapter to compile for (default 4, the broadest, as PyPvmlEvaluator's own
 * hardcoded chapter). It matters for chapter-gated operator semantics (bool handling in `==`/`!=`/ordering,
 * `is`/`is not`) and for which validators (NoListsValidator, NoIsOperatorValidator, ...) apply.
 * @param groups Stdlib groups to load, as generateTestCases()'s `groups`. Defaults to `[misc, math]`, so
 * callers that do not override it keep `print` and the rest. Each group's SICPy prelude runs once per case
 * into the PVMLInterpreter globalEnv the case then runs against (PVMLCompiler's `useGlobalMap` mode), so
 * prelude functions (`pair`/`head` from linkedList) are callable from the case. Each case gets a fresh
 * globalEnv: cases are independent, unlike PyPvmlEvaluator's REPL semantics.
 */
export const generatePVMLTestCases = (
  testCases: PVMLTestCases,
  variant: number = 4,
  groups: Group[] = [misc, math],
) => {
  const preludeText = groups
    .map(g => g.prelude ?? "")
    .filter(p => p.trim())
    .join("\n");

  /** Runs `script` against `globalEnv` (mutated in place), compiling and resolving fresh against the names
   * already in it (e.g. the prelude's). `capturedResult` is the text printed by wrapLastExpressionInPrint's
   * auto-wrap, popped off `outputs` so it does not mix with the code's own print() calls; `undefined` if the
   * last statement was not a bare expression. */
  const runAgainstGlobalEnv = (
    script: string,
    globalEnv: Map<string, PVMLBoxType>,
    wantsCapture: boolean = false,
  ): { capturedResult: string | undefined; outputs: string[] } => {
    const source = script.endsWith("\n") ? script : script + "\n";
    const ast = parse(source);
    // Auto-wrap only when the case observes a result (expected !== undefined): a bare `print("hello")` is a
    // SimpleExpr, and wrapping it again would print "None" for the inner call's return value, not "hello".
    const wrapped = wantsCapture && wrapLastExpressionInPrint(ast);
    const { errors, environments } = analyzeWithEnvironments(
      ast,
      source,
      variant,
      groups,
      [],
      Array.from(globalEnv.keys()),
    );
    if (errors.length > 0) {
      throw errors[0];
    }
    const compiler = PVMLCompiler.fromProgram(ast, variant, environments, true);
    const program = compiler.compileProgram(ast);
    const outputs: string[] = [];
    const interpreter = new PVMLInterpreter(program, {
      sendOutput: msg => outputs.push(msg),
      globalEnv,
      programText: script,
    });
    interpreter.execute();
    const capturedResult = wrapped ? outputs.pop() : undefined;
    return { capturedResult, outputs };
  };

  type PVMLInternalCase = {
    code: string;
    expected: PVMLTestExpectedValue;
    output: string[] | null;
    label: string;
  };

  const runTestCase = ({ code, expected, output }: PVMLInternalCase) => {
    const globalEnv = new Map<string, PVMLBoxType>();
    if (preludeText.trim()) {
      runAgainstGlobalEnv(preludeText, globalEnv);
    }

    if (typeof expected === "function") {
      expect(() => runAgainstGlobalEnv(code, globalEnv)).toThrow(expected);
      return;
    }

    const { capturedResult, outputs } = runAgainstGlobalEnv(
      code,
      globalEnv,
      expected !== undefined,
    );

    if (expected === undefined) {
      expect(capturedResult).toBeUndefined();
    } else if (
      expected instanceof PyFloatMarker ||
      (typeof expected === "number" && !Number.isInteger(expected))
    ) {
      // Float computation (log, gamma, sqrt, ...) can differ in the last ULP across platforms, so exact string
      // comparison is too strict here, unlike the int/bool/string/None cases below.
      const wanted = expected instanceof PyFloatMarker ? expected.value : expected;
      expect(Number(capturedResult)).toBeCloseTo(wanted);
    } else {
      expect(capturedResult).toBe(expectedToPythonStr(expected));
    }

    if (output !== null) {
      expect(outputs).toEqual(output);
    }
  };

  for (const [sectionName, tests] of Object.entries(testCases)) {
    describe(sectionName, () => {
      const internalCases: PVMLInternalCase[] = tests.map(([code, expected, output]) => ({
        code,
        expected,
        output,
        label:
          typeof expected === "function"
            ? expected.name
            : expected instanceof PyFloatMarker
              ? `${expected.value}.0`
              : JSON.stringify(expected),
      }));

      const supported: PVMLInternalCase[] = [];
      const skipBuckets = new Map<string, PVMLInternalCase[]>();
      for (const testCase of internalCases) {
        const reason = PVML_SKIP_REASONS.find(({ matches }) => matches(testCase.code))?.reason;
        if (reason === undefined) {
          supported.push(testCase);
        } else {
          (skipBuckets.get(reason) ?? skipBuckets.set(reason, []).get(reason)!).push(testCase);
        }
      }

      // test.each throws if given an empty array, rather than registering zero
      // tests, so only call it for groups that actually have cases in each bucket.
      if (supported.length > 0) {
        test.each(supported)("$code → $label", runTestCase);
      }
      for (const [reason, cases] of skipBuckets) {
        test.skip.each(cases)(`$code → $label (${reason})`, runTestCase);
      }
    });
  }
};

// ---------------------------------------------------------------------------
// Native Pynter (pvml/pynter) parity test utilities
//
// Reruns the `TestCases` tables of generateTestCases() (the CSE suite) against the PVML compiler and a native
// Pynter `runner` binary, to track how far that pathway is from CSE parity. Opt-in: set PYNTER_RUNNER_PATH to a
// built `runner` (https://github.com/source-academy/pynter#build-locally); skipped otherwise, since CI does not
// build it. Failures are expected and informative, not broken infra: see README.md's "Running the standalone
// CLI (repl)" for the known limitations.
// ---------------------------------------------------------------------------

/**
 * Compares a Pynter float result against the CSE reference value. Pynter's
 * floats are IEEE-754 doubles (as of its 64-bit NaN-boxing), like CSE's, but
 * the native runner prints them with printf's "%f"/"%g", i.e. to about six
 * significant digits, and the comparison goes through that text. So the
 * tolerance is that of the printed form, relative to the reference's
 * magnitude (and absolute near zero), rather than of a double.
 */
const FLOAT_PRINT_TOLERANCE = 1e-5;

export function isCloseToFloat(actual: unknown, wanted: number): boolean {
  if (typeof actual !== "number") return false;
  if (Number.isNaN(wanted)) return Number.isNaN(actual);
  if (!Number.isFinite(wanted)) return actual === wanted;
  const tolerance = FLOAT_PRINT_TOLERANCE * Math.max(Math.abs(wanted), 1);
  return Math.abs(actual - wanted) <= tolerance;
}

/**
 * Matches a call to parse()/tokenize(), which turn SICPy source into a data structure for py-slang's
 * metacircular evaluator (chapter 4, stdlib/parser.ts). That is no Python 3 feature and has no analogue once a
 * program is bytecode on a VM like Pynter, so it is out of scope for parity whatever Pynter can do. This does
 * not match apply_in_underlying_python(); see involvesChapter4OnlyParserFeature for the native-Pynter version.
 */
const PARSE_FEATURE_CALL_RE = /\b(?:parse|tokenize)\s*\(/;

function involvesParseFeature(code: string): boolean {
  return PARSE_FEATURE_CALL_RE.test(code);
}

/**
 * Matches a call to apply_in_underlying_python(): the same stdlib/parser.ts group and chapter-4-only status as
 * parse()/tokenize(), and out of scope for native Pynter too. Native Pynter targets only chapter 3
 * (pynter/README.md), and the parser group is not in VARIANT_GROUPS[3] (parser-stdlib.test.ts overrides the
 * group list to reach this function). Kept apart from PARSE_FEATURE_CALL_RE because only native Pynter skips it.
 */
const APPLY_IN_UNDERLYING_PYTHON_RE = /\bapply_in_underlying_python\s*\(/;

function involvesChapter4OnlyParserFeature(code: string): boolean {
  return involvesParseFeature(code) || APPLY_IN_UNDERLYING_PYTHON_RE.test(code);
}

/** Reasons a test case is skipped for the native Pynter pathway, checked in order. */
const NATIVE_PYNTER_SKIP_REASONS: {
  matches: (code: string, expected: TestExpectedValue) => boolean;
  reason: string;
}[] = [
  {
    matches: code => involvesChapter4OnlyParserFeature(code),
    reason: "parse()/tokenize()/apply_in_underlying_python() aren't part of Python 3",
  },
  {
    // Native Pynter's str() and repr() do not recurse into lists (str_or_repr in pynter's
    // vm/src/primitives.c).
    matches: code => new Set(["str([1, 2, 3])", "repr([1, 'a'])"]).has(code),
    reason: "native str()/repr() do not recurse into lists",
  },
  {
    // Two unrelated causes:
    //  - abs(-2147483648) / abs(2147483647): native Pynter's ints are 32-bit, not arbitrary-precision like
    //    CSE's bigint; a limitation accepted for this pathway.
    //  - `'x' is not 'x'` / `hello is 'hello'`: not a gap. Python makes no promise about string identity, so
    //    CPython's interning is an implementation detail; native Pynter allocating a fresh string per literal
    //    is equally valid. An accepted divergence.
    matches: code =>
      new Set([
        "abs(-2147483648)",
        "abs(2147483647)",
        "'x' is not 'x'",
        "hello = 'hello'\nhello is 'hello'",
      ]).has(code),
    reason: "known, pre-existing native-Pynter gap unrelated to complex numbers",
  },
];

/**
 * Reruns `testCases` (as already used with generateTestCases() for the CSE
 * machine) through the PVML compiler + native Pynter, at the given chapter
 * `variant`. See the file-level comment above for gating/expectations.
 *
 * `groups` overrides the default VARIANT_GROUPS[variant] stdlib groups,
 * matching whatever non-default combination the sibling generateTestCases()
 * call for the same suite uses (e.g. stream tests run CSE at variant 2 with
 * extra `stream`/`pairmutator` groups layered on).
 */
export const generateNativePynterTestCases = (
  testCases: TestCases,
  variant: number,
  groups?: Group[],
) => {
  // Pynter's target is Python (SICPy) §3 specifically (see pynter/README.md) —
  // every native-Pynter test case must be posed as a §3 program, regardless of
  // which chapter the sibling generateTestCases() call for the same suite uses.
  if (variant !== 3) {
    throw new Error(
      `generateNativePynterTestCases: Pynter only supports Python §3; got variant ${variant}.`,
    );
  }

  const pynterPath = process.env.PYNTER_RUNNER_PATH;
  const describeBlock = pynterPath ? describe : describe.skip;

  for (const [funcName, tests] of Object.entries(testCases)) {
    describeBlock(`[pvml/pynter] ${funcName}`, () => {
      const runTestCase = async ({ code, expected, output }: InternalTestCase) => {
        let result;
        try {
          result = await runCodePvmlDetailed(code, variant, {
            pynterPath: pynterPath!,
            groups,
            captureLastExpression: typeof expected !== "function",
          });
        } catch (e) {
          if (typeof expected === "function") {
            // CSE also expects a failure here; any RunError counts as agreement.
            expect(e).toBeInstanceOf(RunError);
            return;
          }
          throw e;
        }

        if (typeof expected === "function") {
          throw new Error(
            `Expected an error (${expected.name}), but pvml/pynter completed with ` +
              `captured result: ${result.capturedResult}`,
          );
        }

        if (output !== null) {
          expect(result.output).toBe(output.map(line => `${line}\n`).join(""));
        }

        if (typeof expected === "number") {
          expect(isCloseToFloat(Number(result.capturedResult), expected)).toBe(true);
        } else if (expected instanceof PyComplexNumber) {
          if (Number.isNaN(expected.real) || Number.isNaN(expected.imag)) {
            // NaN is never "close to" anything, itself included, so compare the printed string, as for the
            // plain-float NaN case elsewhere in this file.
            expect(result.capturedResult).toBe(expected.toString());
          } else {
            // Native Pynter's own printer (pynter/vm/include/pynter/display.h)
            // doesn't wrap non-zero-real values in parens the way
            // PyComplexNumber.toString() does, but fromString() accepts either
            // form, so no stripping needed here.
            const parsed = PyComplexNumber.fromString(result.capturedResult ?? "");
            expect(isCloseToFloat(parsed.real, expected.real)).toBe(true);
            expect(isCloseToFloat(parsed.imag, expected.imag)).toBe(true);
          }
        } else {
          expect(result.capturedResult).toBe(toPythonString(testOutputValueToCseValue(expected)));
        }
      };

      const internalTestCases = createInternalTestCases(tests);
      const supported: InternalTestCase[] = [];
      const skipBuckets = new Map<string, InternalTestCase[]>();
      for (const testCase of internalTestCases) {
        const reason = NATIVE_PYNTER_SKIP_REASONS.find(({ matches }) =>
          matches(testCase.code, testCase.expected),
        )?.reason;
        if (reason === undefined) {
          supported.push(testCase);
        } else {
          (skipBuckets.get(reason) ?? skipBuckets.set(reason, []).get(reason)!).push(testCase);
        }
      }

      // test.each throws if given an empty array, rather than registering zero
      // tests, so only call it for groups that actually have cases in each bucket.
      if (supported.length > 0) {
        test.each(supported)(`$label`, runTestCase);
      }
      for (const [reason, cases] of skipBuckets) {
        test.skip.each(cases)(`$label (${reason})`, runTestCase);
      }
    });
  }
};

// ---------------------------------------------------------------------------
// PVML-in-browser parity test utilities
//
// Reruns the `TestCases` tables of generateTestCases() (CSE) and generateNativePynterTestCases() against the PVML
// compiler + PVMLInterpreter, the pure-TypeScript "PVML-in-browser" VM (runCodePvmlInterpreterDetailed in
// pvml-runner.ts). There is no native binary, so it runs unconditionally. Unlike native Pynter (§3 only, see
// runCodePvmlDetailed), it supports all four chapters, so `variant` is required: pass the variant of the sibling
// generateTestCases() call for the same table.
// ---------------------------------------------------------------------------

/**
 * Whether `expr` is a bare call to `print`/`display` (the same primitive; see PRIMITIVE_FUNCTIONS in
 * builtins.ts, index 5). A shared table entry may already end in one (parser-stdlib.test.ts's
 * `'print(parse("42"))'`, with `expected: null` for its None return value). The auto-wrap must not wrap it
 * again, or it would print an extra "None" line and break the `output` assertion.
 */
function isBarePrintCall(expr: ExprNS.Expr): boolean {
  return (
    expr instanceof ExprNS.Call &&
    expr.callee instanceof ExprNS.Variable &&
    (expr.callee.name.lexeme === "print" || expr.callee.name.lexeme === "display")
  );
}

/**
 * Converts a TestOutputValue (see TestCases' own doc comment) into a CSE
 * `Value`, so it can be rendered with the exact same toPythonString() the
 * PVML print() builtin itself uses (see builtins.ts case 5) — comparing the
 * two engines' output through one shared formatter, rather than a second
 * hand-written one that could drift from either.
 */
function testOutputValueToCseValue(v: TestOutputValue): Value {
  if (v === null) return { type: "none" };
  if (typeof v === "bigint") return { type: "bigint", value: v };
  if (typeof v === "number") return { type: "number", value: v };
  if (typeof v === "boolean") return { type: "bool", value: v };
  if (typeof v === "string") return { type: "string", value: v };
  if (v instanceof PyComplexNumber) return { type: "complex", value: v };
  return { type: "list", value: v.map(testOutputValueToCseValue) };
}

/**
 * Reruns `testCases` through the PVML compiler + PVMLInterpreter (in-browser) at chapter `variant`. As in
 * generatePVMLTestCases and operator-conformance-pvml.test.ts, a case's last bare-expression statement is
 * rewritten in the parsed AST into `print(<expr>)` (a side-effecting expression still runs once), unless it
 * already is a bare print()/display() (isBarePrintCall). The captured output is compared as text with `expected`
 * rendered by the toPythonString() that PVML's own print() uses.
 *
 * `bigint`/`bool`/`string`/`null`/`list` values compare exactly: ints are arbitrary-precision (LGCBI) and the
 * rest have no floating-point imprecision. A top-level `number` (always a float here; a whole-number int uses
 * TestOutputValue's `bigint`) and the real/imag parts of a `complex` compare with `toBeCloseTo`, since a math
 * builtin (gamma, erf, ...) can differ from CSE's in the last ULP; generateTestCases() applies the same tolerance
 * (`expect.closeTo`).
 *
 * `groups` overrides the default VARIANT_GROUPS[variant] groups, matching the sibling generateTestCases()/
 * generateNativePynterTestCases() call (stream tests add `stream`/`pairmutator`). Each group's prelude runs per
 * case into a fresh globalEnv, as generatePVMLTestCases does, so prelude functions (`equal`/`map`/`reverse`) are
 * callable and no state leaks between cases.
 *
 * `knownGaps` are exact `code` strings of this table that fail on this pathway. They become `test.skip.each`
 * with a reason pointing at https://github.com/source-academy/py-slang/issues/258 instead of failing the suite,
 * a visible labeled skip as in PVML_SKIP_REASONS and NATIVE_PYNTER_SKIP_REASONS. They are an exact list, not a
 * predicate, because they are uncategorized behavioral gaps (missing builtins, a prelude-closure-linking crash,
 * scoping bugs), not "this pathway never supports X"; an exact match cannot swallow a new, different failure.
 */
export const generatePvmlInBrowserTestCases = (
  testCases: TestCases,
  variant: number,
  groups?: Group[],
  knownGaps: string[] = [],
) => {
  const knownGapSet = new Set(knownGaps);
  const resolvedGroups = groups ?? VARIANT_GROUPS[variant];
  if (!resolvedGroups) {
    throw new Error(`generatePvmlInBrowserTestCases: invalid variant ${variant}. Expected 1-4.`);
  }
  const preludeText = resolvedGroups
    .map(g => g.prelude ?? "")
    .filter(p => p.trim())
    .join("\n");

  /** Compiles and runs `script` against `globalEnv` (mutated in place), using the names already in it (e.g. from
   * the prelude). As generatePVMLTestCases' runAgainstGlobalEnv, plus the isBarePrintCall double-wrap guard. */
  const runAgainstGlobalEnv = (
    script: string,
    globalEnv: Map<string, PVMLBoxType>,
    wantsCapture: boolean = false,
  ): { capturedResult: string | undefined; outputs: string[] } => {
    const source = script.endsWith("\n") ? script : script + "\n";
    const ast = parse(source);
    const last = ast.statements[ast.statements.length - 1];
    const alreadyPrints = last instanceof StmtNS.SimpleExpr && isBarePrintCall(last.expression);
    const wrapped = wantsCapture && !alreadyPrints && wrapLastExpressionInPrint(ast);
    const { errors, environments } = analyzeWithEnvironments(
      ast,
      source,
      variant,
      resolvedGroups,
      [],
      Array.from(globalEnv.keys()),
    );
    if (errors.length > 0) {
      throw errors[0];
    }
    const compiler = PVMLCompiler.fromProgram(ast, variant, environments, true);
    const program = compiler.compileProgram(ast);
    const outputs: string[] = [];
    const interpreter = new PVMLInterpreter(program, {
      sendOutput: msg => outputs.push(msg),
      globalEnv,
      programText: script,
    });
    interpreter.execute();
    const capturedResult = wrapped
      ? outputs.pop()
      : wantsCapture && alreadyPrints
        ? "None"
        : undefined;
    return { capturedResult, outputs };
  };

  const runTestCase = ({ code, expected, output }: InternalTestCase) => {
    const globalEnv = new Map<string, PVMLBoxType>();
    if (preludeText.trim()) {
      runAgainstGlobalEnv(preludeText, globalEnv);
    }

    if (typeof expected === "function") {
      expect(() => runAgainstGlobalEnv(code, globalEnv)).toThrow();
      return;
    }

    const { capturedResult, outputs } = runAgainstGlobalEnv(code, globalEnv, true);

    if (output !== null) {
      expect(outputs).toEqual(output);
    }

    if (typeof expected === "number") {
      if (Number.isNaN(expected)) {
        // NaN is not "close to" anything, itself included, so toBeCloseTo would always fail: compare the
        // printed "nan", as for the PyComplexNumber NaN case just below.
        expect(capturedResult).toBe("nan");
        return;
      }
      expect(Number(capturedResult)).toBeCloseTo(expected);
    } else if (expected instanceof PyComplexNumber) {
      if (Number.isNaN(expected.real) || Number.isNaN(expected.imag)) {
        // NaN never round-trips through fromString()/toBeCloseTo (it is not "close to" itself) and needs no
        // tolerance: NaN and Infinity print deterministically. Compare the captured string with the
        // toString() that the interpreter's print() produced (as generateTestCases()'s
        // `isNaN(expected.real) ? NaN : expect.closeTo(...)` does).
        expect(capturedResult).toBe(expected.toString());
        return;
      }
      // Complex arithmetic is floating-point too, so real/imag get the toBeCloseTo tolerance of a top-level
      // `number`, as generateTestCases()'s `expect.closeTo` does. toPythonString() wraps non-zero-real values in
      // parens, which fromString() rejects, so strip them.
      const parsed = PyComplexNumber.fromString((capturedResult ?? "").replace(/^\(|\)$/g, ""));
      expect(parsed.real).toBeCloseTo(expected.real);
      expect(parsed.imag).toBeCloseTo(expected.imag);
    } else {
      expect(capturedResult).toBe(toPythonString(testOutputValueToCseValue(expected)));
    }
  };

  for (const [funcName, tests] of Object.entries(testCases)) {
    describe(`[pvml-in-browser] ${funcName}`, () => {
      const internalCases = createInternalTestCases(tests);
      const supported = internalCases.filter(({ code }) => !knownGapSet.has(code));
      const skipped = internalCases.filter(({ code }) => knownGapSet.has(code));

      // test.each throws if given an empty array, rather than registering zero
      // tests, so only call it for groups that actually have cases.
      if (supported.length > 0) {
        test.each(supported)(`$label`, runTestCase);
      }
      if (skipped.length > 0) {
        test.skip.each(skipped)(
          `$label (known PVML-in-browser gap, see py-slang#258)`,
          runTestCase,
        );
      }
    });
  }
};

// ---------------------------------------------------------------------------
// CPython parity test utilities
//
// Reruns the `TestCases` tables of generateTestCases() (the CSE suite) against real CPython and the
// `sourceacademy-sicp` package (python/sicp/), so a program's whole result, not just the library's pytest
// suite, is checked against the reference implementation that students eventually run on. One persistent
// `python3` subprocess per describe block (scripts/cpython_batch_runner.py) gets every case as one JSON batch:
// with thousands of cases, a process per case would dominate the runtime.
//
// Opt-in: set CPYTHON_PATH to a `python3` binary (the runner script adds python/sicp/ to its sys.path);
// skipped otherwise, since CI has no Python by default.
//
// Many cases are expected to disagree with CPython by design: Source Academy Python's pedagogical
// restrictions (chapter-gated syntax, `is` limited to reference types, bool excluded from arithmetic) have no
// CPython equivalent. CPYTHON_SKIP_REASONS filters them, as native Pynter skips what its VM cannot do; the
// lists barely overlap, because CPython is more permissive than this dialect and Pynter is less. Failures that
// pass the skip list are informative, not necessarily broken infra; see README.md.
// ---------------------------------------------------------------------------

const CPYTHON_BATCH_RUNNER = path.join(__dirname, "..", "..", "scripts", "cpython_batch_runner.py");

/** A JSON-number-unsafe float value, round-tripped through the batch runner as a tagged string
 * (JSON has no Infinity/NaN). */
type CPythonFloat = number | "nan" | "inf" | "-inf";

type CPythonValue =
  | { type: "none" }
  | { type: "bool"; value: boolean }
  | { type: "int"; value: string }
  | { type: "float"; value: CPythonFloat }
  | { type: "complex"; value: { real: CPythonFloat; imag: CPythonFloat } }
  | { type: "str"; value: string }
  | { type: "list"; value: CPythonValue[] }
  | { type: "other"; repr: string };

interface CPythonCaseResult {
  id: string;
  output: string[];
  error: string | null;
  result: CPythonValue | null;
}

/** Runs `cases` through scripts/cpython_batch_runner.py in one subprocess, keyed by id. Throws if
 * the runner itself couldn't execute (missing python3, sicp/ not importable, ...) — an individual
 * case's own Python-level error is captured in its own result, not thrown here. */
function runCPythonBatch(
  pythonPath: string,
  cases: { id: string; code: string }[],
): Map<string, CPythonCaseResult> {
  const stdout = execFileSync(pythonPath, [CPYTHON_BATCH_RUNNER], {
    input: JSON.stringify(cases),
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const results = JSON.parse(stdout) as CPythonCaseResult[];
  return new Map(results.map(r => [r.id, r]));
}

function floatToComparable(n: number): CPythonFloat {
  if (Number.isNaN(n)) return "nan";
  if (n === Infinity) return "inf";
  if (n === -Infinity) return "-inf";
  return n;
}

/** Converts a CSE `TestOutputValue` to a value comparable with the batch runner's serialized
 * result shape (same tagged-union shape on both sides). Unlike native-Pynter's comparison (see
 * generateNativePynterTestCases), this needs no float32 rounding or complex-number exclusion —
 * CPython has real doubles and real complex numbers, matching the CSE machine's own value model
 * closely. `undefined` for a value the runner can't/doesn't decode (functions, etc.), same
 * fallback native-Pynter's version uses. */
function cpythonExpectedToComparable(expected: TestOutputValue): CPythonValue | undefined {
  if (typeof expected === "bigint") return { type: "int", value: expected.toString() };
  if (typeof expected === "number") return { type: "float", value: floatToComparable(expected) };
  if (typeof expected === "boolean") return { type: "bool", value: expected };
  if (typeof expected === "string") return { type: "str", value: expected };
  if (expected === null) return { type: "none" };
  if (expected instanceof PyComplexNumber) {
    return {
      type: "complex",
      value: {
        real: floatToComparable(expected.real),
        imag: floatToComparable(expected.imag),
      },
    };
  }
  if (Array.isArray(expected)) {
    const values = expected.map(cpythonExpectedToComparable);
    if (values.some(v => v === undefined)) return undefined;
    return { type: "list", value: values as CPythonValue[] };
  }
  return undefined;
}

/** Whether `expected` is a resolve-time chapter-gating restriction (a Python §<N> feature not
 * being available yet — lists, `is`, loops, lambda, ... at an earlier chapter): purely a Source
 * Academy Python pedagogical device with no CPython concept to compare against, since CPython has
 * no notion of "chapter" at all — every one of these is valid CPython syntax regardless of which
 * py-slang chapter validator is active. */
function isChapterGatingError(expected: TestExpectedValue): boolean {
  return (
    typeof expected === "function" &&
    (expected.prototype instanceof FeatureNotSupportedError ||
      expected === FeatureNotSupportedError ||
      expected.prototype instanceof BreakContinueOutsideLoopError ||
      expected === BreakContinueOutsideLoopError)
  );
}

/**
 * Builtins that accept int/float/complex but exclude `bool`: the "dialect excludes bool" surface of
 * `isBoolRejection`. Checked against source: every math.ts function using the shared `isNumeric()` (which
 * excludes `bool`) is `math_`-prefixed, plus misc.ts's `abs`/`max`/`min`/`round`, whose type switches reject
 * `bool`. Lookalikes such as `arity`/`len` are left out: they raise TypeError for an all-bool argument list for
 * an unrelated reason (not callable, no length), which is wrong in CPython too, so those cases stay checked
 * against CPython.
 */
const BOOL_EXCLUDING_NUMERIC_BUILTIN_RE = /^(?:abs|max|min|round|math_\w+)$/;

/**
 * Whether `code` calls one of the builtins above with only `True`/`False`/numeric literals, at least one a bool,
 * and `expected` is an error. CPython's bool is an int subclass (`abs(True) == 1`); this dialect deliberately
 * excludes it from numeric builtins and operators (see `asIntIfBool` in operators.ts): a pedagogical rule, not a
 * bug. High-volume (nearly every numeric builtin has such a case), so unfiltered it would swamp real failures.
 * A mix of a bool and a numeric literal (`math_fmod(True, 1)`) is included, since the bool check can fire on
 * either position and CPython accepts the mix. Requiring at least one bool keeps out domain-check cases like
 * `math_sqrt(-1)`, a ValueError in both.
 */
const BOOL_REJECTION_CALL_RE = /^(\w+)\(([^()]*)\)$/;
const BOOL_OR_PLAIN_NUMERIC_ARG_RE = /^(?:True|False|-?\d+(?:\.\d+)?)$/;

function isBoolRejection(code: string, expected: TestExpectedValue): boolean {
  if (typeof expected !== "function") return false;
  const match = BOOL_REJECTION_CALL_RE.exec(code.trim());
  if (match === null || !BOOL_EXCLUDING_NUMERIC_BUILTIN_RE.test(match[1])) return false;
  const args = match[2].split(",").map(a => a.trim());
  return (
    args.length > 0 &&
    args.every(a => BOOL_OR_PLAIN_NUMERIC_ARG_RE.test(a)) &&
    args.some(a => a === "True" || a === "False")
  );
}

/**
 * Matches a `while` loop whose condition is a bare non-comparison expression (`while 1:`, `while None:`,
 * `while y + 1:`, not `while i < 5:`). This dialect requires an exactly-`bool` condition, unlike CPython's
 * truthiness, a restriction with no CPython equivalent (like `isBoolRejection`). It must be skipped, not just
 * filtered for tidiness: `while 1:` and `while y + 1:` loop forever under CPython, since py-slang's error fires
 * before the body but CPython has nothing to stop it, and they would hang the whole batch runner.
 */
const WHILE_CONDITION_RE = /\bwhile\s+([^:\n]+):/;
const COMPARISON_OR_BOOLEAN_OP_RE = /==|!=|<=|>=|<|>|\bin\b|\bis\b|\bnot\b|\band\b|\bor\b/;

function isWhileNonBoolCondition(code: string, expected: TestExpectedValue): boolean {
  if (typeof expected !== "function") return false;
  const match = code.match(WHILE_CONDITION_RE);
  return match !== null && !COMPARISON_OR_BOOLEAN_OP_RE.test(match[1]);
}

/**
 * Whether `code`'s last line is a bare `==`/`!=` and `expected` is an error. Python's equality never raises
 * TypeError for built-in types (int/float/bool/str/None/function/complex fall back to identity and give False),
 * but this dialect rejects `bool`/function operands in `==`/`!=` (docs/specs/python_typing_middle_12.tex), so
 * such a case is always a chapter-only divergence, never a real CPython error.
 */
function isEqualityOperatorError(code: string, expected: TestExpectedValue): boolean {
  if (typeof expected !== "function") return false;
  const lines = code.trim().split("\n");
  const last = lines[lines.length - 1].trim();
  return /==|!=/.test(last);
}

/**
 * Whether `code` is a bare arithmetic or ordering operator (`+ - * / % ** < > <= >=`) between a bool/int literal
 * pair, expecting an error: `isBoolRejection` for operator syntax (`True + True`, `1 > True`). None of these
 * raise in CPython, where bool is an int subclass. `*` between bool/int literals is ordinary multiplication here
 * (`True * True == 1`); string repetition is the separate divergence of `isStringRepetition`. String, None and
 * function operands are excluded (`'' > True` raises in CPython too), and so are `==`/`!=`
 * (`isEqualityOperatorError`).
 */
const BOOL_NUMERIC_OPERATOR_RE =
  /^(True|False|\d+)\s*(\*\*|<=|>=|<|>|\+|-|\*|\/|%)\s*(True|False|\d+)$/;

function isBoolNumericOperator(code: string, expected: TestExpectedValue): boolean {
  return typeof expected === "function" && BOOL_NUMERIC_OPERATOR_RE.test(code.trim());
}

/**
 * Whether `code` is `<string literal> * <int/bool literal>` (or reversed) expecting an error:
 * CPython's `*` between a string and an int (or bool, an int subclass) is sequence repetition
 * (`'ab' * 3 == 'ababab'`), which this dialect doesn't support at all -- unlike every other
 * skip reason here, CPython is *more* capable in this one specific case, not just more permissive
 * about bool.
 */
const STRING_REPETITION_RE =
  /^(?:'[^']*'\s*\*\s*(?:True|False|\d+)|(?:True|False|\d+)\s*\*\s*'[^']*')$/;

function isStringRepetition(code: string, expected: TestExpectedValue): boolean {
  return typeof expected === "function" && STRING_REPETITION_RE.test(code.trim());
}

/**
 * Whether `code`'s last line is `<list literal> * <True|False>` or `<True|False> * <list literal>`:
 * real Python's `*` between a list and a bool (an int subclass) is ordinary list repetition
 * (`[1, 2] * True == [1, 2]`), unlike this dialect's deliberate exclusion of bool as a list-repeat
 * count (docs/specs/python_typing_middle_34.tex) -- same class of divergence as
 * `isBoolNumericOperator` above, just for list operands instead of numeric ones.
 */
const LIST_BOOL_MULTIPLY_RE = /^\[[^\]]*\]\s*\*\s*(True|False)$|^(True|False)\s*\*\s*\[[^\]]*\]$/;

function isListBoolMultiply(code: string, expected: TestExpectedValue): boolean {
  if (typeof expected !== "function") return false;
  const lines = code.trim().split("\n");
  const last = lines[lines.length - 1].trim();
  return LIST_BOOL_MULTIPLY_RE.test(last);
}

/**
 * Whether `code`'s last line subscripts (reads or assigns) with a bare `True`/`False` index
 * (`xs[True]`, `xs[True] = 5`): real Python allows bool as a list index (bool being an int
 * subclass, so `xs[True]` is just `xs[1]`), unlike this dialect's deliberate exclusion of bool as
 * a list index (docs/specs/python_typing_middle_34.tex).
 */
const LIST_BOOL_SUBSCRIPT_RE = /\[(True|False)\](?:\s*=\s*.+)?$/;

function isListBoolSubscript(code: string, expected: TestExpectedValue): boolean {
  if (typeof expected !== "function") return false;
  const lines = code.trim().split("\n");
  const last = lines[lines.length - 1].trim();
  return LIST_BOOL_SUBSCRIPT_RE.test(last);
}

/** Whether `code` is `-True` or `-False`: unary-minus form of the same bool/int-subclass
 * divergence as `isBoolRejection`/`isBoolNumericOperator` above. */
function isUnaryMinusBool(code: string, expected: TestExpectedValue): boolean {
  const trimmed = code.trim();
  return typeof expected === "function" && (trimmed === "-True" || trimmed === "-False");
}

/**
 * Whether `code` is `not <non-bool>` expecting an error: real Python's `not` accepts any operand
 * and uses its truthiness (`not 1` is `False`, `not ''` is `True`), unlike this dialect, which
 * requires the operand to be exactly `bool`. Same restriction as `isWhileNonBoolCondition` above,
 * applied to the unary `not` operator instead of a `while`-condition.
 */
function isNotNonBool(code: string, expected: TestExpectedValue): boolean {
  if (typeof expected !== "function") return false;
  const trimmed = code.trim();
  if (!trimmed.startsWith("not ")) return false;
  const operand = trimmed.slice(4).trim();
  return operand !== "True" && operand !== "False";
}

/**
 * Whether `code` is `<non-bool> and ...` / `<non-bool> or ...` expecting an error: like
 * `isNotNonBool` above, real Python's `and`/`or` accept any left operand and short-circuit on its
 * truthiness, never raising, unlike this dialect's requirement that it be exactly `bool`.
 */
function isAndOrNonBoolLeft(code: string, expected: TestExpectedValue): boolean {
  if (typeof expected !== "function") return false;
  const match = code.trim().match(/^(.+?)\s+(?:and|or)\s+.+$/);
  if (match === null) return false;
  const left = match[1].trim();
  return left !== "True" && left !== "False";
}

/**
 * Whether `code` is `str(lambda ...)` or `repr(lambda ...)`: this dialect prints a clean
 * `<function (anonymous)>` for anonymous functions, but CPython's real repr for a lambda includes
 * its memory address (`<function <lambda> at 0x...>`), which changes every run -- not just a
 * different string, but a fundamentally non-reproducible one, so there's no CPython "ground
 * truth" value to compare against here at all.
 */
function isLambdaRepr(code: string): boolean {
  return /^(?:str|repr)\(lambda /.test(code.trim());
}

/**
 * Whether `code` is `arity(<name>)` for a CPython builtin that `python/sicp` exposes by direct alias: every
 * `math_*` name (`python/sicp/math.py` is `math_foo = _math.foo`) plus `round`, `max`, `min`, `str`, `input`,
 * `complex`, ... from python/README.md's Compatibility section. `arity()` on these reflects CPython's C-level
 * signature, not this dialect's fixed arity, and that is not stable across versions (`math.nextafter` gained a
 * third parameter in 3.12), so a fixed list of mismatched names would break on the next release. Skip the class.
 */
const CPYTHON_NATIVE_BUILTIN_ARITY_NAMES = new Set([
  "round",
  "abs",
  "len",
  "max",
  "min",
  "str",
  "repr",
  "int",
  "float",
  "complex",
  "bool",
  "print",
  "input",
]);

function isArityOfNativeCPythonBuiltin(code: string): boolean {
  const match = code.trim().match(/^arity\((\w+)\)$/);
  if (match === null) return false;
  const name = match[1];
  return name.startsWith("math_") || CPYTHON_NATIVE_BUILTIN_ARITY_NAMES.has(name);
}

/** Whether `code` references `__program__`, a py-slang-only pseudo-variable (the literal source
 * text of the running program) with no CPython equivalent. */
function usesProgramIntrospection(code: string): boolean {
  return /__program__/.test(code);
}

/** `text` without the whitespace that lies outside quotes (the layout of a printed parse tree). */
function withoutLayout(text: string): string {
  let result = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== null) {
      result += c;
      if (c === "\\") result += text[++i] ?? "";
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"') {
      quote = c;
      result += c;
    } else if (!/\s/.test(c)) {
      result += c;
    }
  }
  return result;
}

/**
 * Whether `code` calls `math_nextafter` with a third argument. This dialect documents `steps` as a
 * positional parameter (it has no keyword arguments in §4), but CPython 3.12 and later takes it as a
 * keyword-only argument: `math.nextafter(x, y, 3)` is a TypeError there. (The cases with `steps` are
 * checked against CPython's results by hand: see the values in floatSteps.test.ts.)
 */
function isNextafterSteps(code: string): boolean {
  return /\bmath_nextafter\([^()]*,[^()]*,/.test(code);
}

/** Reasons a test case is skipped for the CPython pathway, checked in order. */
const CPYTHON_SKIP_REASONS: {
  matches: (code: string, expected: TestExpectedValue) => boolean;
  reason: string;
}[] = [
  {
    matches: isNextafterSteps,
    reason: "math_nextafter takes steps positionally here, but keyword-only in CPython",
  },
  {
    matches: isBoolRejection,
    reason: "bool is an int subclass in CPython, unlike this dialect's arithmetic/numeric builtins",
  },
  {
    matches: isWhileNonBoolCondition,
    reason:
      "while-conditions must be exactly bool in this dialect, unlike CPython's truthy/falsy " +
      "semantics -- some of these are genuine infinite loops under CPython",
  },
  {
    matches: isEqualityOperatorError,
    reason: "==/!= never raise in CPython for any built-in type combination",
  },
  {
    matches: isBoolNumericOperator,
    reason:
      "bool is an int subclass in CPython, unlike this dialect's arithmetic/ordering operators",
  },
  {
    matches: isStringRepetition,
    reason: "CPython supports string*int repetition, which this dialect doesn't implement",
  },
  {
    matches: isListBoolMultiply,
    reason: "bool is an int subclass in CPython, unlike this dialect's list-repeat operand rule",
  },
  {
    matches: isListBoolSubscript,
    reason: "bool is an int subclass in CPython, unlike this dialect's list-index rule",
  },
  {
    matches: isUnaryMinusBool,
    reason: "bool is an int subclass in CPython, unlike this dialect's unary minus",
  },
  {
    matches: isNotNonBool,
    reason:
      "not/and/or require exactly bool operands in this dialect, unlike CPython's truthy/falsy semantics",
  },
  {
    matches: isAndOrNonBoolLeft,
    reason:
      "not/and/or require exactly bool operands in this dialect, unlike CPython's truthy/falsy semantics",
  },
  {
    matches: (code, _expected) => isLambdaRepr(code),
    reason: "CPython's lambda repr embeds a memory address, so there's no stable value to compare",
  },
  {
    matches: (code, _expected) => isArityOfNativeCPythonBuiltin(code),
    reason:
      "arity() sees these CPython builtins' real (optional/variadic, version-dependent) signature, not the dialect's fixed one",
  },
  {
    matches: (code, _expected) => usesProgramIntrospection(code),
    reason: "__program__ is a py-slang-only pseudo-variable with no CPython equivalent",
  },
  {
    matches: (_code, expected) => isChapterGatingError(expected),
    reason: "chapter-gating is a Source Academy Python concept CPython has no equivalent of",
  },
];

/**
 * Reruns `testCases` (as already used with generateTestCases() for the CSE machine) through real
 * CPython, at the given chapter `variant`. See the file-level comment above for gating and
 * expectations.
 *
 * `groups` overrides the default VARIANT_GROUPS[variant] stdlib groups, matching whatever
 * non-default combination the sibling generateTestCases() call for the same suite uses.
 */
export const generateCPythonTestCases = (
  testCases: TestCases,
  variant: number,
  groups?: Group[],
) => {
  void variant; // Not needed by the runner itself (sicp exposes the full superset of builtins
  // unconditionally); kept as a parameter so call sites read the same as generateTestCases()'s.
  void groups; // Same: sicp has no notion of "this group isn't loaded yet", so nothing to pass on.

  const pythonPath = process.env.CPYTHON_PATH;
  const describeBlock = pythonPath ? describe : describe.skip;

  for (const [funcName, tests] of Object.entries(testCases)) {
    describeBlock(`[cpython] ${funcName}`, () => {
      const internalTestCases = createInternalTestCases(tests);
      const supported: InternalTestCase[] = [];
      const skipBuckets = new Map<string, InternalTestCase[]>();
      for (const testCase of internalTestCases) {
        const reason = CPYTHON_SKIP_REASONS.find(({ matches }) =>
          matches(testCase.code, testCase.expected),
        )?.reason;
        if (reason === undefined) {
          supported.push(testCase);
        } else {
          (skipBuckets.get(reason) ?? skipBuckets.set(reason, []).get(reason)!).push(testCase);
        }
      }

      // The stable id is assigned once, here: the batch request and test.each's per-case key both read it,
      // instead of each re-deriving "index into `supported`", which would silently misattribute a CPython result
      // if a filter or sort were added between them.
      const supportedWithId = supported.map((c, i) => ({ ...c, id: String(i) }));

      let batchResults: Map<string, CPythonCaseResult> = new Map();
      if (pythonPath && supportedWithId.length > 0) {
        beforeAll(() => {
          batchResults = runCPythonBatch(
            pythonPath,
            supportedWithId.map(({ id, code }) => ({ id, code })),
          );
        });
      }

      const runTestCase = (testCase: InternalTestCase, id: string) => {
        const { expected, output } = testCase;
        const result = batchResults.get(id);
        if (!result) throw new Error("CPython batch result missing for this case");

        if (typeof expected === "function") {
          // CSE also expects a failure here; any CPython exception counts as agreement — exact
          // exception class/message parity isn't the point (py-slang's own error names, like
          // MissingRequiredPositionalError, don't exist in CPython).
          expect(result.error).not.toBeNull();
          return;
        }

        expect(result.error).toBeNull();
        if (output !== null) {
          // py-slang pretty-prints long lists over several lines, CPython on one: for parse trees
          // only the structure is compared.
          const comparable = involvesParseFeature(testCase.code) ? withoutLayout : (x: string) => x;
          expect(result.output.map(comparable)).toEqual(output.map(comparable));
        }

        const wanted = cpythonExpectedToComparable(expected);
        if (wanted === undefined || result.result === undefined) return; // not decodable; skip value check
        if (wanted.type === "float" && result.result?.type === "float") {
          const a = result.result.value;
          const w = wanted.value;
          if (typeof a === "number" && typeof w === "number") {
            expect(a).toBeCloseTo(w);
            return;
          }
        }
        if (wanted.type === "complex" && result.result?.type === "complex") {
          const aReal = result.result.value.real;
          const aImag = result.result.value.imag;
          const wReal = wanted.value.real;
          const wImag = wanted.value.imag;
          if (
            typeof aReal === "number" &&
            typeof wReal === "number" &&
            typeof aImag === "number" &&
            typeof wImag === "number"
          ) {
            expect(aReal).toBeCloseTo(wReal);
            expect(aImag).toBeCloseTo(wImag);
            return;
          }
        }
        expect(result.result).toEqual(wanted);
      };

      if (supportedWithId.length > 0) {
        test.each(supportedWithId)(`$label`, ({ id, ...testCase }) => runTestCase(testCase, id));
      }
      for (const [reason, cases] of skipBuckets) {
        test.skip.each(cases)(`$label (${reason})`, () => {});
      }
    });
  }
};
