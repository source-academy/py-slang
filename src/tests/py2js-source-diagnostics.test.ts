import { MessageChannel } from "node:worker_threads";
import { StmtNS } from "../ast-types";
import { MissingTypeAnnotationError } from "../validator/types";
import { startTypedChecker, CHECKER_SETUP_TIMEOUT_MS } from "./typecheck-harness";
import { ErrorType } from "@sourceacademy/conductor/common";
import { EvaluatorError } from "../conductor/errors";
import { staticTypeConductorError } from "../conductor/staticTypeErrors";
import { Py2JsSession, Py2JsRunError, runCodePy2JsDual } from "../engines/py2js";
import { ResolverErrors } from "../resolver/errors";
import { StaticTypeErrors } from "../typecheck/errors";

async function rejected(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected a diagnostic");
}

test("resolver error identity remains intact while presentation identifies the imported file", async () => {
  const source = "from .helpers import twice\nprint(twice(3))\n";
  const session = new Py2JsSession(2, {
    files: { "/helpers.py": "def twice(x):\n    return x + missing_name\n" },
  });
  session.setEntrypointFilePath("/main.py", source);
  const error = await rejected(() => session.runChunk(source));
  expect(error).toBeInstanceOf(ResolverErrors.NameNotFoundError);
  if (!(error instanceof ResolverErrors.NameNotFoundError)) throw error;
  const message = error.message;
  const view = session.sourceDiagnostic(error);
  expect(view).toMatchObject({ fileName: "/helpers.py", line: 2, column: 15, origin: "original" });
  expect(view?.message).toContain('File "/helpers.py", line 2, column 16');
  expect(view?.message).toContain("return x + missing_name");
  expect(error.message).toBe(message);
  const hostError = new EvaluatorError(error, view);
  expect(hostError).toMatchObject({ fileName: "/helpers.py", originalLine: 2, originalColumn: 15 });
  expect(hostError.line).toBeUndefined();
  expect(hostError.column).toBeUndefined();
});

test("entrypoint diagnostics retain editor coordinates after inserted support code", async () => {
  const source = "from .helpers import value\nprint(missing_name)\n";
  const session = new Py2JsSession(2, { files: { "/helpers.py": "value = 1\n" } });
  session.setEntrypointFilePath("/main.py", source);
  const error = await rejected(() => session.runChunk(source));
  const hostError = new EvaluatorError(error, session.sourceDiagnostic(error));
  expect(hostError).toMatchObject({ fileName: "/main.py", line: 2, column: 6, originalLine: 2 });
});

test("an imported function keeps its source through a later chunk and the async tail trampoline", async () => {
  const session = new Py2JsSession(2, {
    files: { "/helpers.py": "def broken():\n    return head(None)\n" },
  });
  await session.runChunk("from .helpers import broken\n");
  const error = await rejected(() => session.runChunk("broken()\n"));
  expect(session.sourceDiagnostic(error)).toMatchObject({
    fileName: "/helpers.py",
    line: 2,
    column: 11,
  });
});

test("a synchronous host callback retains an imported function's source", async () => {
  const session = new Py2JsSession(2, {
    files: { "/helpers.py": "def broken():\n    return head(None)\n" },
    extraBuiltins: rt => ({ invoke_sync: rt.def("invoke_sync", 1, fn => rt.callSync(fn, [])) }),
  });
  await session.runChunk("from .helpers import broken\n");
  const error = await rejected(() => session.runChunk("invoke_sync(broken)\n"));
  expect(session.sourceDiagnostic(error)).toMatchObject({
    fileName: "/helpers.py",
    line: 2,
    column: 11,
  });
});

test.each([false, true])(
  "older function locations do not use a changed editor document: changed=%s",
  async changed => {
    const source = "from .helpers import value\ndef broken():\n    return head(None)\n";
    const session = new Py2JsSession(2, { files: { "/helpers.py": "value = 1\n" } });
    session.setEntrypointFilePath("/main.py", source);
    await session.runChunk(source);
    if (changed) session.setEntrypointFilePath("/main.py", "print(1)\n");
    const error = await rejected(() => session.runChunk("broken()\n"));
    const view = session.sourceDiagnostic(error);
    expect(view).toMatchObject({ fileName: "/main.py", line: 3, column: 11 });
    expect(view?.editorLine).toBe(changed ? undefined : 3);
  },
);

