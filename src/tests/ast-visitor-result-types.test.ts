import path from "path";
import ts from "typescript";

test("AST visitor results and function descriptions keep their type contracts", () => {
  const root = process.cwd();
  const file = path.join(root, "src/tests/__visitor_result_fixture.ts");
  const source = `import type { ExprNS, StmtNS } from "../ast-types";
import type { Value } from "../engines/cse/stash";
declare const expression: ExprNS.Expr;
declare const statement: StmtNS.Stmt;
declare const textVisitor: ExprNS.Visitor<string>;
declare const booleanVisitor: StmtNS.Visitor<boolean>;
const text: string = expression.accept(textVisitor);
const flag: boolean = statement.accept(booleanVisitor);
const invalidNumber: number = expression.accept(textVisitor);
const invalidText: string = statement.accept(booleanVisitor);
declare const value: Value;
if (value.type === "function") value.env;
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
  expect(diagnostics.map(d => d.code)).toEqual([2322, 2322, 2339]);
  expect(diagnostics.map(d => d.file!.getLineAndCharacterOfPosition(d.start!).line)).toEqual([
    8, 9, 11,
  ]);
}, 30_000);
