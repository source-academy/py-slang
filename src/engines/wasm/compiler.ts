import { WatGenerator } from "@sourceacademy/wasm-util";
import wabt from "wabt";
import { ExprNS, StmtNS } from "../../ast-types";
import { parse } from "../../parser";
import { analyze } from "../../resolver";
import { Group } from "../../stdlib/utils";
import { BuilderGenerator } from "./builderGenerator";
import { disableGcIrPass } from "./irHelpers";
import { applyIrPasses } from "./irPipeline";
import { makeLibraryFunctions } from "./library";
import {
  PARSE_TREE_STRINGS,
  DEFAULT_PAGE_COUNT,
  type CompileOptions,
  type IrPass,
  type WasmSessionBuildState,
} from "./types";
import type { UserLine } from "./builderGenerator";
import { APPLY_TABLE_SIZE, SHARED_STATE_GLOBALS } from "./runtime";

const APPLY_SIGNATURE = "(param i32 i32 i32) (result i32 i64)";

// Turns the module's own mutable runtime-state globals into imports from the session's shared
// `WebAssembly.Global`s, and adds the table that `$_apply` forwards through (see
// applyFuncFactory). The WAT builder has no global imports, hence the text surgery;
// imports only have to precede the definitions of their own kind.
function shareSessionState(wat: string): string {
  const imports: string[] = [
    `(type $_apply_type (func ${APPLY_SIGNATURE}))`,
    `(import "state" "apply_table" (table $_apply_table ${APPLY_TABLE_SIZE} funcref))`,
  ];
  for (const name of SHARED_STATE_GLOBALS) {
    const definition = new RegExp(
      `\\(global ${name.replaceAll("$", "\\$")} \\(mut i32\\) [^\n]*\\)\\n?`,
    );
    if (!definition.test(wat)) {
      throw new Error(`Session compile: global ${name} not found in generated module`);
    }
    wat = wat.replace(definition, "");
    imports.push(`(import "state" "${name.slice(1)}" (global ${name} (mut i32)))`);
  }
  return wat.replace(/\(module\b/, match => `${match}\n${imports.join("\n")}`);
}

export type CompileToBinaryResult =
  | {
      ok: true;
      wasm: BufferSource;
      dataEnd: number;
      /** How `print` shows each function the program makes: its tag and its text. */
      functionLabels: [number, string][];
      /** Set only when `options.session` was: what the next chunk starts from. */
      nextSession?: WasmSessionBuildState;
    }
  | { ok: false; errors: Error[] };

function definedNames(prelude: string): string[] {
  return parse(prelude + "\n").statements.flatMap(stmt => {
    if (stmt instanceof StmtNS.FunctionDef) return [stmt.name.lexeme];
    if (stmt instanceof StmtNS.Assign && stmt.target instanceof ExprNS.Variable) {
      return [stmt.target.name.lexeme];
    }
    return [];
  });
}

export async function compileScriptToWasmBinary(
  script: string,
  interactiveMode: boolean,
  options: CompileOptions,
  groups: Group[],
  /** The parts `script` was put together from: the user's own code, and the prelude in it. */
  parts?: { code: string; prelude: string; userLine?: UserLine },
): Promise<CompileToBinaryResult> {
  const ast = parse(script);
  // Engine-private helpers the WASM prelude calls (see wasmPrelude.ts).
  const helpers = ["_max_bool_error", "_min_bool_error"];
  const check = (tree: StmtNS.FileInput, source: string, names: string[]) =>
    analyze(tree, source, options.chapter ?? 4, groups, names, options.session?.globalNames);
  const analysisErrors = check(ast, script, helpers);

  if (analysisErrors.length > 0) {
    if (!parts) return { ok: false, errors: analysisErrors };
    // The prelude shifts the lines of `script`, so locate the errors in the user's own code.
    const source = parts.code + "\n";
    const ownErrors = check(parse(source), source, [...helpers, ...definedNames(parts.prelude)]);
    return { ok: false, errors: ownErrors.length > 0 ? ownErrors : analysisErrors };
  }

  const builderGenerator = new BuilderGenerator(
    [...PARSE_TREE_STRINGS],
    makeLibraryFunctions(
      groups,
      script,
      options.session && !options.session.first ? new Set(options.session.globalNames) : undefined,
    ),
    interactiveMode,
    options.pageCount ?? DEFAULT_PAGE_COUNT,
    options.chapter ?? 4,
    options.moduleBindings?.names ?? [],
    options.session,
    parts?.userLine,
  );
  const passes: IrPass[] = [
    ...(options.irPasses ?? []),
    ...(options.disableGC ? [disableGcIrPass] : []),
  ];
  const watIR = applyIrPasses(builderGenerator.visit(ast), passes);

  const watGenerator = new WatGenerator();
  let wat = watGenerator.visit(watIR);
  if (options.session) wat = shareSessionState(wat);

  const w = await wabt();
  const wasm = w.parseWat("a", wat).toBinary({}).buffer as BufferSource;

  return {
    ok: true,
    wasm,
    dataEnd: builderGenerator.getDataEnd(),
    functionLabels: builderGenerator.getFunctionLabels(),
    nextSession: options.session && builderGenerator.getSessionState(),
  };
}
