import { EvaluatorError } from "../conductor/errors";
import { parse } from "../parser/parser-adapter";
import { analyze } from "../resolver";

test("a feature outside the sublanguage reaches the host with its line", () => {
  const code = "x = 1\npass\n";
  const [error] = analyze(parse(code), code, 1);
  expect(new EvaluatorError(error).line).toBe(2);
});
