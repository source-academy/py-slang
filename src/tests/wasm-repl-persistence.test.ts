import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { PyWasmEvaluator4 } from "../conductor/PyWasmEvaluator";

function makeSession() {
  const outputs: string[] = [];
  const errors: string[] = [];
  const conductor = {
    sendResult: () => undefined,
    sendError: (e: unknown) => errors.push(String((e as Error)?.message ?? e)),
    sendOutput: (m: string) => outputs.push(m),
    registerPlugin: () => undefined,
    hostLoadPlugin: () => Promise.resolve(),
  } as unknown as IRunnerPlugin;
  const evaluator = new PyWasmEvaluator4(conductor);
  const run = async (chunk: string): Promise<string[]> => {
    outputs.length = 0;
    errors.length = 0;
    await evaluator.evaluateChunk(chunk);
    return [...outputs];
  };
  return { run, errors, evaluator, outputs };
}

describe("WASM REPL persistence", () => {
  test("a variable survives into the next chunk", async () => {
    const { run, errors } = makeSession();
    await run("x = 41");
    expect(await run("print(x + 1)")).toEqual(["42"]);
    expect(errors).toEqual([]);
  });

  test("a function defined in one chunk is callable in the next", async () => {
    const { run, errors } = makeSession();
    await run("def f(n):\n    return n * 2\n");
    expect(await run("print(f(21))")).toEqual(["42"]);
    expect(errors).toEqual([]);
  });

  test("an earlier function sees a later redefinition of a global it uses", async () => {
    const { run } = makeSession();
    await run("k = 1\ndef g():\n    return k\n");
    await run("k = 5");
    expect(await run("print(g())")).toEqual(["5"]);
  });

  test("closures and lists persist", async () => {
    const { run } = makeSession();
    await run("def make(n):\n    def add(m):\n        return n + m\n    return add\n");
    await run("add3 = make(3)");
    await run("xs = [1, 2, 3]");
    expect(await run("print(add3(4))")).toEqual(["7"]);
    expect(await run("print(xs[1])")).toEqual(["2"]);
  });

  test("strings from different chunks coexist", async () => {
    const { run } = makeSession();
    await run('s = "hello"');
    await run('t = "world"');
    expect(await run('print(s + " " + t)')).toEqual(["hello world"]);
  });

  test("an error in a chunk leaves earlier state intact", async () => {
    const { run, errors } = makeSession();
    await run("x = 10");
    await run("1 / 0");
    expect(errors.length).toBeGreaterThan(0);
    expect(await run("print(x)")).toEqual(["10"]);
  });

  test("state survives garbage collection across chunks", async () => {
    const { run, errors } = makeSession();
    await run("keep = [1, 2, 3]");
    await run(
      "def churn(n):\n    i = 0\n    while i < n:\n        tmp = [i, i, i]\n        i = i + 1\n    return i\n",
    );
    await run("churn(20000)");
    expect(errors).toEqual([]);
    expect(await run("print(keep[2])")).toEqual(["3"]);
  });

  test("builtins from the prelude remain available", async () => {
    const { run, errors } = makeSession();
    await run("x = 1");
    expect(await run("print(abs(-3))")).toEqual(["3"]);
    expect(errors).toEqual([]);
  });

  test("an earlier function calls a closure from a later chunk", async () => {
    const { run, errors } = makeSession();
    await run("k = lambda: 1\ndef h():\n    return k()\n");
    await run("def k2():\n    return 9\n");
    await run("k = k2");
    expect(await run("print(h())")).toEqual(["9"]);
    expect(errors).toEqual([]);
  });

  test("functions from many chunks call each other", async () => {
    const { run, errors } = makeSession();
    await run("def a(n):\n    return n + 1\n");
    await run("def b(n):\n    return a(n) * 2\n");
    await run("def c(n):\n    return b(a(n))\n");
    expect(await run("print(c(1))")).toEqual(["6"]);
    expect(errors).toEqual([]);
  });

  test("print inside an earlier function goes to the current chunk's output", async () => {
    const { run } = makeSession();
    await run('def say():\n    print("hi")\n');
    expect(await run("say()")).toEqual(["hi"]);
  });

  test("bridged builtins first used in a later chunk work", async () => {
    const { run, errors } = makeSession();
    await run("x = 1");
    expect(await run("print(math_sqrt(16))")).toEqual(["4.0"]);
    expect(await run("print(math_sqrt(25))")).toEqual(["5.0"]);
    expect(errors).toEqual([]);
  });

  test("a chunk that fails to compile leaves the session usable", async () => {
    const { run, errors } = makeSession();
    await run("x = 5");
    await run("y = undefined_name");
    expect(errors.length).toBeGreaterThan(0);
    expect(await run("print(x)")).toEqual(["5"]);
  });

  test("evaluateFile starts a fresh session that the REPL then continues", async () => {
    const { run, evaluator, errors } = makeSession();
    await run("old = 1");
    await evaluator.evaluateFile("main.py", "fresh = 2\ndef f():\n    return fresh + 1\n");
    expect(await run("print(f())")).toEqual(["3"]);
    expect(errors).toEqual([]);
    await run("old");
    expect(errors.length).toBeGreaterThan(0);
  });

  test("printing a string or list leaves later global reads intact", async () => {
    const { run, errors } = makeSession();
    expect(await run('g = 5\nprint("a")\nprint([1, 2])\ng')).toEqual(["a", "[1, 2]"]);
    expect(errors).toEqual([]);
  });

  test("a file that prints a string before its last statement runs", async () => {
    const { evaluator, outputs, errors } = makeSession();
    await evaluator.evaluateFile("main.py", 'print("hi")\nprint(2)\n');
    expect(errors).toEqual([]);
    expect(outputs).toEqual(["hi", "2"]);
  });

  test("an error deep inside a call leaves the global frame intact", async () => {
    const { run, errors } = makeSession();
    await run("x = 10\ndef boom(n):\n    return 1 / n\ndef outer():\n    return boom(0)\n");
    await run("outer()");
    expect(errors.length).toBeGreaterThan(0);
    expect(await run("print(x)")).toEqual(["10"]);
    expect(await run("print(boom(2))")).toEqual(["0.5"]);
  });

  test("calling an early function after many later chunks", async () => {
    const { run, errors } = makeSession();
    await run("def early(n):\n    return n + 1\n");
    for (let i = 0; i < 30; i++) await run(`v${i} = ${i}`);
    for (let i = 0; i < 20; i++) await run(`def g${i}():\n    return early(${i})\n`);
    expect(await run("print(early(1))")).toEqual(["2"]);
    expect(await run("print(g19())")).toEqual(["20"]);
    expect(errors).toEqual([]);
  }, 60000);
});

