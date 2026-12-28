import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import {
  Py2JsEvaluator1,
  Py2JsEvaluator2,
  Py2JsEvaluator3,
  Py2JsEvaluator4,
} from "../conductor/Py2JsEvaluator";
import {
  PyCseEvaluator1,
  PyCseEvaluator2,
  PyCseEvaluator3,
  PyCseEvaluator4,
} from "../conductor/PyCseEvaluator";
import {
  PyPvmlEvaluator1,
  PyPvmlEvaluator2,
  PyPvmlEvaluator3,
  PyPvmlEvaluator4,
} from "../conductor/PyPvmlEvaluator";
import {
  PyWasmEvaluator1,
  PyWasmEvaluator2,
  PyWasmEvaluator3,
  PyWasmEvaluator4,
} from "../conductor/PyWasmEvaluator";
import { TypedPy2JsEvaluatorBase } from "../conductor/TypedPy2JsEvaluator";
import { TypedPyCseEvaluatorBase } from "../conductor/TypedPyCseEvaluator";
import type { TypedPythonChecker } from "../typecheck";
import { checkReplSession, type Evaluator } from "./replSessionCases";
import { CHECKER_SETUP_TIMEOUT_MS, startTypedChecker } from "./typecheck-harness";

jest.setTimeout(120_000);

const CHAPTERS = [1, 2, 3, 4];
const ENGINES = {
  CSE: [PyCseEvaluator1, PyCseEvaluator2, PyCseEvaluator3, PyCseEvaluator4],
  py2js: [Py2JsEvaluator1, Py2JsEvaluator2, Py2JsEvaluator3, Py2JsEvaluator4],
  PVML: [PyPvmlEvaluator1, PyPvmlEvaluator2, PyPvmlEvaluator3, PyPvmlEvaluator4],
  WASM: [PyWasmEvaluator1, PyWasmEvaluator2, PyWasmEvaluator3, PyWasmEvaluator4],
};

describe.each(Object.entries(ENGINES))("the REPL of %s", (_, evaluators) => {
  test.each(CHAPTERS)("chapter %i", async chapter => {
    const Constructor = evaluators[chapter - 1];
    await checkReplSession(conductor => new Constructor(conductor), chapter);
  });
});

test.each(CHAPTERS)("len of a very large string, chapter %i", async chapter => {
  for (const Constructor of [ENGINES.CSE[chapter - 1], ENGINES.py2js[chapter - 1]]) {
    const outputs: string[] = [];
    const conductor = {
      sendResult: () => undefined,
      sendError: (error: unknown) => outputs.push((error as Error).message),
      sendOutput: (output: string) => outputs.push(output.trim()),
      registerPlugin: () => ({
        sendBatch: () => undefined,
        endRun: () => undefined,
        resetRun: () => undefined,
      }),
      hostLoadPlugin: () => Promise.resolve(),
    } as unknown as IRunnerPlugin;
    const evaluator = new Constructor(conductor);
    await evaluator.evaluateChunk(
      "def double(s, n):\n    return s if n == 0 else double(s + s, n - 1)\n",
    );
    await evaluator.evaluateChunk("print(len(double('a', 27)))");
    expect(outputs).toEqual([String(2 ** 27)]);
  }
});

describe("the REPL of Python §4 Typed", () => {
  let checker: TypedPythonChecker;
  beforeEach(async () => {
    checker = await startTypedChecker();
  }, CHECKER_SETUP_TIMEOUT_MS);
  afterEach(() => checker.dispose());

  test("py2js", async () => {
    class Typed extends TypedPy2JsEvaluatorBase {
      constructor(conductor: IRunnerPlugin) {
        super(conductor, 4, checker);
      }
    }
    await checkReplSession((conductor): Evaluator => new Typed(conductor), 4, " -> int");
  });

  test("CSE", async () => {
    class Typed extends TypedPyCseEvaluatorBase {
      constructor(conductor: IRunnerPlugin) {
        super(conductor, checker);
      }
    }
    await checkReplSession((conductor): Evaluator => new Typed(conductor), 4, " -> int");
  });
});
