import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { DataType, type TypedValue } from "@sourceacademy/conductor/types";
import type { ExprNS, StmtNS } from "../ast-types";
import { PyCseEvaluatorBase } from "../conductor/PyCseEvaluator";
import { Context } from "../engines/cse/context";
import { createProgramEnvironment } from "../engines/cse/environment";
import { Scheduler } from "../engines/cse/scheduler";
import type { Value } from "../engines/cse/stash";
import { parse } from "../parser";
import { runCode } from "../runner";
import { CONCURRENT_GROUPS_3 } from "../stdlib/groups";
import type { ModuleDataHandler } from "../modules/dataHandlerTypes";
import { makeEvaluatorTestHarness, resetEvaluatorTestModules } from "./evaluatorTestHarness";

// The programs of SICPy section 3.4.2, as printed.
const SERIALIZER = `
def clear(cell):
    set_head(cell, False)

def make_mutex():
    cell = llist(False)
    def the_mutex(m):
        return ((the_mutex('acquire')  # retry
                     if test_and_set(cell)
                 else True)
                   if m == 'acquire'
                else clear(cell) if m == 'release'
                else error('unknown request -- mutex', m))
    return the_mutex

def make_serializer():
    mutex = make_mutex()
    def serializer(f):
        def serialized_f(*args):
            mutex('acquire')
            val = f(*args)
            mutex('release')
            return val
        return serialized_f
    return serializer

s = make_serializer()
`;

const TEST_AND_SET = `
def test_and_set(cell):
    if head(cell):
        return True
    else:
        set_head(cell, True)
        return False
`;

const assigning = (first: string, second: string) => `
x = 10

def t1():
    global x
    x = ${first}

def t2():
    global x
    x = ${second}
`;

const ACCOUNTS = `
def make_account_and_serializer(balance):
    def withdraw(amount):
        nonlocal balance
        if balance >= amount:
            balance = balance - amount
            return balance
        else:
            return 'Insufficient funds'
    def deposit(amount):
        nonlocal balance
        balance = balance + amount
        return balance
    balance_serializer = make_serializer()
    return lambda m: (withdraw if m == 'withdraw'
                      else deposit if m == 'deposit'
                      else balance if m == 'balance'
                      else balance_serializer if m == 'serializer'
                  else error('unknown request -- make_account', m))

def exchange(account1, account2):
    difference = account1('balance') - account2('balance')
    account1('withdraw')(difference)
    account2('deposit')(difference)

def serialized_exchange(account1, account2):
    serializer1 = account1('serializer')
    serializer2 = account2('serializer')
    serializer1(serializer2(exchange))(account1, account2)

a1 = make_account_and_serializer(300)
a2 = make_account_and_serializer(200)
a3 = make_account_and_serializer(100)
`;

const run = (code: string) => runCode(code, 3, { concurrent: true });
const withSeed = (seed: number, code: string) => run(`set_schedule_seed(${seed})\n${code}`);

async function outcomes(code: string, seeds = 150): Promise<string[]> {
  const found = new Set<string>();
  for (let seed = 0; seed < seeds; seed++) found.add((await withSeed(seed, code)).trim());
  return [...found].sort((a, b) => Number(a) - Number(b));
}

// With the limit of the language, a deadlock takes about 10 seconds to be found.
class ImpatientEvaluator extends PyCseEvaluatorBase {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 3, CONCURRENT_GROUPS_3, undefined, new Scheduler(20_000));
  }
}

async function runImpatiently(chunks: string[]) {
  const outputs: string[] = [];
  const errors: string[] = [];
  const conductor = {
    sendOutput: (output: string) => outputs.push(output),
    sendError: (error: Error) => errors.push(error.message),
    registerPlugin: () => ({ resetRun: () => undefined }),
    hostLoadPlugin: () => Promise.resolve(),
  } as unknown as IRunnerPlugin;
  const evaluator = new ImpatientEvaluator(conductor);
  for (const chunk of chunks) await evaluator.evaluateChunk(chunk);
  return { outputs, errors };
}

