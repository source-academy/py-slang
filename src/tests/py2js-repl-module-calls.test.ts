import { DataType, type TypedValue } from "@sourceacademy/conductor/types";
import { ModuleLoaderRunnerPlugin } from "@sourceacademy/runner-module-loader";
import { GenericDataHandler } from "../conductor/GenericDataHandler";
import { Py2JsSession } from "../engines/py2js";

describe("later py2js chunks calling imported functions", () => {
  const previousLoader = ModuleLoaderRunnerPlugin.instance;
  afterEach(() => {
    ModuleLoaderRunnerPlugin.instance = previousLoader;
  });

  test.each([false, true])(
    "keeps asynchronous dispatch through earlier functions: %s",
    async indirect => {
      const dataHandler = new GenericDataHandler(3);
      const double = await dataHandler.closure_make(
        { returnType: DataType.NUMBER, args: [DataType.NUMBER] },
        async function* (value: TypedValue<DataType.NUMBER>) {
          await Promise.resolve();
          return { type: DataType.NUMBER, value: value.value * 2 };
        },
      );
      ModuleLoaderRunnerPlugin.instance = {
        requestModule: () => Promise.resolve({ exports: [{ symbol: "double", value: double }] }),
      } as unknown as ModuleLoaderRunnerPlugin;
      const outputs: string[] = [];
      const session = new Py2JsSession(3, { dataHandler, onOutput: value => outputs.push(value) });
      await session.runChunk("def apply(f, x):\n    return f(x)\n");
      await session.runChunk("from testmod import double\n");
      await session.runChunk("alias = double\n");
      await session.runChunk(indirect ? "print(apply(alias, 21))\n" : "print(alias(21))\n");
      expect(outputs).toEqual(["42.0"]);
    },
  );
});
