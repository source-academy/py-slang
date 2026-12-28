/**
 * Conductor-evaluator tests for pyodide (mirrors Py2JsEvaluator.test.ts).
 *
 * These load a real pyodide runtime, so they're slow on a cold cache (first
 * run downloads pyodide's assets into the OS temp dir — see
 * loadPyodide.ts); a generous per-test timeout accounts for that.
 */
import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import {
  chapterExpectedNames,
  PyodideEvaluator1,
  PyodideEvaluator2,
  PyodideEvaluator3,
  PyodideEvaluator4,
  PyodideEvaluatorFull,
} from "../conductor/PyodideEvaluator";
import { TypeWarningsPlugin } from "../conductor/plugins/TypeWarningsPlugin";

const PYODIDE_TIMEOUT = 60_000;
/** set_timeout/clear_all_timeout: implemented only by py2js so far
 * (source-academy/py-slang#311, same permanent gap stdlib-conformance-
 * py2js.test.ts's SKIP set already documents for the CPython/CSE
 * cross-check) — python/sicp/misc.py has no equivalent, so pyodide
 * NameErrors on these same as CSE/PVML/WASM currently do. */
const KNOWN_SICP_GAPS = new Set<string>(["set_timeout", "clear_all_timeout"]);

/** Minimal IRunnerPlugin mock, mirroring Py2JsEvaluator.test.ts's: the evaluator calls
 * sendResult/sendError/sendOutput, plus registerPlugin/hostLoadPlugin once at construction
 * time (registerAutoCompletePlugin). `registerPlugin` here always returns `undefined`, so a
 * chunk that does try to import a conductor module fails over to micropip (see
 * PyodideEvaluator.ts's tryRegisterConductorModule) exactly like a real conductor with no
 * module support would — none of the chunks below import anything, so this never comes up;
 * see pyodide-modules.test.ts for a mock conductor that actually serves a module. */
function makeMockConductor() {
  const results: unknown[] = [];
  const errors: { name: string; message: string }[] = [];
  const outputs: string[] = [];
  const conductor = {
    sendResult: (r: unknown) => results.push(r),
    sendError: (e: unknown) => errors.push(e as { name: string; message: string }),
    sendOutput: (m: string) => outputs.push(m),
    registerPlugin: () => undefined,
    hostLoadPlugin: () => Promise.resolve(),
  } as unknown as IRunnerPlugin;
  return { conductor, results, errors, outputs };
}

// A test that ends without running a chunk leaves pyodide loading, which must finish before Jest
// takes the environment down.
const loaded = (evaluator: object) => (evaluator as { pyodide: Promise<unknown> }).pyodide;

describe("PyodideEvaluator1", () => {
  test(
    "runs a valid §1 chunk on real CPython and streams its output",
    async () => {
      const { conductor, results, errors, outputs } = makeMockConductor();
      const evaluator = new PyodideEvaluator1(conductor);

      await evaluator.evaluateChunk("print(1 + 2)\n");

      expect(errors).toEqual([]);
      expect(results).toEqual([undefined]);
      expect(outputs).toEqual(["3"]);
    },
    PYODIDE_TIMEOUT,
  );

  test(
    "rejects a chunk outside §1's feature set before ever reaching pyodide",
    async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyodideEvaluator1(conductor);

      // Lists aren't introduced until a later chapter.
      await evaluator.evaluateChunk("x = [1, 2, 3]\n");

      expect(errors).toHaveLength(1);
      expect(outputs).toEqual([]);
      await loaded(evaluator);
    },
    PYODIDE_TIMEOUT,
  );
});

describe("PyodideEvaluator2", () => {
  test(
    "SICPy vocabulary (pair/head/tail, plus a prelude-only name) actually runs, not just validates",
    async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyodideEvaluator2(conductor);

      // pair/head/tail/llist are native names; length is prelude-only (see
      // linked-list.prelude.ts) — neither is real CPython, so this only
      // works if sourceacademy-sicp was actually bridged in, not just
      // accepted by the Resolver.
      await evaluator.evaluateChunk("xs = llist(1, 2, 3)\nprint(head(xs))\nprint(length(xs))\n");

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["1", "3"]);
    },
    PYODIDE_TIMEOUT,
  );
});

describe("PyodideEvaluator3", () => {
  test(
    "accepts a chunk using lists, valid from §3 onward",
    async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyodideEvaluator3(conductor);

      await evaluator.evaluateChunk("x = [1, 2, 3]\nprint(len(x))\n");

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["3"]);
    },
    PYODIDE_TIMEOUT,
  );
});