describe("the programs of SICPy 3.4 give exactly the outcomes of the book", () => {
  const SHOW = "print(x)\n";

  test.each([
    [
      "unprotected",
      assigning("x * x", "x + 1") + "concurrent_execute(t1, t2)\n",
      ["11", "100", "101", "110", "121"],
    ],
    [
      "both serialized",
      SERIALIZER + assigning("x * x", "x + 1") + "concurrent_execute(s(t1), s(t2))\n",
      ["101", "121"],
    ],
    [
      "exercise 3.39",
      SERIALIZER + assigning("s(lambda: x * x)()", "x + 1") + "concurrent_execute(t1, s(t2))\n",
      ["100", "101", "121"],
    ],
    [
      "exercise 3.40, unprotected",
      assigning("x * x", "x * x * x") + "concurrent_execute(t1, t2)\n",
      ["100", "1000", "10000", "100000", "1000000"],
    ],
    [
      "exercise 3.40, serialized",
      SERIALIZER + assigning("x * x", "x * x * x") + "concurrent_execute(s(t1), s(t2))\n",
      ["1000000"],
    ],
  ])("%s", async (_name, program, expected) => {
    expect(await outcomes(program + SHOW)).toEqual(expected);
  });

  test("exercise 3.46: the test_and_set of the text is not atomic", async () => {
    const program =
      TEST_AND_SET +
      SERIALIZER +
      assigning("x * x", "x + 1") +
      "concurrent_execute(s(t1), s(t2))\n" +
      SHOW;
    expect(await outcomes(program)).toContain("11");
  });

  test("exchanges keep the balances only if they are serialized", async () => {
    const balances = (exchange: string) =>
      outcomes(`${SERIALIZER}${ACCOUNTS}
concurrent_execute(lambda: ${exchange}(a1, a2), lambda: ${exchange}(a1, a3))
b = [a1('balance'), a2('balance'), a3('balance')]
print(min(b[0], b[1], b[2]) == 100 and max(b[0], b[1], b[2]) == 300)
`);
    expect(await balances("serialized_exchange")).toEqual(["True"]);
    expect(await balances("exchange")).toContain("False");
  });

  test("a deadlock is reported, and the session goes on", async () => {
    const exchanges = `
def peter():
    serialized_exchange(a1, a2)

def paul():
    serialized_exchange(a2, a1)
`;
    const runs = [];
    for (let seed = 0; seed < 20; seed++) {
      runs.push(
        await runImpatiently([
          SERIALIZER + ACCOUNTS + exchanges,
          `set_schedule_seed(${seed})\nconcurrent_execute(peter, paul)\nprint("done")`,
          "print('next')",
        ]),
      );
    }
    const deadlocked = runs.filter(({ errors }) => errors.length > 0);
    expect(deadlocked.length).toBeGreaterThan(0);
    for (const { outputs, errors } of deadlocked) {
      expect(errors).toEqual([expect.stringContaining("a deadlock is possible")]);
      expect(outputs.join("")).toContain("next");
      expect(outputs.join("")).not.toContain("done");
    }
  });
});

