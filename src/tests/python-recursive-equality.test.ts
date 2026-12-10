/**
 * `==` on lists that nest too deeply, or that contain themselves, recurses on the JavaScript stack
 * of the engine. As in CPython, the result is a RecursionError, not a RangeError of the engine
 * (py-slang#225). Shallow nesting and a list compared with itself still work.
 */
import { runCodePy2Js } from "../engines/py2js";
import { runCodePvmlInterpreter } from "../pvml-runner";
import { runCode, VARIANT_GROUPS } from "../runner";

const nested = (depth: number) =>
  `x = [1]\nfor i in range(${depth}):\n    x = [x]\ny = [1]\nfor i in range(${depth}):\n    y = [y]\nprint(x == y)\n`;
const CYCLES = "a = [1]\na[0] = a\nb = [1]\nb[0] = b\nprint(a == b)\n";
const SELF = "a = [1]\na[0] = a\nprint(a == a)\nprint(a != a)\n";

const engines: [string, (code: string) => Promise<string>][] = [
  ["cse", code => runCode(code, 3)],
  ["py2js", code => Promise.resolve(runCodePy2Js(code, 3).output)],
  ["pvml", code => runCodePvmlInterpreter(code, 3, { groups: VARIANT_GROUPS[3] })],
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

  test.each([20000, 100000])("nesting of %i levels is a RecursionError", async depth => {
    expect(await outcome(() => run(nested(depth)))).toContain("RecursionError");
  });

  test("two lists that contain themselves are a RecursionError", async () => {
    expect(await outcome(() => run(CYCLES))).toContain("RecursionError");
  });

  test("a list that contains itself equals itself", async () => {
    expect(await outcome(() => run(SELF))).toBe("True\nFalse");
  });
});
