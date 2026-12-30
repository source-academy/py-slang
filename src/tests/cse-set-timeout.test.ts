// set_timeout(f, t) / clear_all_timeout() on the CSE machine: the callback runs on a machine of
// its own after the chunk that scheduled it has finished, with the output streams re-attached,
// and an error it raises is reported instead of being lost. Fake timers keep the suite fast.
import { makeEvaluatorTestHarness } from "./evaluatorTestHarness";

const harness = (variant = 3) => makeEvaluatorTestHarness("pycse", variant);
// Each message is a line of the output.
const printed = (outputs: string[]) => outputs.map(line => line + "\n").join("");

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

test("fires the callback only after the delay, with its output", async () => {
  const h = harness();
  await h.evaluate(`
def later():
    print("second")

print("first")
set_timeout(later, 100)
print("third")
`);
  expect(printed(h.outputs)).toBe("first\nthird\n");
  await jest.advanceTimersByTimeAsync(99);
  expect(printed(h.outputs)).toBe("first\nthird\n");
  await jest.advanceTimersByTimeAsync(1);
  expect(printed(h.outputs)).toBe("first\nthird\nsecond\n");
  expect(h.errors).toEqual([]);
});

test("callbacks fire in delay order", async () => {
  const h = harness();
  await h.evaluate(`
def a():
    print("a")
def b():
    print("b")
set_timeout(a, 200)
set_timeout(b, 50)
`);
  await jest.advanceTimersByTimeAsync(200);
  expect(printed(h.outputs)).toBe("b\na\n");
});

test("a callback sees later changes to the globals and can change them", async () => {
  const h = harness();
  await h.evaluate(`
count = 0
def bump():
    global count
    count = count + 1
set_timeout(bump, 10)
`);
  await h.evaluate("count = 100");
  await jest.advanceTimersByTimeAsync(10);
  await h.evaluate("print(count)");
  expect(printed(h.outputs)).toBe("101\n");
});

test("a callback can schedule the next one", async () => {
  const h = harness();
  await h.evaluate(`
def tick(n):
    print(n)
    if n < 3:
        set_timeout(lambda: tick(n + 1), 10)
set_timeout(lambda: tick(1), 10)
`);
  await jest.advanceTimersByTimeAsync(100);
  expect(printed(h.outputs)).toBe("1\n2\n3\n");
});

test("clear_all_timeout cancels the callbacks that have not run", async () => {
  const h = harness();
  await h.evaluate(`
def later():
    print("never")
set_timeout(later, 100)
set_timeout(later, 200)
clear_all_timeout()
`);
  await jest.advanceTimersByTimeAsync(500);
  expect(printed(h.outputs)).toBe("");
});

test("an error in a callback is reported", async () => {
  const h = harness();
  await h.evaluate(`
def boom():
    return 1 / 0
set_timeout(boom, 10)
`);
  await jest.advanceTimersByTimeAsync(10);
  expect(h.errors.map(e => e.message).join("\n")).toContain("ZeroDivisionError");
});

test("a callback that raises does not stop the next one", async () => {
  const h = harness();
  await h.evaluate(`
def boom():
    return 1 / 0
def fine():
    print("fine")
set_timeout(boom, 10)
set_timeout(fine, 20)
`);
  await jest.advanceTimersByTimeAsync(20);
  expect(printed(h.outputs)).toBe("fine\n");
});

test("the first argument must be a function", async () => {
  const h = harness();
  await h.evaluate("set_timeout(1, 10)");
  expect(h.errors.length).toBeGreaterThan(0);
});

test("works at chapter 1", async () => {
  const h = harness(1);
  await h.evaluate(`
def later():
    print("ok")
set_timeout(later, 5)
`);
  await jest.advanceTimersByTimeAsync(5);
  expect(printed(h.outputs)).toBe("ok\n");
});

test("a program may bind the name the machine uses internally", async () => {
  const h = harness();
  await h.evaluate(`
__timeout_callback__ = 5
def later():
    print(__timeout_callback__)
set_timeout(later, 10)
`);
  await jest.advanceTimersByTimeAsync(10);
  expect(h.errors).toEqual([]);
  expect(printed(h.outputs)).toBe("5\n");
});

test("clear_all_timeout also cancels a callback whose timer fired but has not started", async () => {
  let answer: (text: string) => void = () => undefined;
  const h = makeEvaluatorTestHarness(
    "pycse",
    3,
    () => new Promise<string>(resolve => (answer = resolve)),
  );
  const chunk = h.evaluate(`
def never():
    print("never")
set_timeout(never, 10)
set_timeout(never, 10)
input()
clear_all_timeout()
`);
  await jest.advanceTimersByTimeAsync(50);
  answer("");
  await chunk;
  await jest.advanceTimersByTimeAsync(50);
  expect(h.errors).toEqual([]);
  expect(printed(h.outputs)).not.toContain("never");
});