describe("concurrent_execute", () => {
  test("returns when all threads have finished", async () => {
    const program = `
n = 0
def count():
    global n
    for i in range(20):
        without_interrupts(lambda: add(1))
def add(k):
    global n
    n = n + k
print(concurrent_execute(count, count, count))
print(n)
`;
    expect(await run(program)).toBe("all threads terminated\n60\n");
  });

  test("returns at once without functions, and takes predeclared ones", async () => {
    expect(await run("print(concurrent_execute())\nconcurrent_execute(print, print)\n")).toBe(
      "all threads terminated\n\n\n",
    );
  });

  test("can be nested", async () => {
    const program = `
log = [0, 0, 0]
def put(i):
    log[i] = 1
def both():
    concurrent_execute(lambda: put(0), lambda: put(1))
    return log[0] + log[1]
def outer():
    print(both())
concurrent_execute(outer, lambda: put(2))
print(log)
`;
    for (let seed = 0; seed < 20; seed++) {
      expect(await withSeed(seed, program)).toBe("2\n[1, 1, 1]\n");
    }
  });

  test("a predeclared function that calls a function can be interrupted", async () => {
    const program = `
log = None
def put(v):
    global log
    log = pair(v, log)
def thread(v):
    return lambda: for_each(lambda _: without_interrupts(lambda: put(v)), enum_llist(1, 10))
concurrent_execute(thread(0), thread(1))
def switches(xs):
    return (0 if is_none(tail(xs))
            else (0 if head(xs) == head(tail(xs)) else 1) + switches(tail(xs)))
print(length(log) == 20 and switches(log) > 1)
`;
    expect(await outcomes(program, 10)).toEqual(["True"]);
  });

  test("an error in a thread ends the run", async () => {
    const program = `
def fail():
    return 1 / 0
concurrent_execute(fail, lambda: 1)
print("not reached")
`;
    await expect(run(program)).rejects.toMatchObject({
      message: expect.stringContaining("division by zero") as unknown,
      output: "",
    });
  });

  test("the globals are still known after an error in a thread", async () => {
    const { outputs, errors } = await runImpatiently([
      "x = 10\ndef fail():\n    return 1 / 0",
      "concurrent_execute(fail, fail)",
      "print(x)",
    ]);
    expect(errors).toEqual([expect.stringContaining("division by zero")]);
    expect(outputs).toEqual(["10"]);
  });

  test.each([
    ["concurrent_execute(1)", "TypeError"],
    ["concurrent_execute(lambda x: x)", "takes exactly 1 argument (0 given)"],
    [
      "without_interrupts(lambda: concurrent_execute(lambda: 1))",
      "concurrent_execute cannot be used inside without_interrupts",
    ],
  ])("%s is an error", async (program, message) => {
    await expect(run(program)).rejects.toThrow(message);
  });
});

describe("without_interrupts", () => {
  test("gives the value of the call, and makes it atomic", async () => {
    expect(await run("print(without_interrupts(lambda: 42))")).toBe("42\n");
    const atomic = (e: string) => `without_interrupts(lambda: ${e})`;
    const program = `
x = 10
def square():
    global x
    x = x * x
def increment():
    global x
    x = x + 1
concurrent_execute(lambda: ${atomic("square()")}, lambda: ${atomic("increment()")})
print(x)
`;
    expect(await outcomes(program)).toEqual(["101", "121"]);
  });

  test("yield_current_thread does nothing inside it", async () => {
    const program = `
def two(a, b):
    print(a)
    yield_current_thread()
    print(b)
concurrent_execute(lambda: without_interrupts(lambda: two(1, 2)),
                   lambda: without_interrupts(lambda: two(3, 4)))
`;
    const printed = await outcomes(program, 30);
    expect(printed.sort()).toEqual(["1\n2\n3\n4", "3\n4\n1\n2"]);
  });
});

test("yield_current_thread ends the turn, after which every other thread has one", () => {
  const call = (parse("f()\n").statements[0] as StmtNS.SimpleExpr).expression as ExprNS.Call;
  const f: Value = { type: "none" };
  const context = new Context();
  context.runtime.environments.unshift(createProgramEnvironment(context, false));
  const scheduler = new Scheduler();
  scheduler.start(context);
  scheduler.spawn(context, [f, f, f], call);
  scheduler.advance(context, call);

  const turns: unknown[] = [];
  for (let i = 0; i < 6; i++) {
    turns.push(context.control);
    scheduler.yieldTurn();
    scheduler.advance(context, call);
  }
  expect(new Set(turns.slice(0, 3)).size).toBe(3);
  turns.slice(3).forEach((control, i) => expect(control).toBe(turns[i]));
});

describe("test_and_set", () => {
  test("sets the head of the pair and returns what it was", async () => {
    const program = `
cell = llist(False)
print(test_and_set(cell), test_and_set(cell), head(cell))
`;
    expect(await run(program)).toBe("False True True\n");
  });

  test.each(["test_and_set(1)", "test_and_set(None)", "test_and_set(pair(0, None))"])(
    "%s is an error",
    async program => {
      await expect(run(program)).rejects.toThrow("TypeError");
    },
  );
});

