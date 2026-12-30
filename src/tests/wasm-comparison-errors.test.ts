import { compileToWasmAndRun } from "../engines/wasm";
import { WASM_GROUPS } from "../engines/wasm/groups";
import { runCode } from "../runner";

const CASES: [chapter: number, expression: string, operands: string][] = [
  [1, "True == 1", "==: boolean and integer"],
  [1, "1 < True", "<: integer and boolean"],
  [2, "pair(1, 2) < 1", "<: pair and integer"],
  [3, "[1, 2] < [1, 3]", "<: list and list"],
  [3, "None >= 1", ">=: None and integer"],
  [3, "1 < 'a'", "<: integer and string"],
  [3, "2 ** 100 < [1]", "<: integer and list"],
  [2, "2 ** 100 < pair(1, 2)", "<: integer and pair"],
  [3, "[1] > 2 ** 100", ">: list and integer"],
  [3, "[2] < True", "<: list and boolean"],
];

describe("a comparison of operands it does not take", () => {
  test.each(CASES)("chapter %i: %s", async (chapter, expression, operands) => {
    const code = `print(${expression})\n`;
    const message = `unsupported operand type(s) for ${operands}`;
    await expect(runCode(code, chapter)).rejects.toThrow(message);
    const { errors } = await compileToWasmAndRun(code, false, {
      chapter,
      groups: WASM_GROUPS[chapter],
    });
    expect(errors.map(error => error.message)).toEqual([`TypeError: ${message}`]);
  });
});
