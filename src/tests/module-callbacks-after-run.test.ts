// A module that is given a function can call it again after the program has finished: a game
// module calls the registered preload, create and update functions that way. The function runs
// with its output re-attached, sees the program's globals, and an error it raises is reported.
import { DataType, type TypedValue } from "@sourceacademy/conductor/types";
import {
  makeEvaluatorTestHarness,
  resetEvaluatorTestModules,
  type EvaluatorEngine,
} from "./evaluatorTestHarness";

afterEach(resetEvaluatorTestModules);

const num = (value: number): TypedValue<DataType.NUMBER> => ({ type: DataType.NUMBER, value });

async function setUp(engine: EvaluatorEngine) {
  const h = makeEvaluatorTestHarness(engine, 3);
  const registered: TypedValue<DataType.CLOSURE>[] = [];
  const register = await h.dataHandler.closure_make(
    { returnType: DataType.VOID, args: [DataType.CLOSURE] },
    // eslint-disable-next-line @typescript-eslint/require-await
    async function* (f: TypedValue<DataType.CLOSURE>) {
      registered.push(f);
      return { type: DataType.VOID, value: undefined };
    },
  );
  h.installModule("host", [{ symbol: "register", value: register }]);
  const callRegistered = async (index: number, ...args: number[]) => {
    const calls = h.dataHandler.closure_call(registered[index], args.map(num), DataType.ANY);
    for (;;) {
      const step = await calls.next();
      if (step.done) return step.value;
    }
  };
  return { h, registered, callRegistered };
}

describe.each<EvaluatorEngine>(["pycse", "py2js"])("%s", engine => {
  test("calls a registered function after the program has finished", async () => {
    const { h, registered, callRegistered } = await setUp(engine);
    await h.evaluate(`
from host import register

state = [0]

def update(step):
    state[0] = state[0] + step
    print(state[0])
    return state[0] * 10

register(update)
print("registered")
`);
    expect(h.errors).toEqual([]);
    expect(registered).toHaveLength(1);

    expect(await callRegistered(0, 2)).toEqual(num(20));
    expect(await callRegistered(0, 3)).toEqual(num(50));
    // Numbers cross the module boundary as floats.
    expect(h.outputs.join("").replaceAll(/\s/g, "")).toBe("registered2.05.0");
    expect(h.errors).toEqual([]);
  });
});

test("pycse: an error the function raises is reported, and the next call still works", async () => {
  const { h, callRegistered } = await setUp("pycse");
  await h.evaluate(`
from host import register

def update(step):
    return 1 / step

register(update)
`);
  await callRegistered(0, 0);
  expect(h.errors).toHaveLength(1);
  expect(h.errors[0].message).toContain("division by zero");
  expect(await callRegistered(0, 4)).toEqual(num(0.25));
});
