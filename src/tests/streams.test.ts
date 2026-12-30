import { makeEvaluatorTestHarness } from "./evaluatorTestHarness";

/** The output and errors of a CSE evaluator, in the order in which they are sent. */
function makeLog(answer = "") {
  const log: string[] = [];
  const harness = makeEvaluatorTestHarness("pycse", 4, () => {
    log.push("<input>");
    return Promise.resolve(answer);
  });
  const push = harness.outputs.push.bind(harness.outputs);
  harness.outputs.push = (...messages) => {
    log.push(...messages);
    return push(...messages);
  };
  const pushError = harness.errors.push.bind(harness.errors);
  harness.errors.push = (...errors) => {
    log.push(...errors.map(error => error.message));
    return pushError(...errors);
  };
  return { log, evaluate: harness.evaluate };
}

describe("the output of the CSE evaluator", () => {
  test("each print is a message of its own, without the newline that would end its line", async () => {
    const { log, evaluate } = makeLog();

    await evaluate('print(1)\nprint()\nprint("a\\n")\nprint_llist(llist(2))');

    expect(log).toEqual(["1", "", "a\n", "llist(2)"]);
  });

  test("a print is sent before input() asks", async () => {
    const { log, evaluate } = makeLog();

    await evaluate('print("early")\ninput("name? ")\nprint("late")');

    expect(log).toEqual(["early", "name? ", "<input>", "late"]);
  });

  test("what was printed before an error is sent before it", async () => {
    const { log, evaluate } = makeLog();

    await evaluate("for i in range(3):\n    print(i)\n1 // 0");

    expect(log.slice(0, 3)).toEqual(["0", "1", "2"]);
    expect(log).toHaveLength(4);
    expect(log[3]).toMatch(/ZeroDivisionError/);
  });
});
