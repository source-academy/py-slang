import linkedList from "../stdlib/linked-list";
import math from "../stdlib/math";
import misc from "../stdlib/misc";
import { runCodePy2Js } from "../engines/py2js";
import {
  generateNativePynterTestCases,
  generatePvmlInBrowserTestCases,
  generateTestCases,
  TestCases,
} from "./utils";

// A pair that is reached again from inside its own text is written `[...]`, as CPython prints a list
// that contains itself; a pair that is only shared is written in full.
describe("print_llist with cycles and shared pairs", () => {
  const tests: TestCases = {
    "print_llist of cyclic and shared structure": [
      ["x = [1, 2]\nx[1] = x\nprint_llist(x)", null, ["[1, [...]]"]],
      ["y = [2, None]\nx = [1, y]\ny[1] = x\nprint_llist(x)", null, ["[1, [2, [...]]]"]],
      ["x = [None, None]\nx[0] = x\nprint_llist(x)", null, ["llist([...])"]],
      ["x = [None, None]\nx[0] = x\nx[1] = x\nprint_llist(x)", null, ["[[...], [...]]"]],
      [
        "x = llist(1, 2, 3)\ny = [x, None]\nx[1][1][1] = x\nprint_llist(y)",
        null,
        ["llist([1, [2, [3, [...]]]])"],
      ],
      [
        "x1 = llist(2, 3)\nprint_llist(llist(x1, pair(1, x1)))",
        null,
        ["llist(llist(2, 3), llist(1, 2, 3))"],
      ],
      ["x1 = llist(2, 3)\nprint_llist(pair(x1, x1))", null, ["llist(llist(2, 3), 2, 3)"]],
      ["print_llist(llist(1, 2, 3))", null, ["llist(1, 2, 3)"]],
      ["print_llist(pair(1, pair(2, 3)))", null, ["[1, [2, 3]]"]],
    ],
  };

  generateTestCases(tests, 3, [misc, math, linkedList]);
  generatePvmlInBrowserTestCases(tests, 3, [misc, math, linkedList]);
  generateNativePynterTestCases(tests, 3, [misc, math, linkedList]);

  describe("[py2js] print_llist of cyclic and shared structure", () => {
    test.each(tests["print_llist of cyclic and shared structure"])(
      "%s",
      (code, _expected, output) => {
        expect(runCodePy2Js(code, 3).output).toBe(`${output!.join("\n")}\n`);
      },
    );
  });
});
