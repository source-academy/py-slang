import { compileToWasmAndRun } from "../../engines/wasm";
import { WASM_GROUPS } from "../../engines/wasm/groups";

async function run(code: string) {
  return compileToWasmAndRun(code, false, { chapter: 4, groups: WASM_GROUPS[4] });
}

describe("print", () => {
  it.each([
    ["print()", [""]],
    ["print(1)", ["1"]],
    ["print(1, 2)", ["1 2"]],
    ["print('a', 1, True, None, 2.5)", ["a 1 True None 2.5"]],
    ["print([1, 2], 'x')", ["[1, 2] x"]],
    ["x = print('a')\nprint(x)", ["a", "None"]],
    ["print(1)\nprint(2, 3)", ["1", "2 3"]],
  ])("%s", async (code, expected) => {
    const { prints, errors } = await run(code);
    expect(errors).toEqual([]);
    expect(prints).toEqual(expected);
  });
});