describe("WASM REPL global declarations", () => {
  test("updates a global from an earlier chunk", async () => {
    const { run, errors } = makeSession();
    await run("x = 1");
    await run("def f():\n    global x\n    x = x + 2\n");
    expect(errors).toEqual([]);
    await run("f()");
    expect(errors).toEqual([]);
    expect(await run("print(x)")).toEqual(["3"]);
    expect(errors).toEqual([]);
  });

  test("persists a global introduced inside a function", async () => {
    const { run, errors } = makeSession();
    await run("def f():\n    global later\n    later = 9\n");
    expect(errors).toEqual([]);
    await run("f()");
    expect(errors).toEqual([]);
    expect(await run("print(later)")).toEqual(["9"]);
    expect(errors).toEqual([]);
    await run("later = 12");
    await run("f()");
    expect(await run("print(later)")).toEqual(["9"]);
    expect(errors).toEqual([]);
  });
});

test("an unbound global read reports NameError and leaves the REPL usable", async () => {
  const { run, errors } = makeSession();
  await run("def reader():\n    global fresh\n    return fresh\n");
  expect(errors).toEqual([]);
  await run("reader()");
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatch(/^NameError:/);
  await run("fresh = 9");
  expect(errors).toEqual([]);
  expect(await run("print(reader())")).toEqual(["9"]);
  expect(errors).toEqual([]);
});
