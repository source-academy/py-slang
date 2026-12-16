// input() on the WASM engine: it waits for the host through JSPI, after flushing what the program
// has printed, and returns the answer as a string.
import { GenericDataHandler } from "../conductor/GenericDataHandler";
import { compileToWasmAndRun } from "../engines/wasm";
import { WASM_GROUPS } from "../engines/wasm/groups";
import { getJspi } from "../engines/wasm/moduleInterop";
import { WasmSession } from "../engines/wasm/session";

const jspi = getJspi() ? it : it.skip;

function ask(answers: string[]) {
  const prompts: (string | undefined)[] = [];
  const events: string[] = [];
  return {
    prompts,
    events,
    requestInput: (prompt?: string) => {
      prompts.push(prompt);
      events.push(`ask:${prompt}`);
      return Promise.resolve(answers.shift() ?? "");
    },
    flushOutput: (prints: string[]) => events.push(...prints.map(p => `out:${p}`)),
  };
}

jspi("returns the answer as a string, after flushing output and the prompt", async () => {
  const host = ask(["Ada", "36"]);
  const { prints, errors } = await compileToWasmAndRun(
    "print('start')\nname = input('name? ')\nage = input()\nprint(name + '!')\nprint(age)\n",
    false,
    { chapter: 1, groups: WASM_GROUPS[1], ...host },
  );
  expect(errors).toEqual([]);
  expect(host.prompts).toEqual(["name? ", undefined]);
  expect(host.events).toEqual(["out:start", "out:name? ", "ask:name? ", "ask:undefined"]);
  expect(prints).toEqual(["Ada!", "36"]);
});

jspi("works inside a function and a loop, with a number as the prompt", async () => {
  const host = ask(["a", "b", "c"]);
  const { prints, errors } = await compileToWasmAndRun(
    "def read(n):\n    return input(n)\ni = 0\nwhile i < 3:\n    print(read(i))\n    i = i + 1\n",
    false,
    { chapter: 3, groups: WASM_GROUPS[3], ...host },
  );
  expect(errors).toEqual([]);
  expect(host.prompts).toEqual(["0", "1", "2"]);
  expect(host.events).toEqual([
    "out:0",
    "ask:0",
    "out:a",
    "out:1",
    "ask:1",
    "out:b",
    "out:2",
    "ask:2",
  ]);
  expect(prints).toEqual(["c"]);
});

jspi("keeps structures alive across the wait", async () => {
  const host = ask(["x"]);
  const { prints, errors } = await compileToWasmAndRun(
    "xs = llist(1, 2, 3)\nanswer = input()\nprint(xs)\nprint(answer)\n",
    false,
    { chapter: 2, groups: WASM_GROUPS[2], ...host },
  );
  expect(errors).toEqual([]);
  expect(prints).toEqual(["[1, [2, [3, None]]]", "x"]);
});

jspi("more than one argument is a TypeError", async () => {
  const { errors } = await compileToWasmAndRun("input('a', 'b')\n", false, {
    chapter: 1,
    groups: WASM_GROUPS[1],
    ...ask([]),
  });
  expect(errors[0].message).toBe("TypeError: input() takes at most 1 argument (2 given)");
});

test("without an input source, input() says so", async () => {
  const { errors } = await compileToWasmAndRun("input()\n", false, {
    chapter: 1,
    groups: WASM_GROUPS[1],
  });
  expect(errors[0].message).toBe(
    "RuntimeError: input() is not supported in this context (no input source configured)",
  );
});

jspi("a REPL session answers input() in every chunk", async () => {
  const host = ask(["one", "two"]);
  const session = new WasmSession(2, WASM_GROUPS[2], {
    dh: new GenericDataHandler(2),
    onCallLocation: () => undefined,
    setSource: () => undefined,
    ...host,
  });
  const first = await session.runChunk("a = input('1> ')\n", true, undefined);
  const second = await session.runChunk("print(a + input('2> '))\n", true, undefined);
  expect(first.errors).toEqual([]);
  expect(second.errors).toEqual([]);
  expect(second.prints).toEqual(["onetwo"]);
  expect(host.prompts).toEqual(["1> ", "2> "]);
});

(getJspi() ? it.skip : it)("without JSPI, input() says it needs it", async () => {
  const { errors } = await compileToWasmAndRun("input()\n", false, {
    chapter: 1,
    groups: WASM_GROUPS[1],
    ...ask([]),
  });
  expect(errors[0].message).toBe(
    "RuntimeError: input() requires JS Promise Integration (JSPI), which this runtime does not support",
  );
});

jspi("without a flush hook, earlier output and the prompt stay in the result", async () => {
  const { prints, errors } = await compileToWasmAndRun(
    "print('before')\ninput('p? ')\nprint('after')\n",
    false,
    { chapter: 1, groups: WASM_GROUPS[1], requestInput: () => Promise.resolve("x") },
  );
  expect(errors).toEqual([]);
  expect(prints).toEqual(["before", "p? ", "after"]);
});
