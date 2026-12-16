import { compileToWasmAndRun } from "../../engines/wasm";
import { WASM_GROUPS } from "../../engines/wasm/groups";

async function run(code: string, chapter: 3 | 4 = 3) {
  return compileToWasmAndRun(code, false, { chapter, groups: WASM_GROUPS[chapter] });
}

describe("global statement", () => {
  it("assigns to the module-level variable", async () => {
    const { prints, errors } = await run(
      "x = 1\ndef f():\n    global x\n    x = 2\nf()\nprint(x)\n",
    );
    expect(errors).toEqual([]);
    expect(prints).toEqual(["2"]);
  });

  it("reads and updates a counter across calls", async () => {
    const { prints, errors } = await run(
      "n = 0\ndef inc():\n    global n\n    n = n + 1\n    return n\ninc()\ninc()\nprint(inc())\n",
    );
    expect(errors).toEqual([]);
    expect(prints).toEqual(["3"]);
  });

  it("creates a global that was never assigned at module level", async () => {
    const { prints, errors } = await run("def f():\n    global y\n    y = 7\nf()\nprint(y)\n");
    expect(errors).toEqual([]);
    expect(prints).toEqual(["7"]);
  });

  it("skips an enclosing function's variable of the same name", async () => {
    const { prints, errors } = await run(
      "x = 1\ndef outer():\n    x = 10\n    def inner():\n        global x\n        x = 5\n    inner()\n    return x\nprint(outer())\nprint(x)\n",
    );
    expect(errors).toEqual([]);
    expect(prints).toEqual(["10", "5"]);
  });

  it("works from inside a loop and a nested if", async () => {
    const { prints, errors } = await run(
      "t = 0\ndef f():\n    global t\n    for i in range(4):\n        if i > 0:\n            t = t + i\nf()\nprint(t)\n",
    );
    expect(errors).toEqual([]);
    expect(prints).toEqual(["6"]);
  });

  it("a module-level global statement has no effect", async () => {
    const { prints, errors } = await run("global z\nz = 3\nprint(z)\n");
    expect(errors).toEqual([]);
    expect(prints).toEqual(["3"]);
  });
});

describe("global statement: a name that was never assigned", () => {
  it("is a NameError to read, not an unassigned local", async () => {
    const { errors } = await run("def f():\n    global y\n    return y\nprint(f())\n");
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/NameError/);
  });

  it("can be read once it has been assigned", async () => {
    const { prints, errors } = await run(
      "def get():\n    global y\n    return y\ndef put():\n    global y\n    y = 4\nput()\nprint(get())\n",
    );
    expect(errors).toEqual([]);
    expect(prints).toEqual(["4"]);
  });
});

describe("a name that only another function declares global", () => {
  it("is a NameError to read at module level before it is assigned", async () => {
    const { errors } = await run("def setter():\n    global y\n    y = 1\nprint(y)\n");
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/NameError/);
  });

  it("is a NameError to read in a function that runs before the setter", async () => {
    const { errors } = await run(
      "def setter():\n    global y\n    y = 1\ndef reader():\n    return y\nprint(reader())\n",
    );
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/NameError/);
  });
});
