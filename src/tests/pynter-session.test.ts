import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { PyPvmlPynterEvaluator } from "../conductor/PyPvmlPynterEvaluator";

// Jest stubs .wasm imports, so these tests hand the evaluator the published Pynter itself.
jest.mock("@sourceacademy/pynter-wasm", () => ({
  __esModule: true,
  default: jest.requireActual("../../node_modules/@sourceacademy/pynter-wasm/pynterwasm.js"),
}));
jest.mock("@sourceacademy/pynter-wasm/pynterwasm.wasm", () => ({
  __esModule: true,
  default: (imports: WebAssembly.Imports) =>
    WebAssembly.instantiate(
      jest
        .requireActual<typeof import("fs")>("fs")
        .readFileSync("node_modules/@sourceacademy/pynter-wasm/pynterwasm.wasm"),
      imports,
    ),
}));

/** Returns a function that runs the next chunk of one session, and gives what it printed. */
function startSession() {
  const log: string[] = [];
  const conductor = {
    sendResult: () => undefined,
    sendError: (e: Error) => log.push(e.message),
    sendOutput: (m: string) => log.push(m),
    registerPlugin: () => undefined,
    hostLoadPlugin: () => Promise.resolve(),
  } as unknown as IRunnerPlugin;
  const evaluator = new PyPvmlPynterEvaluator(conductor);
  return async (chunk: string) => {
    log.length = 0;
    await evaluator.evaluateChunk(chunk);
    return log.join("").trim();
  };
}

describe("a Pynter session", () => {
  test("a later chunk sees and changes the globals of earlier ones", async () => {
    const run = startSession();

    expect(await run('x = 10\nprint("setup")')).toBe("setup");
    expect(await run("x = x + 1\nprint(x)")).toBe("11");
    expect(await run("print(x)")).toBe("11");
  });

  test("closures, aliases and rebound globals carry over", async () => {
    const run = startSession();
    await run(
      [
        "def make():",
        "    n = 0",
        "    def inc():",
        "        nonlocal n",
        "        n = n + 1",
        "        return n",
        "    return inc",
        "count = make()",
        "xs = [1, 2]",
        "ys = xs",
        "x = 1",
        "def get_x():",
        "    return x",
      ].join("\n"),
    );

    expect(await run("xs[0] = 7\nx = 2\nprint(ys, count(), get_x())")).toBe("[7, 2] 1 2");
    expect(await run("print(count())")).toBe("2");
  });

  test("the session goes on after a fault, with what was assigned before it", async () => {
    const run = startSession();
    await run("x = 1");

    expect(await run('print("once")\nx = 2\n1 // 0\nx = 3')).toMatch(/divide by zero/);
    expect(await run("print(x)")).toBe("2");
    expect(await run("big = [0] * 1000000")).toMatch(/out of memory/);
    expect(await run("print(x)")).toBe("2");
  });

  test("the session goes on after a chunk that does not compile", async () => {
    const run = startSession();
    await run("x = 1");

    expect(await run("y = 2\nnope")).toMatch(/nope/);
    expect(await run("print(x)")).toBe("1");
    expect(await run("print(y)")).toMatch(/not found/i);
  });

  test("the list and stream library is there", async () => {
    const run = startSession();
    await run("xs = llist(1, 2, 3)");

    expect(await run("print_llist(map(lambda x: x * x, xs))")).toBe("llist(1, 4, 9)");
    expect(await run("print(reduce(lambda a, b: a + b, 0, xs), length(xs))")).toBe("6 3");
    expect(await run("p = pair(1, 2)\nset_tail(p, xs)\nprint_llist(p)")).toBe("llist(1, 1, 2, 3)");
    expect(
      await run("s = stream_map(lambda x: x * 10, integers_from(1))\nprint(stream_ref(s, 3))"),
    ).toBe("40");
  });
});
