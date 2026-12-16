// A module function's signature is an exact contract on every engine: a call with the wrong number
// of arguments is a TypeError, and the module function does not run.
import { DataType, TypedValue } from "@sourceacademy/conductor/types";
import type { ModuleDataHandler } from "../modules/dataHandlerTypes";
import {
  makeEvaluatorTestHarness,
  resetEvaluatorTestModules,
  type EvaluatorEngine,
} from "./evaluatorTestHarness";

afterEach(resetEvaluatorTestModules);

const num = (value: number): TypedValue<DataType.NUMBER> => ({ type: DataType.NUMBER, value });

async function run(engine: EvaluatorEngine, call: string) {
  const h = makeEvaluatorTestHarness(engine, 2);
  const dh = h.dataHandler as unknown as ModuleDataHandler;
  let runs = 0;
  // eslint-disable-next-line @typescript-eslint/require-await
  const body = async function* (): AsyncGenerator<void, TypedValue<DataType.NUMBER>, undefined> {
    runs += 1;
    return num(5);
  };
  const none = await dh.closure_make({ returnType: DataType.NUMBER, args: [] }, body);
  const two = await dh.closure_make(
    { returnType: DataType.NUMBER, args: [DataType.NUMBER, DataType.NUMBER] },
    body,
  );
  const rest = await dh.closure_make(
    { returnType: DataType.NUMBER, args: [DataType.NUMBER] },
    body,
    undefined,
    true,
  );
  h.installModule("m", [
    { symbol: "none", value: none },
    { symbol: "two", value: two },
    { symbol: "rest", value: rest },
  ]);
  await h.evaluate("from m import none, two, rest\nprint(" + call + ")\n");
  return { errors: h.errors, outputs: h.outputs.join(""), runs };
}

describe.each(["py2js", "pycse"] as const)("%s module function arity", engine => {
  test.each(["none(1)", "two()", "two(1)", "two(1, 2, 3)", "rest()"])(
    "%s is a TypeError and does not run the function",
    async call => {
      const { errors, outputs, runs } = await run(engine, call);
      expect(errors).toHaveLength(1);
      expect(errors[0].name).toBe("TypeError");
      expect(outputs).toBe("");
      expect(runs).toBe(0);
    },
  );

  test.each(["none()", "two(1, 2)", "rest(1)", "rest(1, 2, 3)"])("%s runs", async call => {
    const { errors, outputs, runs } = await run(engine, call);
    expect(errors).toEqual([]);
    expect(outputs).toContain("5.0");
    expect(runs).toBe(1);
  });
});
