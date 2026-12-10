/**
 * The messages of syntax errors follow CPython's: the text after the position is the text of
 * CPython's SyntaxError or IndentationError. CPython's own verdict is computed with `python3`; the
 * second block skips itself without it.
 */
import { spawnSync } from "child_process";
import { parse } from "../parser";
import { ParseError } from "../parser/parse-error";

const CASES: [string, string][] = [
  ["def f()\n    i = 3\n", "SyntaxError at line 1, column 8: expected ':'"],
  ["x = lambda a\n", "SyntaxError at line 1, column 13: invalid syntax"],
  [
    "if True:\n    if True:",
    "IndentationError at line 2, column 13: expected an indented block after 'if' statement on line 2",
  ],
  ["if x\n    pass\n", "SyntaxError at line 1, column 5: expected ':'"],
  ["x = 1\nif x\n    pass\n", "SyntaxError at line 2, column 5: expected ':'"],
  ["while True\n    pass\n", "SyntaxError at line 1, column 11: expected ':'"],
  ["for i in range(3)\n    pass\n", "SyntaxError at line 1, column 18: expected ':'"],
  ["class A\n    pass\n", "SyntaxError at line 1, column 8: expected ':'"],
  ["if True:\n    pass\nelse\n    pass\n", "SyntaxError at line 3, column 5: expected ':'"],
  ["if True", "SyntaxError at line 1, column 8: expected ':'"],
  ["def f()", "SyntaxError at line 1, column 8: expected ':'"],
  ["x = 1 +", "SyntaxError at line 1, column 8: invalid syntax"],
  [
    "if True:",
    "IndentationError at line 1, column 9: expected an indented block after 'if' statement on line 1",
  ],
  ["x = (1 + 2\n", "SyntaxError at line 1, column 5: '(' was never closed"],
  ["x = [1,\n", "SyntaxError at line 1, column 5: '[' was never closed"],
  ["def f():\n    return (\n", "SyntaxError at line 2, column 12: '(' was never closed"],
  ["x = ([1\n", "SyntaxError at line 1, column 6: '[' was never closed"],
  ["constructor = (1\n", "SyntaxError at line 1, column 15: '(' was never closed"],
  ["print(1))\n", "SyntaxError at line 1, column 9: unmatched ')'"],
  ["x = 1]\n", "SyntaxError at line 1, column 6: unmatched ']'"],
  [
    "x = (1]\n",
    "SyntaxError at line 1, column 7: closing parenthesis ']' does not match opening parenthesis '('",
  ],
  [
    "x = (1,\n 2]\n",
    "SyntaxError at line 2, column 3: closing parenthesis ']' does not match opening parenthesis '(' on line 1",
  ],
  [
    "if True:\npass\n",
    "IndentationError at line 2, column 1: expected an indented block after 'if' statement on line 1",
  ],
  [
    "if True:\n",
    "IndentationError at line 1, column 9: expected an indented block after 'if' statement on line 1",
  ],
  [
    "def f():\nreturn 1\n",
    "IndentationError at line 2, column 1: expected an indented block after function definition on line 1",
  ],
  [
    "class A:\nx = 1\n",
    "IndentationError at line 2, column 1: expected an indented block after class definition on line 1",
  ],
  [
    "try:\nx = 1\n",
    "IndentationError at line 2, column 1: expected an indented block after 'try' statement on line 1",
  ],
  ["x = = 1\n", "SyntaxError at line 1, column 5: invalid syntax"],
  ["x = 1 +\n", "SyntaxError at line 1, column 8: invalid syntax"],
  ["def f(:\n    pass\n", "SyntaxError at line 1, column 7: invalid syntax"],
  ["else:\n    pass\n", "SyntaxError at line 1, column 1: invalid syntax"],
];

describe("syntax error messages", () => {
  test.each(CASES)("%j", (program, message) => {
    let error: unknown;
    try {
      parse(program);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ParseError);
    expect((error as ParseError).message).toBe(message);
  });

  test("the position is on the error", () => {
    try {
      parse("x = 1\nif x\n    pass\n");
      throw new Error("no error");
    } catch (e) {
      expect(e).toBeInstanceOf(ParseError);
      expect([(e as ParseError).line, (e as ParseError).col]).toEqual([2, 5]);
    }
  });

  test("a program that is fine still parses", () => {
    expect(() => parse("def f(x):\n    return (x +\n      1)\nif f(1):\n    pass\n")).not.toThrow();
  });
});

const python = spawnSync("python3", ["--version"]).status === 0;
(python ? describe : describe.skip)("CPython says the same", () => {
  test.each(CASES)("%j", (program, message) => {
    const result = spawnSync(
      "python3",
      ["-c", "import sys\ncompile(sys.stdin.read(), '<m>', 'exec')"],
      { input: program, encoding: "utf8" },
    );
    const last = result.stderr.trim().split("\n").pop() ?? "";
    expect(message.replace(/ at line \d+, column \d+/, "")).toBe(last);
  });
});