describe("the schedule", () => {
  const PROGRAM = assigning("x * x", "x + 1") + "concurrent_execute(t1, t2)\nprint(x)\n";

  test("a seed repeats its run, wherever the threads start", async () => {
    for (const seed of [0, 1, 7, -3, 2 ** 40]) {
      const first = await withSeed(seed, PROGRAM);
      expect(await withSeed(seed, PROGRAM)).toBe(first);
      expect(await withSeed(seed, "y = 1 + 2 * 3\n" + PROGRAM)).toBe(first);
    }
  });

  test("the seed can be read, and differs between runs", async () => {
    expect(await withSeed(-3, "print(schedule_seed())")).toBe("-3\n");
    const seeds = new Set<string>();
    for (let i = 0; i < 5; i++) seeds.add(await run("print(schedule_seed())"));
    expect(seeds.size).toBeGreaterThan(1);
  });

  test("the seed must be an integer", async () => {
    await expect(run("set_schedule_seed(1.5)")).rejects.toThrow("TypeError");
  });
});

describe("the other languages", () => {
  test.each(["concurrent_execute", "test_and_set", "without_interrupts", "schedule_seed"])(
    "Python §3 does not have %s",
    async name => {
      await expect(runCode(`print(${name})`, 3)).rejects.toThrow("NameNotFoundError");
    },
  );

  test("only §3 has a concurrent language", async () => {
    await expect(runCode("1", 4, { concurrent: true })).rejects.toThrow("Only §3");
  });
});

describe("modules", () => {
  afterEach(resetEvaluatorTestModules);

  test("a function that a module calls back runs in the thread of the call", async () => {
    const h = makeEvaluatorTestHarness("pyconcurrent", 3);
    const twice = await h.dataHandler.closure_make(
      { returnType: DataType.VOID, args: [DataType.CLOSURE] },
      async function* (f: TypedValue<DataType.CLOSURE>) {
        yield* h.dataHandler.closure_call(f, [], DataType.ANY);
        yield* h.dataHandler.closure_call(f, [], DataType.ANY);
        return { type: DataType.VOID, value: undefined };
      },
    );
    h.installModule("host", [{ symbol: "twice", value: twice }]);
    await h.evaluate(`
from host import twice
n = [0, 0]
def count(i):
    def increment():
        n[i] = n[i] + 1
    return increment
concurrent_execute(lambda: twice(count(0)), lambda: twice(count(1)))
print(n)
`);
    expect(h.errors).toEqual([]);
    expect(h.outputs.join("").trim()).toBe("[2, 2]");
  });

  test("a module cannot run a function without interruption by calling it synchronously", async () => {
    const h = makeEvaluatorTestHarness("pyconcurrent", 3);
    const call = await h.dataHandler.closure_make(
      { returnType: DataType.VOID, args: [DataType.CLOSURE] },
      async function* (f: TypedValue<DataType.CLOSURE>) {
        const handler = h.dataHandler as unknown as ModuleDataHandler;
        if (handler.closure_call_sync?.(f, []) === undefined) {
          yield* h.dataHandler.closure_call(f, [], DataType.ANY);
        }
        return { type: DataType.VOID, value: undefined };
      },
    );
    h.installModule("host", [{ symbol: "call", value: call }]);
    await h.evaluate(`
from host import call
flag = 0
def wait():
    while flag == 0:
        pass
    return 1
def set_flag():
    global flag
    flag = 1
print(concurrent_execute(lambda: call(wait), set_flag))
`);
    expect(h.errors).toEqual([]);
    expect(h.outputs.join("").trim()).toBe("all threads terminated");
  });

  test("a module can call the functions of the concurrent language", async () => {
    const h = makeEvaluatorTestHarness("pyconcurrent", 3);
    const apply = await h.dataHandler.closure_make(
      { returnType: DataType.ANY, args: [DataType.CLOSURE, DataType.CLOSURE] },
      async function* (f: TypedValue<DataType.CLOSURE>, x: TypedValue<DataType.CLOSURE>) {
        return yield* h.dataHandler.closure_call(f, [x], DataType.ANY);
      },
    );
    h.installModule("host", [{ symbol: "apply", value: apply }]);
    await h.evaluate(`
from host import apply
done = False
def work():
    global done
    done = True
    return 42
print(apply(without_interrupts, work), done)
done = False
print(apply(concurrent_execute, work), done)
print(apply(is_function, work))
`);
    expect(h.errors).toEqual([]);
    expect(h.outputs.join("\n")).toBe("42.0 True\nall threads terminated True\nTrue");
  });
});
