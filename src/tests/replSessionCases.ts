/**
 * What every REPL is expected to do (https://docs.sourceacademy.org/learner/repl): a run starts a
 * session, entries run on its state, and an error leaves the changes made before it. Used by
 * repl-session.test.ts and repl-session-pyodide.test.ts.
 */
import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";

export interface Evaluator {
  evaluateFile(fileName: string, fileContent: string): Promise<void>;
  evaluateChunk(chunk: string): Promise<void>;
}

export type MakeEvaluator = (conductor: IRunnerPlugin) => Evaluator;

interface SentError {
  name?: string;
  message: string;
  line?: number;
}

function session(make: MakeEvaluator) {
  let log: string[] = [];
  const conductor = {
    sendResult: (result: unknown) => {
      if (result !== undefined) log.push(`result ${String(result)}`);
    },
    sendError: (error: SentError) => log.push(describeError(error)),
    sendOutput: (output: string) => log.push(output.replace(/\n$/, "")),
    registerPlugin: () => ({
      sendBatch: () => undefined,
      endRun: () => undefined,
      resetRun: () => undefined,
      sendRun: () => undefined,
      drawData: () => undefined,
    }),
    hostLoadPlugin: () => Promise.resolve(),
    requestFile: () => Promise.resolve(undefined),
  } as unknown as IRunnerPlugin;
  const evaluator = make(conductor);
  const record = async (run: () => Promise<void>) => {
    log = [];
    await run();
    return log;
  };
  return {
    run: (program: string) => record(() => evaluator.evaluateFile("/main.py", program)),
    enter: (entry: string) => record(() => evaluator.evaluateChunk(entry)),
  };
}

// The evaluators word the same error differently, so only its kind and line are compared.
function describeError({ name, message, line }: SentError): string {
  const text = `${name}: ${message}`;
  const kind = /NameError|NameNotFoundError|" is not defined/.test(text)
    ? "name error"
    : /SyntaxError/.test(text)
      ? "syntax error"
      : /ZeroDivisionError|division by zero/.test(text)
        ? "division by zero"
        : text;
  const at = line ?? /at line (\d+)/.exec(message)?.[1];
  // Only an error found before running is sure to have a line in every evaluator.
  return kind === "division by zero" || at === undefined ? kind : `${kind}, line ${at}`;
}

/** The session of a chapter. Only chapters 3 and 4 have reassignment. */
export async function checkReplSession(
  make: MakeEvaluator,
  chapter: number,
  /** The return type annotation that Python §4 Typed asks of a function. */
  returns = "",
): Promise<void> {
  const { run, enter } = session(make);
  const steps: [string, string[]][] = [];
  const step = async (entry: string, expected: string[]) => {
    steps.push([entry, expected]);
    return [entry, await enter(entry)] as [string, string[]];
  };
  const actual: [string, string[]][] = [];

  expect(await run(`x = 10\ndef f()${returns}:\n    return x\nprint('setup')`)).toEqual(["setup"]);
  actual.push(
    await step("print(x)", ["10"]),
    await step(`def g()${returns}:\n    return 1`, []),
    await step("print(f() + g())", ["11"]),
    await step("1 + 2", []),
    await step("x", []),
    await step("None", []),
    await step("y = 1\nprint(nothing)", ["name error, line 2"]),
    await step("print(y)", ["name error, line 1"]),
    await step("def h(:", ["syntax error, line 1"]),
    await step("z = 0\nprint(z)\n1 / 0", ["0", "division by zero"]),
    await step("print(z + x)", ["10"]),
  );
  if (chapter >= 3) {
    actual.push(
      await step("x = x + 1\nprint(x)", ["11"]),
      await step("print(f())", ["11"]),
      await step("x = 0\n1 / 0\nx = 99", ["division by zero"]),
      await step("print(f())", ["0"]),
    );
  }
  expect(actual).toEqual(steps);

  // The host starts each run in a new evaluator.
  const next = session(make);
  expect(await next.run("print(1)\nprint(nothing)")).toEqual(["name error, line 2"]);
  expect(await next.enter("print(2)")).toEqual(["2"]);
}
