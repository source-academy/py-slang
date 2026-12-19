import path from "path";
import ts from "typescript";

test("stepper node tags determine required child fields", () => {
  const root = process.cwd();
  const file = path.join(root, "src/tests/__stepper_node_fixture.ts");
  const source = `import type { StepNode } from "../conductor/stepper/ast";
const id: StepNode = { type: "Identifier", name: "f" };
const call: StepNode = { type: "CallExpression", callee: id, arguments: [], sourceStart: 0, sourceEnd: 3 };
const root: StepNode = { type: "Program", body: [call], hostMetadata: "preserved" };
if (call.type === "CallExpression") {
  const child: StepNode = call.callee;
  const args: StepNode[] = call.arguments;
}
// @ts-expect-error CallExpression needs arguments, even if a similar metadata key exists.
const missingArgs: StepNode = { type: "CallExpression", callee: id, argumentz: [] };
// @ts-expect-error A child must be a stepper node.
const wrongChild: StepNode = { type: "CallExpression", callee: 42, arguments: [] };
// @ts-expect-error Unknown node tags cannot cross the stepper boundary.
const wrongTag: StepNode = { type: "CalExpression", callee: id, arguments: [] };
// @ts-expect-error Program bodies contain nodes.
const wrongBody: StepNode = { type: "Program", body: [42] };
// @ts-expect-error Literal display text is mandatory.
const missingRaw: StepNode = { type: "Literal", value: 1 };
`;
  const config = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const options = { ...parsed.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion, onError, shouldCreateNewSourceFile) =>
    path.resolve(name) === file
      ? ts.createSourceFile(name, source, languageVersion, true)
      : original(name, languageVersion, onError, shouldCreateNewSourceFile);
  const program = ts.createProgram([file], options, host);
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .filter(d => d.file && path.resolve(d.file.fileName) === file);
  expect(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
}, 30_000);
