import { compileToWasmAndRun } from "../engines/wasm";
import { WASM_GROUPS } from "../engines/wasm/groups";
import { runCode, VARIANT_GROUPS } from "../runner";
import math from "../stdlib/math";
import misc from "../stdlib/misc";

async function printed(code: string, chapter: number): Promise<string> {
  const { prints, errors } = await compileToWasmAndRun(code, false, {
    chapter,
    groups: WASM_GROUPS[chapter],
  });
  expect(errors).toEqual([]);
  return prints.join("\n");
}

function libraryNames(chapter: number): string[] {
  const names = [...VARIANT_GROUPS[chapter], misc, math].flatMap(group => [
    ...group.builtins.keys(),
    ...Array.from(group.prelude.matchAll(/^def\s+(\w+)/gm), match => match[1]),
  ]);
  return [...new Set(names)].filter(name => !name.startsWith("_")).sort();
}

describe("how the wasm engine prints a function", () => {
  test.each([1, 2, 3, 4])(
    "every library name in chapter %i prints as in CSE",
    async chapter => {
      const code = libraryNames(chapter)
        .map(name => `print(${name})\n`)
        .join("");
      const expected = await runCode(code, chapter);
      expect(await printed(code, chapter)).toBe(expected.trimEnd());
    },
    30000,
  );

  test("a user's function that takes the name of a built-in is not a built-in", async () => {
    const code = "def max(a, b):\n    return a\nprint(max)\n";
    expect(await printed(code, 4)).toBe("<function max>");
  });
});
