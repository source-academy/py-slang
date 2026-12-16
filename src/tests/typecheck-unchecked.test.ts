import { parse } from "../parser";
import {
  checkTypedProgram,
  StaticTypeErrors,
  TypedPythonChecker,
  uncheckedRanges,
} from "../typecheck";
import { CHECKER_SETUP_TIMEOUT_MS, startTypedChecker } from "./typecheck-harness";

jest.setTimeout(60_000);

describe("uncheckedRanges", () => {
  test("a range runs from an unchecked line to the next checked line, both included", () => {
    const source = "a = 1\n# py-slang: unchecked\nb = 2\n# py-slang: checked\nc = 3\n";
    expect(uncheckedRanges(source)).toEqual([{ from: 2, to: 4 }]);
  });

  test("a range that is not closed runs to the end, and a program without pragmas has none", () => {
    expect(uncheckedRanges("a = 1\n#   py-slang:   unchecked  \nb = 2\n")).toEqual([
      { from: 2, to: Infinity },
    ]);
    expect(uncheckedRanges("a = 1\nb = 2\n")).toEqual([]);
  });

  test("a line of a string that looks like a pragma is not one", () => {
    expect(uncheckedRanges('s = """\n# py-slang: unchecked\n"""\nx: int = "bad"\n')).toEqual([]);
  });

  test("a pragma has to be a comment line of its own", () => {
    expect(uncheckedRanges("a = 1  # py-slang: unchecked\n")).toEqual([]);
    expect(uncheckedRanges("s = '# py-slang: unchecked'\n")).toEqual([]);
  });
});

describe("a program with unchecked regions", () => {
  let checker: TypedPythonChecker;
  beforeAll(async () => {
    checker = await startTypedChecker();
  }, CHECKER_SETUP_TIMEOUT_MS);
  afterAll(() => checker.dispose());

  const check = (source: string) => checkTypedProgram(source, parse(source), checker);
  const STUDENT = "def f(x: int) -> int:\n    return x + 1\n";
  const TEST = 'print(f("a"))\n';

  test("a testcase that calls the student's function with a wrong type is not an error", async () => {
    await expect(check(STUDENT + TEST)).rejects.toBeInstanceOf(StaticTypeErrors);
    await expect(
      check(STUDENT + "# py-slang: unchecked\n" + TEST + "# py-slang: checked\n"),
    ).resolves.toBeUndefined();
  });

  test("an error in the student's part is still an error, wherever the unchecked parts are", async () => {
    const source =
      "# py-slang: unchecked\nx: int = 1\n# py-slang: checked\n" +
      "y: int = 'a'\n" +
      "# py-slang: unchecked\n" +
      TEST;
    const error = await check(source).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StaticTypeErrors);
    expect((error as StaticTypeErrors).errors.map(e => e.line)).toEqual([4]);
  });

  test("the rules on annotations do not apply to an unchecked region either", async () => {
    const helper = "def helper(x):\n    return x\n";
    await expect(check(helper)).rejects.toBeDefined();
    await expect(
      check("# py-slang: unchecked\n" + helper + "# py-slang: checked\n" + STUDENT),
    ).resolves.toBeUndefined();
  });

  test("a declaration without a value is not allowed in an unchecked region either", async () => {
    await expect(
      check("x = 1\n# py-slang: unchecked\nx: int\n# py-slang: checked\nprint(x)\n"),
    ).rejects.toBeDefined();
  });

  test("a string that looks like a pragma does not turn the checking off", async () => {
    const error = await check('s = """\n# py-slang: unchecked\n"""\nx: int = "bad"\n').catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(StaticTypeErrors);
  });

  test("what an unchecked region defines has its types for the student's part", async () => {
    const setup =
      "# py-slang: unchecked\ndef twice(x: int) -> int:\n    return 2 * x\n# py-slang: checked\n";
    await expect(check(setup + "print(twice(2))\n")).resolves.toBeUndefined();
    const error = await check(setup + 'print(twice("a"))\n').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StaticTypeErrors);
    expect((error as StaticTypeErrors).errors.map(e => e.line)).toEqual([5]);
  });
});