test("typed error collections project each diagnostic without changing type classification", async () => {
  const session = new Py2JsSession(4, {
    files: { "/helpers.py": 'def wrong(x: int) -> int:\n    return "bad"\n' },
    beforeValidation(script) {
      const offset = script.indexOf('"bad"');
      const before = script.slice(0, offset);
      const line = before.split("\n").length;
      const column = offset - (before.lastIndexOf("\n") + 1);
      throw new StaticTypeErrors([
        {
          severity: "error",
          message: "Type str is not assignable to int",
          original: "Type str is not assignable to int",
          line,
          column,
          endLine: line,
          endColumn: column + 5,
        },
      ]);
    },
  });
  const error = await rejected(() =>
    session.runChunk("from .helpers import wrong\nprint(wrong(1))\n"),
  );
  if (!(error instanceof StaticTypeErrors)) throw error;
  const diagnostic = error.errors[0];
  const view = session.sourceDiagnostic(diagnostic, error);
  expect(view).toMatchObject({ fileName: "/helpers.py", line: 2, column: 11 });
  const hostError = staticTypeConductorError(diagnostic, view);
  expect(hostError.errorType).toBe(ErrorType.EVALUATOR_TYPE);
  expect(hostError.line).toBeUndefined();
  expect(hostError.originalLine).toBe(2);
});

test("generated validator failures have no learner editor location", async () => {
  const session = new Py2JsSession(4, {
    files: { "/helpers.py": "value: int = 1\n" },
    beforeValidation(_script, ast) {
      const helper = ast.statements.find(statement => statement instanceof StmtNS.FunctionDef);
      if (!(helper instanceof StmtNS.FunctionDef))
        throw new Error("Expected generated support function");
      throw new MissingTypeAnnotationError("generated helper has no annotation", helper.name);
    },
  });
  const error = await rejected(() => session.runChunk("from .helpers import value\n"));
  const view = session.sourceDiagnostic(error);
  expect(view).toMatchObject({ origin: "generated" });
  expect(view?.message).toContain("Local-import support code");
  expect(view?.fileName).toBeUndefined();
  expect(new EvaluatorError(error, view).line).toBeUndefined();
});

test("syntax errors before bundling identify their original imported file", async () => {
  const session = new Py2JsSession(2, { files: { "/helpers.py": "def broken(:\n    pass\n" } });
  const error = await rejected(() => session.runChunk("from .helpers import broken\n"));
  expect(session.sourceDiagnostic(error)?.message).toContain('File "/helpers.py"');
});

test("the standalone dual API preserves phase and reports original analysis coordinates", async () => {
  const error = await rejected(() =>
    runCodePy2JsDual("from .helpers import twice\nprint(twice(3))\n", 2, {
      files: { "/helpers.py": "def twice(x):\n    return x + missing_name\n" },
    }),
  );
  expect(error).toBeInstanceOf(Py2JsRunError);
  expect(error).toMatchObject({ kind: "analysis", fileName: "/helpers.py", line: 2, col: 15 });
});

test("the standalone dual API preserves partial output and original runtime call coordinates", async () => {
  const error = await rejected(() =>
    runCodePy2JsDual('from .helpers import broken\nprint("before")\nbroken()\n', 2, {
      files: { "/helpers.py": "def broken():\n    return head(None)\n" },
    }),
  );
  expect(error).toMatchObject({
    kind: "runtime",
    output: "before\n",
    fileName: "/helpers.py",
    line: 2,
    col: 11,
  });
});

test(
  "real checker diagnostics retain an imported file's original return location",
  async () => {
    const checker = await startTypedChecker();
    try {
      const session = new Py2JsSession(4, {
        files: { "/helpers.py": 'def wrong(x: int) -> int:\n    return "bad"\n' },
        async beforeValidation(script) {
          throw new StaticTypeErrors(await checker.check(script));
        },
      });
      const error = await rejected(() =>
        session.runChunk("from .helpers import wrong\nprint(wrong(1))\n"),
      );
      if (!(error instanceof StaticTypeErrors)) throw error;
      const projected = error.errors.map(item => session.sourceDiagnostic(item, error));
      expect(projected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ fileName: "/helpers.py", line: 2, column: 11 }),
        ]),
      );
    } finally {
      checker.dispose();
    }
  },
  CHECKER_SETUP_TIMEOUT_MS,
);

