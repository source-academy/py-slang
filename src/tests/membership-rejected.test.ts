import { runCodePy2Js } from "../engines/py2js";
import { compileToWasmAndRun } from "../engines/wasm";
import { WASM_GROUPS } from "../engines/wasm/groups";
import { runCodePvmlInterpreterDetailed } from "../pvml-runner";
import { runCode, VARIANT_GROUPS } from "../runner";

const ENGINES: Record<string, (code: string, chapter: number) => Promise<unknown>> = {
  cse: (code, chapter) => runCode(code, chapter),
  py2js: (code, chapter) => Promise.resolve().then(() => runCodePy2Js(code, chapter)),
  pvml: (code, chapter) =>
    runCodePvmlInterpreterDetailed(code, chapter, { groups: VARIANT_GROUPS[chapter] }),
  wasm: async (code, chapter) => {
    const { errors } = await compileToWasmAndRun(code, false, {
      chapter,
      groups: WASM_GROUPS[chapter],
    });
    if (errors.length > 0) throw errors[0];
  },
};

describe.each(Object.keys(ENGINES))("%s", engine => {
  test.each([1, 2, 3, 4])("chapter %i rejects in and not in before running", async chapter => {
    for (const operator of ["in", "not in"]) {
      await expect(ENGINES[engine](`print("a" ${operator} "cat")\n`, chapter)).rejects.toThrow(
        `membership tests (${operator})`,
      );
    }
  });
});
