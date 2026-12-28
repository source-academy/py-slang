import {
  PyodideEvaluator1,
  PyodideEvaluator2,
  PyodideEvaluator3,
  PyodideEvaluator4,
} from "../conductor/PyodideEvaluator";
import { checkReplSession } from "./replSessionCases";

const EVALUATORS = [PyodideEvaluator1, PyodideEvaluator2, PyodideEvaluator3, PyodideEvaluator4];

test.each([1, 2, 3, 4])(
  "the REPL of Pyodide, chapter %i",
  async chapter => {
    const Constructor = EVALUATORS[chapter - 1];
    await checkReplSession(conductor => new Constructor(conductor), chapter);
  },
  120_000,
);