describe("sourceacademy-sicp bridging — name parity", () => {
  // The bug this guards against: a name the Resolver accepts for a chapter
  // (native builtin or prelude-defined) that isn't actually bound in pyodide
  // after bridging — passes validation, NameErrors at runtime. Each expected
  // name gets its own evaluateChunk call (same evaluator instance, so the
  // bridging setup cost is paid once) — a bare expression statement resolves
  // a name without needing to know its arity/signature or exercising
  // anything beyond plain lookup, and one call per name means a NameError on
  // one name can't hide a second one further down, the way a single
  // newline-joined chunk would (that's what surfaced the mce gap below).
  test.each([1, 2, 3, 4])(
    "every name §%i's Resolver accepts is actually bound in pyodide after bridging",
    async chapter => {
      const { conductor, errors } = makeMockConductor();
      const Evaluator = [
        PyodideEvaluator1,
        PyodideEvaluator2,
        PyodideEvaluator3,
        PyodideEvaluator4,
      ][chapter - 1];
      const evaluator = new Evaluator(conductor);
      const names = chapterExpectedNames(chapter).filter(name => !KNOWN_SICP_GAPS.has(name));

      for (const name of names) {
        await evaluator.evaluateChunk(`${name}\n`);
      }

      expect(errors).toEqual([]);
    },
    PYODIDE_TIMEOUT,
  );
});

describe("PyodideEvaluatorFull", () => {
  test(
    "runs a construct no SICPy chapter allows, unmodified",
    async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyodideEvaluatorFull(conductor);

      await evaluator.evaluateChunk("class C:\n    pass\nprint([x * x for x in range(3)])\n");

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["[0, 1, 4]"]);
    },
    PYODIDE_TIMEOUT,
  );

  test(
    "an erroring chunk reports through sendError and does not kill the evaluator",
    async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyodideEvaluatorFull(conductor);

      await evaluator.evaluateChunk("1 / 0\n");
      await evaluator.evaluateChunk("print('still alive')\n");

      expect(errors).toHaveLength(1);
      // pyodide surfaces every Python-side exception as a generic PythonError
      // (unlike py-slang's own interpreter, which throws typed classes named
      // after the Python exception) — the real exception type is only in the
      // traceback text, not `.name`.
      expect(errors[0].name).toBe("PythonError");
      expect(errors[0].message).toContain("ZeroDivisionError");
      expect(outputs).toEqual(["still alive"]);
    },
    PYODIDE_TIMEOUT,
  );

  test(
    "a chunk that shadows the builtin `globals` name does not crash cross-chunk tracking",
    async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyodideEvaluatorFull(conductor);

      await evaluator.evaluateChunk("globals = 1\nx = 5\n");
      await evaluator.evaluateChunk("print(x)\n");

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["5"]);
    },
    PYODIDE_TIMEOUT,
  );

  test(
    "an import nested inside a never-called function is not eagerly installed",
    async () => {
      const { conductor, errors, outputs } = makeMockConductor();
      const evaluator = new PyodideEvaluatorFull(conductor);

      // If this were eagerly micropip-installed (pre-fix behavior: ast.walk
      // finds imports nested in function bodies too), the install would fail
      // loudly since the package doesn't exist — even though f() is never
      // called and the import never actually runs.
      await evaluator.evaluateChunk(
        "def f():\n    import this_package_definitely_does_not_exist_xyz\n    return 1\nprint('ok')\n",
      );

      expect(errors).toEqual([]);
      expect(outputs).toEqual(["ok"]);
    },
    PYODIDE_TIMEOUT,
  );
});

