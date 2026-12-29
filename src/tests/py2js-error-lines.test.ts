import { Py2JsSession } from "../engines/py2js";

async function lineOfError(...chunks: string[]): Promise<number | undefined> {
  const session = new Py2JsSession(3);
  try {
    for (const chunk of chunks) await session.runChunk(chunk);
  } catch (error) {
    return (error as { line?: number }).line;
  }
  throw new Error("no error was raised");
}

test.each([
  ["a type error", 'x = 1\ny = x + "a"\n', 2],
  ["a division by zero", "x = 1\n\ny = x / 0\n", 3],
  ["an error inside a function", 'def f():\n    z = 1\n    return z + "a"\n\nf()\n', 3],
  ["an error after a nested call", 'def g():\n    return 1\n\nx = g() + "a"\n', 4],
  ["an error in a branch of elif", "x = 2\nif x == 1:\n    pass\nelif x / 0:\n    pass\n", 4],
  ["an error in a builtin", "x = 1\nabs(None)\n", 2],
  ["an error in a predefined function", "x = 1\nmap(1, llist(1, 2))\n", 2],
  ["an unassigned local", "def f():\n    y = x\n    x = 1\n\nf()\n", 2],
  ["a chunk that reads input", 'def f():\n    return input\n\nx = 1 + "a"\n', 4],
  [
    "an error after a string that holds line separators",
    's = "a\\u2028b\\u2029c"\nx = 1\ny = x + s\n',
    3,
  ],
])("%s is at its line", async (_name, program, line) => {
  expect(await lineOfError(program)).toBe(line);
});

test("a function of an earlier chunk keeps the line of that chunk", async () => {
  expect(await lineOfError('def f():\n    return 1 + "a"\n', "x = 1\n\n\nf()\n")).toBe(2);
});

test("a callback that the host calls has its line", async () => {
  const session = new Py2JsSession(3);
  await session.runChunk('def create():\n    x = 1\n    y = x + "a"\n    return None\n');
  const create = session.rt.globals.create;
  let caught: { line?: number } | undefined;
  try {
    session.rt.call(create, []);
  } catch (error) {
    caught = error as { line?: number };
  }
  expect(caught?.line).toBe(3);
});
