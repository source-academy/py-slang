import { readFileSync } from "fs";
import {
  FullPythonChecker,
  hasTypeAnnotations,
  LazyFullChecker,
  loosenPrelude,
  PyrightClient,
  toStub,
  type ModuleDescription,
} from "../typecheck";
import { temporaryModuleDescriptions } from "../typecheck/modules";
import { ensureFullPythonChecker } from "../typecheck/bundler/full";
import { nodeWorkerFactory } from "../typecheck/node-worker";
import { parse } from "../parser/parser-adapter";
import { CHECKER_SETUP_TIMEOUT_MS } from "./typecheck-harness";

jest.setTimeout(60_000);

const prelude = readFileSync("src/typecheck/prelude.pyi", "utf8");

describe("the loose prelude", () => {
  const lax = loosenPrelude(prelude);

  test("every function keeps its name and parameters, and takes and returns anything", () => {
    expect(lax).toContain("def head(p: _Any, /) -> _Any: ...");
    expect(lax).toContain("def llist(*xs: _Any) -> _Any: ...");
    expect(lax).toContain("def math_log(x: _Any, base: _Any = ..., /) -> _Any: ...");
    expect(lax).toContain("def draw_data(value1: _Any, /, *values: _Any) -> _Any: ...");
  });

  test("a function that never returns still does not", () => {
    expect(lax).toContain("def error(*object: _Any) -> _NoReturn: ...");
  });

  test("a function with overloads has one signature", () => {
    expect(lax.match(/^def tail\(/gm)).toHaveLength(1);
    expect(lax).not.toContain("@_overload");
  });

  test("it declares the same functions as the prelude, and keeps the types for annotations", () => {
    const names = (text: string) => [...text.matchAll(/^def (\w+)/gm)].map(m => m[1]);
    expect(new Set(names(lax))).toEqual(new Set(names(prelude)));
    expect(lax).toContain("type LList[X] = Pair[X, LList[X]] | None");
    expect(lax).toContain("class Pair(");
  });
});

describe("hasTypeAnnotations", () => {
  const annotated = (source: string) => hasTypeAnnotations(parse(source + "\n"));

  test.each([
    ["a parameter", "def f(x: int):\n    return x"],
    ["a result", "def f(x) -> int:\n    return x"],
    ["a variable", "x: int = 1"],
    ["one function among others", "def g(y):\n    return y\ndef f(x: int):\n    return x"],
  ])("%s", (_, source) => expect(annotated(source)).toBe(true));

  test.each([
    ["a lambda", "f = lambda x: x + 1"],
    ["a dictionary and a slice", "d = {1: 2}\ns = [1, 2, 3][0:1]"],
    ["a program with a conditional", "x = 1\nif x:\n    y = 2\nelse:\n    y = 3"],
  ])("not %s", (_, source) => expect(annotated(source)).toBe(false));
});

describe("the type check of Full Python", () => {
  let checker: FullPythonChecker;
  let files: Record<"strict" | "lax", string>;
  beforeAll(async () => {
    files = {
      strict: await ensureFullPythonChecker("strict"),
      lax: await ensureFullPythonChecker("lax"),
    };
    checker = new FullPythonChecker(mode => Promise.resolve(nodeWorkerFactory(files[mode])));
  }, CHECKER_SETUP_TIMEOUT_MS);
  afterAll(() => checker.dispose());

  test("every finding is a warning that says it is one", async () => {
    const found = await checker.check('def f(x: int) -> int:\n    return x\nf("a")\n');
    expect(found).toMatchObject([{ severity: "warning", line: 3, rule: "reportArgumentType" }]);
    expect(found[0].message).toMatch(/^Type warning: /);
  });

  test("an annotated program is checked against the types of the library", async () => {
    const found = await checker.check(
      "def total(xs: LList[int]) -> int:\n    return 0\nn = length(5)\nm = total(llist(1, 2))\n",
    );
    expect(found.map(d => d.line)).toEqual([3]);
  });

  test("a program without annotations is checked for arity and names, not for argument types", async () => {
    const found = await checker.check(
      "a = head(5)\nb = pair(1)\nc = undefined_name\nd = 1 + 'x'\n",
    );
    expect(found.map(d => d.line)).toEqual([2, 3, 4]);
  });

  test("a list that starts as [None] * n can be filled in", async () => {
    const found = await checker.check(
      "def table(n):\n    rows = [None] * n\n    for i in range(n):\n        rows[i] = [i] * n\n    return rows\nprint(table(3))\n",
    );
    expect(found).toEqual([]);
  });

  test("an import that cannot be resolved is not a mistake, and neither is a name defined twice", async () => {
    const found = await checker.check(
      "from rune import show\nfrom some_package import thing\ndef f():\n    return 1\ndef f():\n    return 2\nprint(f())\n",
    );
    expect(found).toEqual([]);
  });

  test("a # type: ignore comment silences a finding", async () => {
    const found = await checker.check('x: int = "a"  # type: ignore\ny: int = "b"\n');
    expect(found.map(d => d.line)).toEqual([2]);
  });

  test("hints are not shown", async () => {
    const found = await checker.check("import os\ndef f(unused):\n    return 1\n");
    expect(found).toEqual([]);
  });

  test("a program that does not parse has no warnings: running it reports the error", async () => {
    expect(await checker.check("def f(:\n")).toEqual([]);
  });

  test("a from-import after other statements is checked, as CPython accepts it", async () => {
    const found = await checker.check(
      "import math\nx: int = 1\nfrom math import sqrt\ny: int = sqrt(4)\nz: int = 'a'\n",
    );
    expect(found.map(d => [d.line, d.rule])).toEqual([
      [4, "reportAssignmentType"],
      [5, "reportAssignmentType"],
    ]);
  });

  describe("the modules of Source Academy", () => {
    test("an annotated program is checked against the declared types of a module", async () => {
      const found = await checker.check(
        "from rune import heart, show\nok: int = 1\nbad: int = heart\nshow(heart)\nshow(5)\n",
      );
      expect(found.map(d => [d.line, d.rule])).toEqual([
        [3, "reportAssignmentType"],
        [5, "reportArgumentType"],
      ]);
    });

    test("`import rune` is known too", async () => {
      const found = await checker.check("import rune\nok: int = 1\nrune.show(5)\n");
      expect(found.map(d => [d.line, d.rule])).toEqual([[3, "reportArgumentType"]]);
    });

    test("a program without annotations is not given the types of a module", async () => {
      expect(await checker.check("from rune import show\nshow(5)\n")).toEqual([]);
    });

    test("a module without a description stays unchecked, and is no warning", async () => {
      const found = await checker.check(
        "from plotly import draw\nok: int = 1\ndraw(5, 6, 7)\nbad: int = 'a'\n",
      );
      expect(found.map(d => d.line)).toEqual([4]);
    });

    test("the stub of every description that py-slang carries checks without an error", async () => {
      const strict = await ensureFullPythonChecker("strict");
      const client = await PyrightClient.start(nodeWorkerFactory(strict));
      try {
        for (const description of temporaryModuleDescriptions()) {
          const found = await client.check(`${description.module}.pyi`, toStub(description));
          expect({
            module: description.module,
            errors: found.filter(d => d.severity === 1),
          }).toEqual({
            module: description.module,
            errors: [],
          });
        }
      } finally {
        client.dispose();
      }
    });

    test("a module whose stub does not check stays unchecked: its names have no type, and are no warning", async () => {
      // Two parameters with one name make a stub that the mapper writes and pyright rejects.
      const broken: ModuleDescription = {
        version: 1,
        module: "odd",
        opaqueTypes: [],
        functions: [
          {
            name: "make",
            params: [
              { name: "a", type: "number" },
              { name: "a", type: "number" },
            ],
            returns: "void",
          },
        ],
        constants: [],
      };
      const odd = new FullPythonChecker(
        mode => Promise.resolve(nodeWorkerFactory(files[mode])),
        module => (module === "odd" ? broken : undefined),
      );
      const found = await odd.check(
        "from odd import make, other\nok: int = 1\nmake(1, 2, 3)\nother()\nbad: int = 'a'\n",
      );
      expect(found.map(d => d.line)).toEqual([5]);
      const attribute = await odd.check(
        "import odd\nok: int = 1\nodd.anything(1, 2)\nbad: int = 'a'\n",
      );
      expect(attribute.map(d => d.line)).toEqual([4]);
      odd.dispose();
    });

    test("a description of another module is not used", async () => {
      const wrong = new FullPythonChecker(
        mode => Promise.resolve(nodeWorkerFactory(files[mode])),
        module =>
          module === "sound"
            ? temporaryModuleDescriptions().find(d => d.module === "rune")
            : undefined,
      );
      expect(await wrong.check("from sound import show\nok: int = 1\nshow(5)\n")).toEqual([]);
      wrong.dispose();
    });
  });
});

describe("the checker of an evaluator", () => {
  test("gives no warnings when the checker cannot be started, and starts it again next time", async () => {
    let starts = 0;
    const lazy = new LazyFullChecker(() => {
      starts++;
      return new FullPythonChecker(() => Promise.reject(new Error("no network")));
    });
    expect(await lazy.warnings("x: int = 'a'\n")).toEqual([]);
    expect(await lazy.warnings("x: int = 'a'\n")).toEqual([]);
    expect(starts).toBe(2);
  });

  describe("chunks of a session", () => {
    let lazy: LazyFullChecker;
    let files: Record<"strict" | "lax", string>;
    beforeAll(async () => {
      files = {
        strict: await ensureFullPythonChecker("strict"),
        lax: await ensureFullPythonChecker("lax"),
      };
      lazy = new LazyFullChecker(
        () => new FullPythonChecker(mode => Promise.resolve(nodeWorkerFactory(files[mode]))),
      );
    }, CHECKER_SETUP_TIMEOUT_MS);
    afterAll(() => lazy.dispose());

    test("a chunk uses the names of the earlier ones, and its warnings are lines of the chunk", async () => {
      expect(await lazy.chunkWarnings("def f(x: int) -> int:\n    return x\n")).toEqual([]);
      const found = await lazy.chunkWarnings("y = 1\nf('a')\n");
      expect(found).toMatchObject([{ line: 2, rule: "reportArgumentType" }]);
    });

    test("a chunk that ends the program does not make the next ones unreachable", async () => {
      expect(await lazy.chunkWarnings("raise ValueError('stop')\n")).toEqual([]);
      const found = await lazy.chunkWarnings("z: int = 'bad'\n");
      expect(found).toMatchObject([{ line: 1, rule: "reportAssignmentType" }]);
    });

    test("a session that starts without annotations and then has some keeps the earlier names", async () => {
      const fresh = new LazyFullChecker(
        () => new FullPythonChecker(mode => Promise.resolve(nodeWorkerFactory(files[mode]))),
      );
      expect(await fresh.chunkWarnings("def double(n):\n    return n * 2\n")).toEqual([]);
      const found = await fresh.chunkWarnings("w: str = double(2)\nq = undefined_name\n");
      expect(found.map(d => d.line)).toEqual([1, 2]);
      fresh.dispose();
    });

    test("a checker that is started again is given the session", async () => {
      let starts = 0;
      const again = new LazyFullChecker(() => {
        starts++;
        return new FullPythonChecker(mode => Promise.resolve(nodeWorkerFactory(files[mode])));
      });
      await again.chunkWarnings("val = 1\n");
      again.dispose();
      expect(await again.chunkWarnings("print(val)\n")).toEqual([]);
      expect(starts).toBe(2);
      again.dispose();
    });

    test("the names that any statement binds are known to the next chunks", async () => {
      const session = new LazyFullChecker(
        () => new FullPythonChecker(mode => Promise.resolve(nodeWorkerFactory(files[mode]))),
      );
      expect(await session.chunkWarnings("import math\n")).toEqual([]);
      expect(await session.chunkWarnings("class Box:\n    size = 3\n")).toEqual([]);
      expect(await session.chunkWarnings("a, b = 1, 2\n")).toEqual([]);
      expect(
        await session.chunkWarnings("try:\n    t = 1\nexcept ValueError:\n    t = 2\n"),
      ).toEqual([]);
      expect(
        await session.chunkWarnings("print(math.sqrt(4), Box.size, a + b, t)\nprint(missing)\n"),
      ).toMatchObject([{ line: 2, rule: "reportUndefinedVariable" }]);
      session.dispose();
    });

    test("names with an underscore, and names that __all__ leaves out, stay known", async () => {
      const session = new LazyFullChecker(
        () => new FullPythonChecker(mode => Promise.resolve(nodeWorkerFactory(files[mode]))),
      );
      expect(await session.chunkWarnings("_hidden = 1\nshown = 2\n")).toEqual([]);
      expect(await session.chunkWarnings("__all__ = ['shown']\nother = 3\n")).toEqual([]);
      expect(
        await session.chunkWarnings("print(_hidden, shown, other)\nprint(nope)\n"),
      ).toMatchObject([{ line: 2, rule: "reportUndefinedVariable" }]);
      session.dispose();
    });

    test("a module that an earlier chunk imported is typed in the next ones", async () => {
      const session = new LazyFullChecker(
        () => new FullPythonChecker(mode => Promise.resolve(nodeWorkerFactory(files[mode]))),
      );
      expect(await session.chunkWarnings("from rune import heart\nbase: int = 1\n")).toEqual([]);
      expect(await session.chunkWarnings("other: int = heart\n")).toMatchObject([
        { line: 1, rule: "reportAssignmentType" },
      ]);
      session.dispose();
    });

    test("a chunk that starts with a __future__ import is checked as written", async () => {
      const session = new LazyFullChecker(
        () => new FullPythonChecker(mode => Promise.resolve(nodeWorkerFactory(files[mode]))),
      );
      expect(await session.chunkWarnings("seed = 1\n")).toEqual([]);
      const found = await session.chunkWarnings(
        'from __future__ import annotations\nv: int = "a"\nprint(seed)\n',
      );
      expect(found).toMatchObject([{ line: 2, rule: "reportAssignmentType" }]);
      session.dispose();
    });

    test("a function that is defined again in a later chunk is not a mistake", async () => {
      const session = new LazyFullChecker(
        () => new FullPythonChecker(mode => Promise.resolve(nodeWorkerFactory(files[mode]))),
      );
      expect(await session.chunkWarnings("def add(x):\n    return x\n")).toEqual([]);
      expect(await session.chunkWarnings("def add(x, y):\n    return x + y\n")).toEqual([]);
      expect(await session.chunkWarnings("print(add(1, 2))\nadd(1)\n")).toMatchObject([
        { line: 2, rule: "reportCallIssue" },
      ]);
      session.dispose();
    });

    test("a variable that was declared with a type keeps it in the next chunks", async () => {
      const session = new LazyFullChecker(
        () => new FullPythonChecker(mode => Promise.resolve(nodeWorkerFactory(files[mode]))),
      );
      expect(await session.chunkWarnings("count: int = 0\n")).toEqual([]);
      expect(await session.chunkWarnings('count = "many"\n')).toMatchObject([
        { line: 1, rule: "reportAssignmentType" },
      ]);
      expect(await session.chunkWarnings("def count():\n    return 1\n")).toEqual([]);
      session.dispose();
    });

    test("a chunk that does not parse has no warnings and does not stop the later ones", async () => {
      expect(await lazy.chunkWarnings("def g(:\n")).toEqual([]);
      const found = await lazy.chunkWarnings("f(1, 2)\n");
      expect(found).toMatchObject([{ line: 1, rule: "reportCallIssue" }]);
    });
  });
});
