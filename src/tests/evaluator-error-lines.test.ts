import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { Py2JsEvaluator3 } from "../conductor/Py2JsEvaluator";
import { PyCseEvaluator3 } from "../conductor/PyCseEvaluator";
import { PyEStepperEvaluator3 } from "../conductor/PyEStepperEvaluator";
import { PyStepperEvaluator2 } from "../conductor/PyStepperEvaluator";
import { PyPvmlEvaluator3 } from "../conductor/PyPvmlEvaluator";
import { PyWasmEvaluator3 } from "../conductor/PyWasmEvaluator";

// Under Jest, conductor's subclasses of its EvaluatorError throw when constructed.
jest.mock("@sourceacademy/conductor/common", () => {
  const actual = jest.requireActual<typeof import("@sourceacademy/conductor/common")>(
    "@sourceacademy/conductor/common",
  );
  return {
    ...actual,
    EvaluatorSyntaxError: class extends actual.ConductorError {
      override name = "EvaluatorSyntaxError";
    },
  };
});

type Evaluator = { evaluateChunk(chunk: string): Promise<void> };
type EvaluatorClass = new (conductor: IRunnerPlugin) => Evaluator;

async function errorLines(Constructor: EvaluatorClass, chunks: string[]) {
  const lines: (number | undefined)[] = [];
  const conductor = {
    sendError: (error: { line?: number }) => lines.push(error.line),
    sendResult: () => {},
    sendOutput: () => {},
    updateStatus: () => {},
    hostLoadPlugin: () => Promise.resolve(),
    requestFile: () => Promise.resolve(undefined),
    requestInput: () => Promise.resolve(""),
    registerPlugin: () => ({
      sendBatch() {},
      endRun() {},
      resetRun() {},
      sendRun() {},
      drawData() {},
      setStepLimit() {},
      setSource() {},
    }),
  } as unknown as IRunnerPlugin;
  const evaluator = new Constructor(conductor);
  for (const chunk of chunks) await evaluator.evaluateChunk(chunk);
  return lines;
}

const PROGRAMS: [string, string[], number][] = [
  ["a type error", ['x = 1\ny = 2\nz = x + "a"\n'], 3],
  ["a division by zero", ["x = 1\ny = 0\nz = x / y\n"], 3],
  ["an error inside a function", ['def f():\n    x = 1\n    return x + "a"\nf()\n'], 3],
  ["an error after a nested call", ['def g():\n    return 1\n\nx = g() + "a"\n'], 4],
  ["an error in an elif condition", ["x = 2\nif x == 1:\n    x = 0\nelif x / 0:\n    x = 0\n"], 4],
  ["an error in a while loop", ["i = 0\nwhile i < 3:\n    i = i + 1\n    x = 1 / (i - 2)\n"], 4],
  ["an error in a lambda", ['f = lambda x: x + "a"\ny = 1\nf(1)\n'], 1],
  ["a failing builtin", ["x = 1\ny = 2\nabs(None)\n"], 3],
  ["an error under a predefined function", ["x = 1\nmap(1, llist(1, 2))\n"], 2],
  ["an error under nested predefined calls", ["x = 1\ny = 2\nfilter(1, llist(1, 2))\n"], 3],
  [
    "an error in a callback of a predefined function",
    ['def f(x):\n    return x + "a"\nmap(f, llist(1))\n'],
    2,
  ],
  ["a function of an earlier chunk", ['def f():\n    return 1 + "a"\n', "x = 1\n\n\nf()\n"], 2],
  ["an error after one blank line", ["\nx = 1 / 0\n"], 2],
  ["an error after several blank lines", ["\n\n\nx = 1 / 0\n"], 4],
  [
    "an error of a predefined function after a callback returned",
    ["def f(x):\n    return 1\n\nfilter(f, llist(1))\n"],
    4,
  ],
  ["an error in a last expression", ['x = 1\ny = 2\n\nx + "a"\n'], 4],
  ["an error in a function named prelude", ["def prelude():\n    x = 1 / 0\n\nprelude()\n"], 2],
  ["a builtin failing in a predefined function's tail call", ["x = 1\nllist_ref(1, 0)\n"], 2],
  ["a non-function tail-called by a predefined function", ["x = 1\nstream_tail(pair(1, 5))\n"], 2],
  [
    "a function of the wrong arity tail-called by a predefined function",
    ["x = 1\nstream_tail(pair(1, lambda a: a))\n"],
    2,
  ],
  ["an unknown name", ["x = 1\ny = 2\nz = foo + 1\n"], 3],
  ["a syntax error", ["x = 1\ny = 2\nz = 1 +\n"], 3],
];

describe.each<[string, EvaluatorClass]>([
  ["py2js", Py2JsEvaluator3],
  ["cse", PyCseEvaluator3],
  ["pvml", PyPvmlEvaluator3],
  ["wasm", PyWasmEvaluator3],
])("%s gives the host the line of", (_engine, Constructor) => {
  test.each(PROGRAMS)("%s", async (_name, chunks, line) => {
    expect(await errorLines(Constructor, chunks)).toEqual([line]);
  });
});

// The second chunk's error must not be placed by what the first chunk's run left behind.
describe.each<[string, EvaluatorClass]>([
  ["py2js", Py2JsEvaluator3],
  ["cse", PyCseEvaluator3],
  ["pvml", PyPvmlEvaluator3],
  ["wasm", PyWasmEvaluator3],
])("%s gives the host the line of", (_engine, Constructor) => {
  test("a syntax error after an error in a predefined function", async () => {
    const chunks = ["x = 1\nmap(1, llist(1))\n", "x = 1 +\n"];
    expect(await errorLines(Constructor, chunks)).toEqual([2, 1]);
  });
});

// A stepper shows a runtime error as one of its steps, so only the errors that stop a program from
// being stepped are sent to the host.
describe.each<[string, EvaluatorClass]>([
  ["stepper", PyStepperEvaluator2],
  ["environment stepper", PyEStepperEvaluator3],
])("the %s gives the host the line of", (_engine, Constructor) => {
  test.each(PROGRAMS.slice(-2))("%s", async (_name, chunks, line) => {
    expect(await errorLines(Constructor, chunks)).toEqual([line]);
  });
});

// py2js places an error in a tail call at the outer call.
describe.each<[string, EvaluatorClass]>([
  ["cse", PyCseEvaluator3],
  ["pvml", PyPvmlEvaluator3],
  ["wasm", PyWasmEvaluator3],
])("%s gives the host the line of", (_engine, Constructor) => {
  test("an error in a tail call to a predefined function", async () => {
    const program = "def f():\n    return map(1, llist(1))\n\nf()\n";
    expect(await errorLines(Constructor, [program])).toEqual([2]);
  });
});
