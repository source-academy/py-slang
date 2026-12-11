// `==` walks lists without recursing on the JavaScript stack of the engine, so very deep nesting
// compares, and two lists that contain themselves are equal when they have the same shape (CPython
// raises a RecursionError for these; the specification only says that `==` yields a bool).
import { runCodePy2Js } from "../engines/py2js";
import { compileToWasmAndRun } from "../engines/wasm";
import { WASM_GROUPS } from "../engines/wasm/groups";
import { runCodePvmlInterpreter } from "../pvml-runner";
import { runCode, VARIANT_GROUPS } from "../runner";
import linkedList from "../stdlib/linked-list";
import math from "../stdlib/math";
import misc from "../stdlib/misc";
import { generateNativePynterTestCases, TestCases } from "./utils";

const nested = (depth: number) =>
  `x = [1]\nfor i in range(${depth}):\n    x = [x]\ny = [1]\nfor i in range(${depth}):\n    y = [y]\nprint(x == y)\n`;
const CYCLES = "a = [1]\na[0] = a\nb = [1]\nb[0] = b\nprint(a == b)\n";
const SELF = "a = [1]\na[0] = a\nprint(a == a)\nprint(a != a)\n";

const engines: [string, (code: string) => Promise<string>][] = [
  ["cse", code => runCode(code, 3)],
  ["py2js", code => Promise.resolve(runCodePy2Js(code, 3).output)],
  ["pvml", code => runCodePvmlInterpreter(code, 3, { groups: VARIANT_GROUPS[3] })],
  [
    "wasm",
    async code => {
      const { errors, prints } = await compileToWasmAndRun(code, false, {
        chapter: 3,
        groups: WASM_GROUPS[3],
        pageCount: 512,
      });
      if (errors.length > 0) throw new Error(errors.map(e => e.message).join("\n"));
      return prints.join("\n");
    },
  ],
];

const outcome = async (run: () => Promise<string>): Promise<string> => {
  try {
    return (await run()).trim();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
};

describe.each(engines)("%s", (_, run) => {
  test("nesting of 100 levels compares", async () => {
    expect(await outcome(() => run(nested(100)))).toBe("True");
  });

  test.each([20000, 100000])("nesting of %i levels compares", async depth => {
    expect(await outcome(() => run(nested(depth)))).toBe("True");
  });

  test("nesting that differs only at the bottom is unequal", async () => {
    const code = nested(100000).replace("y = [1]", "y = [2]");
    expect(await outcome(() => run(code))).toBe("False");
  });

  test("two lists that contain themselves are equal", async () => {
    expect(await outcome(() => run(CYCLES))).toBe("True");
  });

  test("cycles of different shape are unequal", async () => {
    const code =
      "a = [1]\na[0] = a\nb = [1]\nc = [b]\nb[0] = c\nd = [2, 0]\nd[0] = d\nprint(a == b)\nprint(a == d)\n";
    expect(await outcome(() => run(code))).toBe("True\nFalse");
  });

  test("a cycle through a pair of shared lists terminates", async () => {
    const code =
      "x = [1, None]\nx[1] = x\ny = [1, [1, [1, None]]]\ny[1][1][1] = y\nprint(x == y)\n";
    expect(await outcome(() => run(code))).toBe("True");
  });

  test("a list that contains itself equals itself", async () => {
    expect(await outcome(() => run(SELF))).toBe("True\nFalse");
  });
});

// Native Pynter, when PYNTER_RUNNER_PATH is set. Its heap is small, so the nesting is shallower.
const native: TestCases = {
  "== on lists that nest deeply or contain themselves": [
    [nested(100), null, ["True"]],
    [nested(3000), null, ["True"]],
    [CYCLES, null, ["True"]],
    [SELF, null, ["True", "False"]],
    [
      "a = [1]\na[0] = a\nb = [1]\nc = [b]\nb[0] = c\nd = [2, 0]\nd[0] = d\nprint(a == b)\nprint(a == d)",
      null,
      ["True", "False"],
    ],
    [
      "x = [1, None]\nx[1] = x\ny = [1, [1, [1, None]]]\ny[1][1][1] = y\nprint(x == y)",
      null,
      ["True"],
    ],
    ["u = [None, 2]\nu[0] = u\nv = [None, 3]\nv[0] = v\nprint(u == v)", null, ["False"]],
  ],
};
generateNativePynterTestCases(native, 3, [misc, math, linkedList]);