test("a missing nested file identifies the import in its requesting file", async () => {
  const session = new Py2JsSession(2, { files: { "/helpers.py": "from .absent import value\n" } });
  const error = await rejected(() => session.runChunk("from .helpers import value\n"));
  expect(session.sourceDiagnostic(error)).toMatchObject({
    fileName: "/helpers.py",
    line: 1,
    column: 6,
  });
});

test("a hoisted sound import keeps its original file when no loader is registered", async () => {
  const session = new Py2JsSession(2, {
    files: {
      "/helpers.py": "from sound import sine_sound\ndef tone():\n    return sine_sound(440, 0.5)\n",
    },
  });
  const error = await rejected(() => session.runChunk("from .helpers import tone\n"));
  expect(session.sourceDiagnostic(error)).toMatchObject({
    name: "SystemError",
    fileName: "/helpers.py",
    line: 1,
    column: 5,
  });
});

test("an unlocated engine failure does not invent an original position", async () => {
  const session = new Py2JsSession(2, {
    files: { "/helpers.py": "def broken():\n    return 1 // 0\n" },
  });
  const error = await rejected(() => session.runChunk("from .helpers import broken\nbroken()\n"));
  const view = session.sourceDiagnostic(error);
  expect(view).toMatchObject({ origin: "unavailable" });
  expect(view?.fileName).toBeUndefined();
  expect(new EvaluatorError(error, view).line).toBeUndefined();
});

test("invalid diagnostic coordinates cannot fall back to generated editor lines", async () => {
  const session = new Py2JsSession(4, {
    files: { "/helpers.py": "value: int = 1\n" },
    beforeValidation() {
      throw new StaticTypeErrors([
        {
          severity: "error",
          message: "bad range",
          original: "bad range",
          line: 100000,
          column: 0,
          endLine: 100000,
          endColumn: 1,
        },
      ]);
    },
  });
  const error = await rejected(() => session.runChunk("from .helpers import value\n"));
  if (!(error instanceof StaticTypeErrors)) throw error;
  const view = session.sourceDiagnostic(error.errors[0], error);
  expect(view).toMatchObject({ origin: "unavailable" });
  expect(staticTypeConductorError(error.errors[0], view).line).toBeUndefined();
});

test("source context stays bounded by call sites during deep session tail recursion", async () => {
  const sites = new Set<unknown>();
  const outputs: string[] = [];
  const session = new Py2JsSession(1, {
    onOutput: line => outputs.push(line),
    extraBuiltins(rt) {
      const tail = rt.tail.bind(rt);
      rt.tail = (fn, args, source) => {
        sites.add(source);
        return tail(fn, args, source);
      };
      return {};
    },
  });
  await session.runChunk(
    "def count(n, total):\n    return total if n == 0 else count(n - 1, total + 1)\nprint(count(50000, 0))\n",
  );
  expect(outputs).toEqual(["50000"]);
  expect(sites.size).toBe(1);
  expect(sites.has(undefined)).toBe(false);
});

test("worker transport preserves original-file data and type-error classification", async () => {
  const { port1, port2 } = new MessageChannel();
  const error = new StaticTypeErrors([
    {
      severity: "error",
      message: "Wrong return type",
      original: "Wrong return type",
      line: 2,
      column: 4,
      endLine: 2,
      endColumn: 5,
    },
  ]).errors[0];
  const view = {
    name: error.name,
    message: "Wrong return type in helper",
    origin: "original" as const,
    fileName: "/helpers.py",
    line: 2,
    column: 4,
  };
  try {
    const received = new Promise<unknown>(resolve => port2.once("message", resolve));
    port1.postMessage({ error: staticTypeConductorError(error, view).toData() });
    expect(await received).toMatchObject({
      error: {
        name: error.name,
        message: view.message,
        errorType: ErrorType.EVALUATOR_TYPE,
        fileName: "/helpers.py",
        originalLine: 2,
        originalColumn: 4,
      },
    });
  } finally {
    port1.close();
    port2.close();
  }
});
