// set_timeout(f, t) / clear_all_timeout() on the WASM engine: the callback is kept in a list the
// collector treats as a root, so it survives collections until its timer fires, and then runs on
// the session's heap after the chunk that scheduled it has finished. Fake timers keep the suite
// fast.
import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { PyWasmEvaluator3 } from "../conductor/PyWasmEvaluator";
import { WasmTimers, type WasmTimerSession } from "../engines/wasm/timers";
import { SHADOW_STACK_SLOT_SIZE, TYPE_TAG } from "../engines/wasm/runtime";
import type { WasmExports } from "../engines/wasm/types";

function makeMockConductor() {
  const errors: { message: string }[] = [];
  const outputs: string[] = [];
  const conductor = {
    sendResult: () => undefined,
    sendError: (e: { message: string }) => errors.push(e),
    sendOutput: (m: string) => outputs.push(m),
    requestInput: () => Promise.resolve(""),
    registerPlugin: () => undefined,
    hostLoadPlugin: () => Promise.resolve(),
  } as unknown as IRunnerPlugin;
  return { conductor, errors, outputs };
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

// A chunk that ends in a statement also reports the value `None`.
const printed = (outputs: string[]) =>
  outputs.filter(line => line.trim() !== "None").map(line => line.trim());

test("fires the callback only after the delay, with its output", async () => {
  const { conductor, outputs, errors } = makeMockConductor();
  const evaluator = new PyWasmEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def later():
    print("second")

print("first")
set_timeout(later, 100)
print("third")
`);
  expect(printed(outputs)).toEqual(["first", "third"]);
  await jest.advanceTimersByTimeAsync(99);
  expect(printed(outputs)).toEqual(["first", "third"]);
  await jest.advanceTimersByTimeAsync(1);
  expect(printed(outputs)).toEqual(["first", "third", "second"]);
  expect(errors).toEqual([]);
});

test("callbacks fire in delay order", async () => {
  const { conductor, outputs } = makeMockConductor();
  const evaluator = new PyWasmEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def a():
    print("a")
def b():
    print("b")
set_timeout(a, 200)
set_timeout(b, 50)
`);
  await jest.advanceTimersByTimeAsync(200);
  expect(printed(outputs)).toEqual(["b", "a"]);
});

test("a callback sees and changes the state of later chunks", async () => {
  const { conductor, outputs } = makeMockConductor();
  const evaluator = new PyWasmEvaluator3(conductor);
  await evaluator.evaluateChunk(`
box = [0]
def bump():
    box[0] = box[0] + 1
set_timeout(bump, 10)
`);
  await evaluator.evaluateChunk("box[0] = 100");
  await jest.advanceTimersByTimeAsync(10);
  await evaluator.evaluateChunk("print(box[0])");
  expect(printed(outputs)).toEqual(["101"]);
});

test("a callback can schedule the next one", async () => {
  const { conductor, outputs } = makeMockConductor();
  const evaluator = new PyWasmEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def tick(n):
    print(n)
    if n < 3:
        set_timeout(lambda: tick(n + 1), 10)
set_timeout(lambda: tick(1), 10)
`);
  await jest.advanceTimersByTimeAsync(100);
  expect(printed(outputs)).toEqual(["1", "2", "3"]);
});

test("a pending callback survives garbage collections", async () => {
  const { conductor, outputs, errors } = makeMockConductor();
  const evaluator = new PyWasmEvaluator3(conductor);
  await evaluator.evaluateChunk(`
secret = [1, 2, 3]
def later():
    print(secret[2])
set_timeout(later, 100)
`);
  // Allocate far more than a semispace holds, so the heap is collected several times.
  await evaluator.evaluateChunk(`
total = 0
for i in range(400):
    junk = [i] * 500
    total = total + len(junk)
print(total)
`);
  await jest.advanceTimersByTimeAsync(100);
  expect(errors).toEqual([]);
  expect(printed(outputs)).toEqual(["200000", "3"]);
});

test("clear_all_timeout cancels the callbacks that have not run, also from a later chunk", async () => {
  const { conductor, outputs } = makeMockConductor();
  const evaluator = new PyWasmEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def later():
    print("never")
set_timeout(later, 100)
set_timeout(later, 200)
`);
  await evaluator.evaluateChunk("clear_all_timeout()");
  await jest.advanceTimersByTimeAsync(500);
  expect(printed(outputs)).toEqual([]);
});

test("an error in a callback is reported, and the next callback still runs", async () => {
  const { conductor, outputs, errors } = makeMockConductor();
  const evaluator = new PyWasmEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def boom():
    return 1 / 0
def fine():
    print("fine")
set_timeout(boom, 10)
set_timeout(fine, 20)
`);
  await jest.advanceTimersByTimeAsync(20);
  expect(errors.length).toBe(1);
  expect(printed(outputs)).toEqual(["fine"]);
});

test("the first argument must be a function", async () => {
  const { conductor, errors } = makeMockConductor();
  const evaluator = new PyWasmEvaluator3(conductor);
  await evaluator.evaluateChunk("set_timeout(1, 10)");
  expect(errors.length).toBe(1);
});

test("a callback that triggers garbage collection leaves the globals of later chunks intact", async () => {
  const { conductor, outputs, errors } = makeMockConductor();
  const evaluator = new PyWasmEvaluator3(conductor);
  await evaluator.evaluateChunk(`
keep = [7, 8, 9]
def churn():
    total = 0
    for i in range(400):
        junk = [i] * 500
        total = total + len(junk)
    print(total)
set_timeout(churn, 10)
`);
  await jest.advanceTimersByTimeAsync(10);
  await evaluator.evaluateChunk("print(keep[1])");
  expect(errors).toEqual([]);
  expect(printed(outputs)).toEqual(["200000", "8"]);
});

test("clear_all_timeout cancels a callback whose timer fired but waits for the session", async () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const memoryEnd = memory.buffer.byteLength;
  const started: number[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => (release = resolve));
  const exports = {
    malloc: () => 1024,
    makeList: (pointer: number) => {
      const view = new DataView(memory.buffer);
      const entry = memoryEnd - SHADOW_STACK_SLOT_SIZE;
      view.setUint32(entry, TYPE_TAG.LIST, true);
      view.setBigUint64(entry + 4, BigInt(pointer) << 32n, true);
    },
    applyClosureBegin: (_tag: number, value: bigint) => started.push(Number(value)),
    applyClosureFinish: () => undefined,
  } as unknown as WasmExports;
  const session: WasmTimerSession = {
    getExports: () => exports,
    exclusive: async task => {
      await gate;
      await task();
    },
    enter: fn => fn,
    saveState: () => () => undefined,
    startOutput: () => undefined,
    takeOutput: () => [],
    placeError: error => error,
  };
  const changes: number[] = [];
  const timers = new WasmTimers(memory, memoryEnd, session, {
    onOutput: () => undefined,
    onError: () => undefined,
    onPendingWorkChange: delta => changes.push(delta),
  });
  timers.createTable(exports);
  timers.schedule(TYPE_TAG.CLOSURE, 1n, 10);
  timers.schedule(TYPE_TAG.CLOSURE, 2n, 10);
  await jest.advanceTimersByTimeAsync(10);
  timers.clearAll();
  release();
  await jest.advanceTimersByTimeAsync(0);
  expect(started).toEqual([]);
  expect(changes.reduce((a, b) => a + b, 0)).toBe(0);
});
