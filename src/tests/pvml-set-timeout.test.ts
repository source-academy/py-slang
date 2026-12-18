// set_timeout(f, t) / clear_all_timeout() in PVML-in-browser: the callback runs after the chunk
// that scheduled it has finished, on the interpreter that scheduled it, and an error it raises is
// reported instead of being lost. Fake timers keep the suite fast.
import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { PyPvmlEvaluator1, PyPvmlEvaluator3 } from "../conductor/PyPvmlEvaluator";

function makeMockConductor(requestInput: () => Promise<string> = () => Promise.resolve("")) {
  const errors: { message: string }[] = [];
  const outputs: string[] = [];
  const conductor = {
    sendResult: () => undefined,
    sendError: (e: { message: string }) => errors.push(e),
    sendOutput: (m: string) => outputs.push(m),
    requestInput,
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

test("fires the callback only after the delay, with its output", async () => {
  const { conductor, outputs, errors } = makeMockConductor();
  const evaluator = new PyPvmlEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def later():
    print("second")

print("first")
set_timeout(later, 100)
print("third")
`);
  expect(outputs).toEqual(["first", "third"]);
  await jest.advanceTimersByTimeAsync(99);
  expect(outputs).toEqual(["first", "third"]);
  await jest.advanceTimersByTimeAsync(1);
  expect(outputs).toEqual(["first", "third", "second"]);
  expect(errors).toEqual([]);
});

test("callbacks fire in delay order", async () => {
  const { conductor, outputs } = makeMockConductor();
  const evaluator = new PyPvmlEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def a():
    print("a")
def b():
    print("b")
set_timeout(a, 200)
set_timeout(b, 50)
`);
  await jest.advanceTimersByTimeAsync(200);
  expect(outputs).toEqual(["b", "a"]);
});

test("a callback sees and changes the globals of later chunks", async () => {
  const { conductor, outputs } = makeMockConductor();
  const evaluator = new PyPvmlEvaluator3(conductor);
  await evaluator.evaluateChunk(`
count = 0
def bump():
    global count
    count = count + 1
set_timeout(bump, 10)
`);
  await evaluator.evaluateChunk("count = 100");
  await jest.advanceTimersByTimeAsync(10);
  await evaluator.evaluateChunk("print(count)");
  expect(outputs).toEqual(["101"]);
});

test("a callback can schedule the next one", async () => {
  const { conductor, outputs } = makeMockConductor();
  const evaluator = new PyPvmlEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def tick(n):
    print(n)
    if n < 3:
        set_timeout(lambda: tick(n + 1), 10)
set_timeout(lambda: tick(1), 10)
`);
  await jest.advanceTimersByTimeAsync(100);
  expect(outputs).toEqual(["1", "2", "3"]);
});

test("clear_all_timeout cancels the callbacks that have not run, also from a later chunk", async () => {
  const { conductor, outputs } = makeMockConductor();
  const evaluator = new PyPvmlEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def later():
    print("never")
set_timeout(later, 100)
set_timeout(later, 200)
`);
  await evaluator.evaluateChunk("clear_all_timeout()");
  await jest.advanceTimersByTimeAsync(500);
  expect(outputs).toEqual([]);
});

test("an error in a callback is reported, and the next callback still runs", async () => {
  const { conductor, outputs, errors } = makeMockConductor();
  const evaluator = new PyPvmlEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def boom():
    return 1 / 0
def fine():
    print("fine")
set_timeout(boom, 10)
set_timeout(fine, 20)
`);
  await jest.advanceTimersByTimeAsync(20);
  expect(errors.map(e => e.message).join("\n")).toContain("division by zero");
  expect(outputs).toEqual(["fine"]);
});

test("the first argument must be a function", async () => {
  const { conductor, errors } = makeMockConductor();
  const evaluator = new PyPvmlEvaluator3(conductor);
  await evaluator.evaluateChunk("set_timeout(1, 10)");
  expect(errors.length).toBe(1);
});

test("works at chapter 1", async () => {
  const { conductor, outputs } = makeMockConductor();
  const evaluator = new PyPvmlEvaluator1(conductor);
  await evaluator.evaluateChunk(`
def later():
    print("ok")
set_timeout(later, 5)
`);
  await jest.advanceTimersByTimeAsync(5);
  expect(outputs).toEqual(["ok"]);
});

test("a callback waits while the chunk that scheduled it waits for input", async () => {
  let answer: (text: string) => void = () => undefined;
  const { conductor, outputs, errors } = makeMockConductor(
    () => new Promise<string>(resolve => (answer = resolve)),
  );
  const evaluator = new PyPvmlEvaluator3(conductor);
  const chunk = evaluator.evaluateChunk(`
def later():
    print("callback")
set_timeout(later, 10)
text = input()
print(text)
`);
  await jest.advanceTimersByTimeAsync(50);
  expect(outputs.join("")).not.toContain("callback");
  answer("typed");
  await chunk;
  await jest.advanceTimersByTimeAsync(0);
  expect(errors).toEqual([]);
  expect(outputs.join("")).toBe("typedcallback");
});

test("clear_all_timeout also cancels a callback whose timer fired but has not started", async () => {
  const { conductor, outputs, errors } = makeMockConductor();
  const evaluator = new PyPvmlEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def first():
    clear_all_timeout()
def second():
    print("never")
set_timeout(first, 10)
set_timeout(second, 10)
`);
  await jest.advanceTimersByTimeAsync(10);
  expect(errors).toEqual([]);
  expect(outputs.join("")).toBe("");
});

test("a callback that fails by deep recursion does not break the next one", async () => {
  const { conductor, outputs, errors } = makeMockConductor();
  const evaluator = new PyPvmlEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def deep(n):
    return 1 + deep(n + 1)
def fine():
    print("fine")
set_timeout(lambda: deep(0), 10)
set_timeout(fine, 20)
`);
  await jest.advanceTimersByTimeAsync(20);
  expect(errors.length).toBe(1);
  expect(outputs.join("")).toBe("fine");
});

test("a callback runs after the chunk that scheduled it failed by deep recursion", async () => {
  const { conductor, outputs, errors } = makeMockConductor();
  const evaluator = new PyPvmlEvaluator3(conductor);
  await evaluator.evaluateChunk(`
def deep(n):
    return 1 + deep(n + 1)
def fine():
    print("fine")
set_timeout(fine, 10)
deep(0)
`);
  expect(errors.length).toBe(1);
  await jest.advanceTimersByTimeAsync(10);
  expect(errors.length).toBe(1);
  expect(outputs.join("")).toBe("fine");
});
