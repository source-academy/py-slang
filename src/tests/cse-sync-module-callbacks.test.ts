// A module that calls a student function back can try closure_call_sync first: on the CSE machine
// a function that cannot reach a module function or an asynchronous builtin is run to completion
// without yielding, and anything else takes the asynchronous path as before.
import { DataType, TypedValue } from "@sourceacademy/conductor/types";
import type { ModuleDataHandler } from "../modules/dataHandlerTypes";
import {
  makeEvaluatorTestHarness,
  resetEvaluatorTestModules,
  type EvaluatorTestHarness,
} from "./evaluatorTestHarness";

const num = (value: number): TypedValue<DataType.NUMBER> => ({ type: DataType.NUMBER, value });

afterEach(resetEvaluatorTestModules);

async function run(code: string) {
  const h: EvaluatorTestHarness = makeEvaluatorTestHarness("pycse", 4);
  const dh = h.dataHandler;
  const double = await dh.closure_make(
    { returnType: DataType.NUMBER, args: [DataType.NUMBER] },
    // eslint-disable-next-line @typescript-eslint/require-await
    async function* (x: TypedValue<DataType.NUMBER>) {
      return num(x.value * 2);
    },
  );
  // Tries the fast path for 3 samples and reports [sum, how many the fast path served].
  const sampleWaveFast = await dh.closure_make(
    { returnType: DataType.PAIR, args: [DataType.CLOSURE] },
    async function* (wave: TypedValue<DataType.CLOSURE>) {
      let sum = 0;
      let fast = 0;
      const typed = wave as TypedValue<DataType.CLOSURE, DataType.NUMBER>;
      for (let i = 0; i < 3; i += 1) {
        let result = (dh as unknown as ModuleDataHandler).closure_call_sync?.(typed, [num(i)]);
        if (result !== undefined) fast += 1;
        else result = yield* dh.closure_call(typed, [num(i)], DataType.NUMBER);
        sum += result.value;
      }
      return dh.pair_make(num(sum), num(fast));
    },
  );
  h.installModule("testmod", [
    { symbol: "double", value: double },
    { symbol: "sample_wave_fast", value: sampleWaveFast },
  ]);
  await h.evaluate("from testmod import sample_wave_fast, double\n" + code);
  return { errors: h.errors, outputs: h.outputs.join("") };
}

test("a student function that only calls math builtins takes the fast path", async () => {
  const { errors, outputs } = await run(
    "def wave(t):\n    return t * 2 + 1\nprint(sample_wave_fast(wave))\n",
  );
  expect(errors).toEqual([]);
  expect(outputs).toContain("[9.0, 3.0]");
});

test("a lambda and a builtin take the fast path", async () => {
  const { errors, outputs } = await run(
    "print(sample_wave_fast(lambda t: math_sin(t) * 0))\nprint(sample_wave_fast(math_floor))\nprint(sample_wave_fast(abs))\n",
  );
  expect(errors).toEqual([]);
  expect(outputs).toContain("[0.0, 3.0]");
  expect(outputs).toContain("[3.0, 3.0]");
  // abs is not a math builtin: it is not known to be synchronous, so it keeps the async path.
  expect(outputs).toContain("[3.0, 0.0]");
});

test("the program's own state is the same after a fast-path call", async () => {
  const { errors, outputs } = await run(
    "k = 10\ndef wave(t):\n    return t + k\nprint(sample_wave_fast(wave))\nprint(k)\n",
  );
  expect(errors).toEqual([]);
  expect(outputs).toContain("[33.0, 3.0]");
  expect(outputs).toContain("10");
});

test("a student function that calls a module function falls back and still works", async () => {
  const { errors, outputs } = await run(
    "def wave(t):\n    return double(t)\nprint(sample_wave_fast(wave))\n",
  );
  expect(errors).toEqual([]);
  expect(outputs).toContain("[6.0, 0.0]");
});

test("a student function that calls another function falls back", async () => {
  const { errors, outputs } = await run(
    "def inner(t):\n    return t + 1\ndef wave(t):\n    return inner(t)\nprint(sample_wave_fast(wave))\n",
  );
  expect(errors).toEqual([]);
  expect(outputs).toContain("[6.0, 0.0]");
});

test("a student function that prints falls back, so its output is not repeated", async () => {
  const { errors, outputs } = await run(
    "def wave(t):\n    print(t)\n    return t\nprint(sample_wave_fast(wave))\n",
  );
  expect(errors).toEqual([]);
  expect(outputs).toBe("0.0\n1.0\n2.0\n[3.0, 0.0]\n");
});

test("a result that is not a scalar is reported, not retried", async () => {
  const { errors } = await run("def wave(t):\n    return [t]\nsample_wave_fast(wave)\n");
  expect(errors).toHaveLength(1);
  expect(errors[0].message).toContain("synchronous module callback");
});

test("an error inside a fast-path call is reported", async () => {
  const { errors, outputs } = await run("def bad(t):\n    return 1 / 0\nsample_wave_fast(bad)\n");
  expect(errors).toHaveLength(1);
  expect(outputs).toBe("");
});

test("a function that never returns is stopped by the step limit", async () => {
  const { errors } = await run(
    "def wave(t):\n    while True:\n        t = t + 1\nsample_wave_fast(wave)\n",
  );
  expect(errors).toHaveLength(1);
});
