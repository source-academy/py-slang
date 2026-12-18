import { runCodePy2Js } from "../engines/py2js";
import { runCodePvmlInterpreter } from "../pvml-runner";
import { runCode } from "../runner";

const runners: Record<string, (source: string) => string | Promise<string>> = {
  CSE: source => runCode(source, 3),
  py2js: source => runCodePy2Js(source, 3).output,
  PVML: source => runCodePvmlInterpreter(source, 3),
};

test.each(Object.entries(runners))(
  "%s keeps function inspection separate from invocation",
  async (_name, run) => {
    const source = `def f(x):
    return x
print(f)
print(str(f))
print(is_function(f))
print(arity(f))
g = head(pair(f, None))
print(g(7))
`;
    expect(await run(source)).toBe("<function f>\n<function f>\nTrue\n1\n7\n");
  },
);
