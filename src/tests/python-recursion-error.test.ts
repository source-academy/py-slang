/**
 * Unbounded recursion (py-slang#580): every engine reports Python's RecursionError, not an error of
 * the JavaScript engine under it (a RangeError, or a message of its own). The recursion is not a
 * tail call, which the engines run in constant space.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { runEStepper } from "../conductor/estepper/getSteps";
import { Py2JsSession, runCodePy2Js } from "../engines/py2js";
import { compileToWasmAndRun } from "../engines/wasm";
import { WASM_GROUPS } from "../engines/wasm/groups";
import { isStackOverflow, RECURSION_ERROR_MESSAGE } from "../errors/recursion";
import { parse } from "../parser";
import { runCodePvmlInterpreter } from "../pvml-runner";
import { runCode } from "../runner";

const execFileAsync = promisify(execFile);

// These runs go on to the end of the JavaScript stack: without a limit on their memory.
const UNLIMITED = { heap: null, maxSize: Infinity };

const FOREVER = "def f(n):\n    return 1 + f(n + 1)\nprint(f(0))\n";
const MUTUALLY = "def f(n):\n    return 1 + g(n)\ndef g(n):\n    return 2 + f(n)\nprint(f(0))\n";

const message = async (run: () => unknown): Promise<string> => {
  try {
    await run();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return "no error";
};

describe("the helper", () => {
  test("recognizes the JavaScript stack running out", () => {
    const recurse = (): number => 1 + recurse();
    let caught: unknown;
    try {
      recurse();
    } catch (e) {
      caught = e;
    }
    expect(isStackOverflow(caught)).toBe(true);
    expect(isStackOverflow(new RangeError("Invalid array length"))).toBe(false);
    // Firefox's form of it.
    const firefox = Object.assign(new Error("too much recursion"), { name: "InternalError" });
    expect(isStackOverflow(firefox)).toBe(true);
    expect(isStackOverflow(new Error("too much recursion"))).toBe(false);
    expect(isStackOverflow(new Error("Maximum call stack size exceeded"))).toBe(false);
  });
});

describe.each([
  ["cse", (code: string) => runCode(code, 4)],
  ["py2js", (code: string) => Promise.resolve(runCodePy2Js(code, 4).output)],
  ["pvml", (code: string) => runCodePvmlInterpreter(code, 4)],
])("%s", (_, run) => {
  test.each([FOREVER, MUTUALLY])("a recursion without end", async code => {
    expect(await message(() => run(code))).toContain("RecursionError");
  });
  test("the message is CPython's", async () => {
    const text = await message(() => run(FOREVER));
    if (_ !== "cse") expect(text).toContain(RECURSION_ERROR_MESSAGE);
  });
});

test("a py2js session (the conductor evaluator)", async () => {
  const session = new Py2JsSession(4);
  const text = await message(() => session.runChunk(FOREVER));
  expect(text).toContain(RECURSION_ERROR_MESSAGE);
});

test("wasm", async () => {
  const { errors } = await compileToWasmAndRun(FOREVER, false, {
    chapter: 4,
    groups: WASM_GROUPS[4],
  });
  expect(errors.map(e => e.message).join("\n")).toContain("RecursionError");
});

describe("the e-stepper", () => {
  // The e-stepper keeps every step, and each step holds the whole program term, which nests one level
  // deeper per call: on the default stack, FOREVER runs to the end of the JavaScript stack in 50 s and
  // 3.7 GB. The run is in a process with a small stack (the helper, under tsx), which ends in 2 s.
  test("a recursion without end", async () => {
    const helper = path.join(__dirname, "helpers", "estepper-forever.ts");
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--conditions=import", "--stack-size=150", "--import", "tsx", helper],
      { cwd: path.join(__dirname, "..", ".."), timeout: 60000 },
    );
    const run = JSON.parse(stdout) as {
      steps: number;
      truncated: boolean;
      error: string;
      explanations: string[];
      indexed: boolean;
    };
    expect(run.truncated).toBe(false);
    expect(run.error).toBe(RECURSION_ERROR_MESSAGE);
    expect(run.explanations).toEqual([RECURSION_ERROR_MESSAGE, "Evaluation stuck"]);
    expect(run.indexed).toBe(true);
    expect(run.steps).toBeGreaterThan(100);
  }, 90000);
  test("a recursion that ends", async () => {
    const code = "def f(n):\n    return 0 if n == 0 else 1 + f(n - 1)\nf(250)\n";
    const run = await runEStepper(parse(code), code, 3, 100000, undefined, UNLIMITED);
    expect(run.error).toBeUndefined();
    expect(run.truncated).toBe(false);
  });
});
