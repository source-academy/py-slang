import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { PyodideEvaluator3 } from "../conductor/PyodideEvaluator";

type Evaluator = { evaluateChunk(chunk: string): Promise<void> };
type EvaluatorClass = new (conductor: IRunnerPlugin) => Evaluator;

// A chunk that fails validation returns while pyodide is still loading, which must finish before
// Jest takes the environment down.
const loading: Promise<unknown>[] = [];
afterAll(() => Promise.all(loading), 120000);

async function errorLines(Constructor: EvaluatorClass, chunks: string[]) {
  const lines: (number | undefined)[] = [];
  const conductor = {
    sendError: (error: { line?: number }) => lines.push(error.line),
    sendResult: () => {},
    sendOutput: () => {},
    hostLoadPlugin: () => Promise.resolve(),
    requestFile: () => Promise.resolve(undefined),
    requestInput: () => Promise.resolve(""),
    registerPlugin: () => ({
      sendBatch() {},
      endRun() {},
      resetRun() {},
      sendRun() {},
      drawData() {},
    }),
  } as unknown as IRunnerPlugin;
  const evaluator = new Constructor(conductor);
  loading.push((evaluator as unknown as { pyodide: Promise<unknown> }).pyodide);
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
  ["an unknown name", ["x = 1\ny = 2\nz = foo + 1\n"], 3],
  ["a syntax error", ["x = 1\ny = 2\nz = 1 +\n"], 3],
];

// Loading pyodide takes far longer than any of the programs.
test.each(PROGRAMS)(
  "CPython gives the host the line of %s",
  async (_name, chunks, line) => {
    expect(await errorLines(PyodideEvaluator3, chunks)).toEqual([line]);
  },
  120000,
);
