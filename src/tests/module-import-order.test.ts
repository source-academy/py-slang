import type { IModulePlugin } from "@sourceacademy/conductor/module";
import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { DataType } from "@sourceacademy/conductor/types";
import { ModuleLoaderRunnerPlugin } from "@sourceacademy/runner-module-loader";
import { PyPvmlEvaluator3 } from "../conductor/PyPvmlEvaluator";
import { PyWasmEvaluator3 } from "../conductor/PyWasmEvaluator";

describe.each([PyPvmlEvaluator3, PyWasmEvaluator3])("%p source-order imports", Evaluator => {
  test.each([
    ["from first import x\nfrom second import x\nprint(x)", "2.0"],
    ["from first import x\nfrom second import x\nfrom first import x\nprint(x)", "1.0"],
    ["from first import x as value\nfrom second import x as value\nprint(value)", "2.0"],
  ])("binds each occurrence after parallel fetches: %s", async (source, expected) => {
    const errors: unknown[] = [];
    const outputs: string[] = [];
    const requestModule = jest.fn(async (name: string) => {
      if (name === "first") await new Promise(resolve => setTimeout(resolve, 20));
      return {
        exports: [
          { symbol: "x", value: { type: DataType.NUMBER, value: name === "first" ? 1 : 2 } },
        ],
      } as unknown as IModulePlugin;
    });
    const conductor = {
      sendResult: () => undefined,
      sendOutput: (value: string) => outputs.push(value),
      sendError: (error: unknown) => errors.push(error),
      hostLoadPlugin: () => Promise.resolve(),
      registerPlugin: (plugin: { name: string }) => {
        if (plugin === ModuleLoaderRunnerPlugin) return { requestModule };
        if (plugin.name.includes("DataVisualizer")) return { resetRun: () => Promise.resolve() };
        return undefined;
      },
    } as unknown as IRunnerPlugin;
    await new Evaluator(conductor).evaluateChunk(source);
    expect(errors).toEqual([]);
    expect(outputs).toEqual(Evaluator === PyWasmEvaluator3 ? [expected, "None"] : [expected]);
    expect(requestModule.mock.calls.map(([name]) => name)).toEqual(["first", "second"]);
  });
});
