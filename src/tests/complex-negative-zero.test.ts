import { complexRepr } from "../conductor/stepper/ast";
import { Context } from "../engines/cse/context";
import { evaluate } from "../engines/cse/interpreter";
import { Stash, Value } from "../engines/cse/stash";
import { runCodePy2Js } from "../engines/py2js";
import { compileToWasmAndRun } from "../engines/wasm";
import { WASM_GROUPS } from "../engines/wasm/groups";
import { parse } from "../parser/parser-adapter";
import { runCodePvmlInterpreterDetailed } from "../pvml-runner";
import { VARIANT_GROUPS } from "../runner";
import { toPythonString } from "../stdlib/utils";
import { PyComplexNumber } from "../types/value-types";
import { generateMockStreams } from "./utils";

// Expected strings are what CPython's str() gives for the same values.
describe("PyComplexNumber#toString shows the sign of zero like CPython", () => {
  const cases: [number, number, string][] = [
    [1, 0, "(1+0j)"],
    [-1, -0, "(-1-0j)"],
    [0, 0, "0j"],
    [-0, -0, "(-0-0j)"],
    [0, -0, "-0j"],
    [-0, 0, "(-0+0j)"],
    [0, 1, "1j"],
    [0, -1, "-1j"],
    [1.5, -2.5, "(1.5-2.5j)"],
    [1e16, 1, "(1e+16+1j)"],
    [1e-5, 1e-5, "(1e-05+1e-05j)"],
    [0, 1e-5, "1e-05j"],
    [Infinity, NaN, "(inf+nanj)"],
    [0, NaN, "nanj"],
    [NaN, 0, "(nan+0j)"],
    [-0, Infinity, "(-0+infj)"],
    [3, 4, "(3+4j)"],
  ];
  test.each(cases)("complex(%p, %p) is %s", (real, imag, expected) => {
    expect(new PyComplexNumber(real, imag).toString()).toBe(expected);
  });
});

test("the stepper displays complex values the same way", () => {
  expect(complexRepr({ real: -1, imag: -0 })).toBe("(-1-0j)");
  expect(complexRepr({ real: 0, imag: -0 })).toBe("-0j");
  expect(complexRepr({ real: 3, imag: 4 })).toBe("(3+4j)");
});

const EXPRESSIONS: [string, string][] = [
  ["-(1+0j)", "(-1-0j)"],
  ["-(0j)", "(-0-0j)"],
  ["-(0+1j)", "(-0-1j)"],
  ["-(1-0j)", "(-1-0j)"],
  ["-(1.5+2.5j)", "(-1.5-2.5j)"],
  ["-(-(1+0j))", "(1+0j)"],
  ["(1+0j)*(-1)", "(-1+0j)"],
  ["0j*(-1)", "(-0+0j)"],
  ["-(1+2j)*0", "-0j"],
];

async function cse(expr: string): Promise<string> {
  const code = expr + "\n";
  const ast = parse(code);
  const context = new Context();
  generateMockStreams(context, []);
  for (const group of VARIANT_GROUPS[3]) {
    for (const [name, value] of group.builtins) context.nativeStorage.builtins.set(name, value);
  }
  const spy = jest.spyOn(Stash.prototype, "pop");
  try {
    await evaluate(code, ast, context, { variant: 3 });
    return toPythonString(spy.mock.results.at(-1)?.value as Value);
  } finally {
    spy.mockRestore();
  }
}

const ENGINES: [string, (expr: string) => Promise<string>][] = [
  ["CSE", cse],
  ["py2js", expr => Promise.resolve(runCodePy2Js(`print(${expr})`, 3).output.trim())],
  [
    "PVML",
    async expr =>
      (
        await runCodePvmlInterpreterDetailed(`print(${expr})`, 3, { groups: VARIANT_GROUPS[3] })
      ).output.trim(),
  ],
  [
    "WASM",
    async expr => {
      const result = await compileToWasmAndRun(expr + "\n", true, {
        chapter: 3,
        groups: WASM_GROUPS[3],
      });
      return result.renderedResult ?? result.errors.map(String).join();
    },
  ],
];

describe.each(ENGINES)("%s keeps the sign of zero in complex results", (_name, run) => {
  test.each(EXPRESSIONS)("%s", async (expr, expected) => {
    expect(await run(expr)).toBe(expected);
  });
});