describe("PyodideEvaluatorFull type check", () => {
  /** A conductor that gives the evaluator a plugin that records what it is asked to publish. */
  function conductorWithWarnings() {
    const mock = makeMockConductor();
    const published: { source: string; warnings: { line: number }[] }[] = [];
    const asked: { check?: (source: string) => void } = {};
    (mock.conductor as unknown as { registerPlugin: unknown }).registerPlugin = (
      plugin: unknown,
    ) =>
      plugin === TypeWarningsPlugin
        ? {
            publish: (source: string, warnings: { line: number }[]) =>
              published.push({ source, warnings }),
            onCheck: (handler: (source: string) => void) => {
              asked.check = handler;
            },
          }
        : undefined;
    return { ...mock, published, asked };
  }
  const warningAtFirstLine = () => {
    const line = 1;
    return {
      severity: "warning" as const,
      message: "Type warning: x",
      original: "x",
      line,
      column: 0,
      endLine: line,
      endColumn: 1,
    };
  };

  test(
    "publishes warnings beside the run and never changes its result",
    async () => {
      const { conductor, results, errors, outputs, published } = conductorWithWarnings();
      const checker = { chunkWarnings: () => Promise.resolve([warningAtFirstLine()]) };
      const evaluator = new PyodideEvaluatorFull(conductor, checker as never);

      await evaluator.evaluateChunk("x = 1\n");
      await evaluator.evaluateChunk("print(x)\n");
      await new Promise(done => setTimeout(done, 0));

      expect(errors).toEqual([]);
      expect(results).toEqual([undefined, undefined]);
      expect(outputs).toEqual(["1"]);
      expect(published).toMatchObject([
        { source: "x = 1\n", warnings: [{ line: 1 }] },
        { source: "print(x)\n", warnings: [{ line: 1 }] },
      ]);
    },
    PYODIDE_TIMEOUT,
  );

  test(
    "a chunk without warnings publishes an empty list, which clears the earlier ones",
    async () => {
      const { conductor, results, errors, published } = conductorWithWarnings();
      const evaluator = new PyodideEvaluatorFull(conductor, {
        chunkWarnings: () => Promise.resolve([]),
      } as never);
      await evaluator.evaluateChunk("1 + 1\n");
      await new Promise(done => setTimeout(done, 0));
      expect(errors).toEqual([]);
      expect(results).toEqual([undefined]);
      expect(published).toEqual([{ source: "1 + 1\n", warnings: [] }]);
    },
    PYODIDE_TIMEOUT,
  );

  test(
    "checks the text that the editor asks for, only the latest while one is running",
    async () => {
      const { conductor, published, asked } = conductorWithWarnings();
      const seen: string[] = [];
      const release: (() => void)[] = [];
      const checker = {
        chunkWarnings: () => Promise.resolve([]),
        warnings: (source: string) => {
          seen.push(source);
          return new Promise(done => release.push(() => done([warningAtFirstLine()])));
        },
      };
      const evaluator = new PyodideEvaluatorFull(conductor, checker as never);

      asked.check?.("a = 1\n");
      asked.check?.("a = 2\n");
      asked.check?.("a = 3\n");
      expect(seen).toEqual(["a = 1\n"]);
      release[0]();
      await new Promise(done => setTimeout(done, 0));
      expect(seen).toEqual(["a = 1\n", "a = 3\n"]);
      release[1]();
      await new Promise(done => setTimeout(done, 0));

      expect(published.map(p => p.source)).toEqual(["a = 1\n", "a = 3\n"]);
      await loaded(evaluator);
    },
    PYODIDE_TIMEOUT,
  );

  test(
    "a text that does not parse is not checked, and keeps the earlier warnings",
    async () => {
      const { conductor, published, asked } = conductorWithWarnings();
      let calls = 0;
      const warnings = () => {
        calls++;
        return Promise.resolve([]);
      };
      const evaluator = new PyodideEvaluatorFull(conductor, {
        chunkWarnings: () => Promise.resolve([]),
        warnings,
      } as never);
      asked.check?.("def f(:\n");
      await new Promise(done => setTimeout(done, 0));
      expect(calls).toBe(0);
      expect(published).toEqual([]);
      await loaded(evaluator);
    },
    PYODIDE_TIMEOUT,
  );

  test(
    "the warnings of a chunk that started before a check of the text do not replace its warnings",
    async () => {
      const { conductor, published, asked } = conductorWithWarnings();
      let finishChunk: () => void = () => undefined;
      const checker = {
        chunkWarnings: () => new Promise<never[]>(done => (finishChunk = () => done([]))),
        warnings: () => Promise.resolve([]),
      };
      const evaluator = new PyodideEvaluatorFull(conductor, checker as never);
      (evaluator as unknown as { checkTypes: (chunk: string) => void }).checkTypes("x = 1\n");
      asked.check?.("y = 2\n");
      await new Promise(done => setTimeout(done, 0));
      finishChunk();
      await new Promise(done => setTimeout(done, 0));
      expect(published.map(p => p.source)).toEqual(["y = 2\n"]);
      await loaded(evaluator);
    },
    PYODIDE_TIMEOUT,
  );
});
