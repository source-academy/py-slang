import { compileToWasmAndRun } from "../engines/wasm";
import { WasmSession } from "../engines/wasm/session";
import { toRunError } from "../engines/wasm/types";

const DEEP = [
  "def f(n):\n    return 0 if n == 0 else 1 + f(n - 1)\nprint(f(900))\n",
  // Several operands pending in each frame.
  "def f(n, a, b):\n    return 0 if n == 0 else a + (b + (n - n + f(n - 1, a, b)))\nprint(f(900, 0, 1))\n",
];
const ENDLESS = "def f(n):\n    return f(n) + 1\nf(1)\n";
const RECURSION_ERROR = "RecursionError: the evaluation has exceeded the maximum recursion depth";

const newSession = () =>
  new WasmSession(3, [], {
    dh: {} as never,
    onCallLocation: () => {},
    setSource: () => {},
  });

describe("WASM recursion depth", () => {
  test.each(DEEP)("a run reaches a depth of 900: %s", async code => {
    const { errors, prints } = await compileToWasmAndRun(code, false, { chapter: 3 });
    expect(errors).toEqual([]);
    expect(prints).toEqual(["900"]);
  });

  test.each(DEEP)("a REPL session reaches a depth of 900: %s", async code => {
    const { errors, prints } = await newSession().runChunk(code, false);
    expect(errors).toEqual([]);
    expect(prints).toEqual(["900"]);
  });

  test("endless recursion is a RecursionError, and the session continues", async () => {
    const session = newSession();
    const { errors } = await session.runChunk(ENDLESS, false);
    expect(errors.map(e => e.message)).toEqual([RECURSION_ERROR]);
    expect((await session.runChunk("print(1)\n", false)).prints).toEqual(["1"]);
  });

  test("a native stack overflow is reported as a RecursionError", () => {
    expect(toRunError(new RangeError("Maximum call stack size exceeded")).message).toBe(
      RECURSION_ERROR,
    );
  });
});
