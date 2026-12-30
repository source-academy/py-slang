import { runCodePy2Js } from "../engines/py2js";
import { compileToWasmAndRun } from "../engines/wasm";
import { WASM_GROUPS } from "../engines/wasm/groups";
import { runCodePvmlInterpreterDetailed } from "../pvml-runner";
import { runCode, VARIANT_GROUPS } from "../runner";

const CASES: [code: string, result: string][] = [
  ["max(1, True)", "1"],
  ["max(True, 1)", "True"],
  ["max(True, False)", "True"],
  ["min(1, False)", "False"],
  ["max(0.5, True)", "True"],
  ["min(2, 3, True)", "True"],
];

const ENGINES: Record<string, (code: string, chapter: number) => Promise<string>> = {
  cse: (code, chapter) => runCode(code, chapter),
  py2js: (code, chapter) => Promise.resolve().then(() => runCodePy2Js(code, chapter).output),
  pvml: async (code, chapter) =>
    (await runCodePvmlInterpreterDetailed(code, chapter, { groups: VARIANT_GROUPS[chapter] }))
      .output,
  wasm: async (code, chapter) => {
    const { prints, errors } = await compileToWasmAndRun(code, false, {
      chapter,
      groups: WASM_GROUPS[chapter],
    });
    if (errors.length > 0) throw errors[0];
    return prints.join("\n");
  },
};

describe.each(Object.keys(ENGINES))("max and min of a bool on %s", engine => {
  const run = ENGINES[engine];

  test.each([3, 4])("in chapter %i, True and False compare as 1 and 0", async chapter => {
    const code = CASES.map(([call]) => `print(${call})\n`).join("");
    const expected = CASES.map(([, result]) => result).join("\n");
    expect((await run(code, chapter)).trimEnd()).toBe(expected);
  });

  test.each([1, 2])("chapter %i rejects a bool", async chapter => {
    for (const code of ["max(1, True)\n", "min(False, 1)\n"]) {
      await expect(run(code, chapter)).rejects.toThrow(/TypeError|unsupported argument type/);
    }
  });
});
