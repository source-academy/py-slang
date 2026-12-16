import { compileToWasmAndRun } from "../../engines/wasm";

describe("WASM global declarations", () => {
  test.each([
    ["reads a declared global", "x = 1\ndef f():\n    global x\n    return x\nf()\n", "1"],
    ["assigns an existing global", "x = 1\ndef f():\n    global x\n    x = 2\nf()\nx\n", "2"],
    [
      "updates a global from its current value",
      "x = 1\ndef f():\n    global x\n    x = x + 2\nf()\nx\n",
      "3",
    ],
    [
      "bypasses an enclosing local",
      "x = 1\ndef outer():\n    x = 10\n    def inner():\n        global x\n        x = 2\n    inner()\n    return x\nouter() + x\n",
      "12",
    ],
    [
      "creates a global first assigned in a function",
      "def f():\n    global x\n    x = 2\nf()\nx\n",
      "2",
    ],
    [
      "creates a global in a nested function",
      "def outer():\n    def inner():\n        global x\n        x = 2\n    inner()\nouter()\nx\n",
      "2",
    ],
    [
      "scans declarations in an unexecuted branch",
      "x = 1\ndef f():\n    if False:\n        global x\n    x = 2\nf()\nx\n",
      "2",
    ],
    [
      "scans declarations in an else block",
      "x = 1\ndef f():\n    if False:\n        pass\n    else:\n        global x\n    x = 2\nf()\nx\n",
      "2",
    ],
    [
      "scans declarations in a while block",
      "x = 1\ndef f():\n    while False:\n        global x\n    x = 2\nf()\nx\n",
      "2",
    ],
    [
      "scans declarations in a for block",
      "x = 1\ndef f():\n    for i in range(0):\n        global x\n    x = 2\nf()\nx\n",
      "2",
    ],
    [
      "binds a global for-loop target",
      "x = 1\ndef f():\n    global x\n    for x in range(4):\n        pass\nf()\nx\n",
      "3",
    ],
    [
      "binds a global function definition",
      "def f():\n    global g\n    def g():\n        return 7\nf()\ng()\n",
      "7",
    ],
    [
      "keeps neighboring local slot indices stable",
      "x = 1\ndef f(a):\n    global x\n    before = a + 1\n    x = 2\n    after = before + 1\n    return before + after\nf(3) + x\n",
      "11",
    ],
    [
      "does not apply a child declaration to its parent",
      "x = 1\ndef outer():\n    x = 10\n    def inner():\n        global x\n        x = 2\n    inner()\n    return x\nouter()\n",
      "10",
    ],
    [
      "inherits an enclosing global declaration through a closure",
      "x = 1\ndef outer():\n    x = 10\n    def middle():\n        global x\n        def inner():\n            return x\n        return inner\n    return middle()\nf = outer()\nf()\n",
      "1",
    ],
    [
      "allows a child local to shadow an enclosing global declaration",
      "x = 1\ndef outer():\n    global x\n    def inner():\n        x = 3\n        return x\n    return inner()\nouter() + x\n",
      "4",
    ],
    [
      "allows a lambda parameter to shadow an enclosing global declaration",
      "x = 1\ndef outer():\n    global x\n    f = lambda x: x + 1\n    return f(3)\nouter() + x\n",
      "5",
    ],
    [
      "resolves a lambda capture through an enclosing global declaration",
      "x = 1\ndef outer():\n    x = 10\n    def middle():\n        global x\n        return lambda: x\n    return middle()\nf = outer()\nf()\n",
      "1",
    ],
    [
      "accepts repeated global declarations",
      "x = 1\ndef f():\n    global x\n    global x\n    x = 2\nf()\nx\n",
      "2",
    ],
    ["accepts a module-level declaration", "global x\nx = 2\nx\n", "2"],
  ])("%s", async (_name, code, expected) => {
    const result = await compileToWasmAndRun(code, true);
    expect(result.errors).toEqual([]);
    expect(result.renderedResult).toBe(expected);
  });
});
