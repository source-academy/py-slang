import { compileToWasmAndRun } from "../../engines/wasm";
import { WASM_GROUPS } from "../../engines/wasm/groups";

// Each function returns its own index, so a wrong dispatch shows up as a wrong sum.
function program(n: number): string {
  const defs = Array.from({ length: n }, (_, i) => `def f${i}():\n    return ${i}\n`).join("");
  const probes = [0, 1, 31, 32, 33, Math.floor(n / 2), n - 2, n - 1];
  return `${defs}print(${probes.map(i => `f${i}()`).join(" + ")})\n`;
}

describe("programs with many functions", () => {
  for (const n of [40, 130, 500, 1000]) {
    it(`dispatches correctly among ${n} functions`, async () => {
      const { prints, errors } = await compileToWasmAndRun(program(n), false, {
        chapter: 1,
        groups: WASM_GROUPS[1],
      });
      const probes = [0, 1, 31, 32, 33, Math.floor(n / 2), n - 2, n - 1];
      expect(errors).toEqual([]);
      expect(prints).toEqual([String(probes.reduce((a, b) => a + b, 0))]);
    });
  }
});
