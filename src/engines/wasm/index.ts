import math from "../../stdlib/math";
import misc from "../../stdlib/misc";
import { compileScriptToWasmBinary } from "./compiler";
import { createHostImports, HostRuntimeState } from "./hostImports";
import { createModuleCall, createModuleGet, getJspi, hostrefDisplay } from "./moduleInterop";
import { wasmMiscPrelude } from "./wasmPrelude";
import {
  DEFAULT_PAGE_COUNT,
  type CompileOptions,
  type WasmExports,
  type WasmInteractiveRunResult,
  type WasmRunResult,
  createCompileFailureResult,
  toRunError,
} from "./types";

/** Matches one `from <dotted-name> import ...` line (the grammar's
 * import-stmt production is always exactly one line — see
 * docs/specs/python_3_bnf.tex's `import-stmt`). */
const IMPORT_LINE_RE = /^\s*from\s+\S+\s+import\s+.+$/;

/**
 * Splits `code`'s *leading* run of import statements (and any blank lines
 * among them) from the rest, so callers can place them before a prepended
 * prelude. The grammar requires every import statement to appear before any
 * other statement in the whole compiled program (`program ::= import-stmt...
 * block` — docs/specs/python_3_bnf.tex), so a chunk that compiles at all on
 * its own can only ever have its imports at the very top; this is a
 * line-based scan rather than a real parse, but it's checking for exactly
 * that same leading-only shape, not a looser heuristic.
 */
export function splitLeadingImports(code: string): {
  imports: string;
  rest: string;
  importLines: number;
} {
  const lines = code.split("\n");
  let i = 0;
  while (i < lines.length && (lines[i].trim() === "" || IMPORT_LINE_RE.test(lines[i]))) {
    i++;
  }
  return { imports: lines.slice(0, i).join("\n"), rest: lines.slice(i).join("\n"), importLines: i };
}

/** Maps a line of the script `[imports, prelude, rest].join("\n")` to the line of the code that
 * `imports`, its first `importLines` lines, and `rest` were split from. */
export function userLineOfScript(importLines: number, prelude: string) {
  const preludeStart = Math.max(importLines, 1) + 1;
  const restStart = preludeStart + prelude.split("\n").length;
  return (line: number): number | undefined => {
    if (line < preludeStart) return line;
    return line >= restStart ? line - restStart + importLines + 1 : undefined;
  };
}

/** The names a block of `from X import a, b as c` lines binds. */
export function importedNames(imports: string): Set<string> {
  const names = new Set<string>();
  for (const line of imports.split("\n")) {
    const match = /^\s*from\s+\S+\s+import\s+(.+)$/.exec(line);
    if (!match) continue;
    for (const item of match[1].split(",")) {
      const parts = item.trim().split(/\s+as\s+/);
      names.add(parts[parts.length - 1].trim());
    }
  }
  return names;
}

/**
 * Drops the prelude's top-level definitions (`def name(...)` blocks and
 * `name = ...` lines) of names the user imported explicitly, since the
 * prelude runs after the imports and would otherwise overwrite them.
 */
export function omitDefinitions(prelude: string, names: Set<string>): string {
  if (names.size === 0) return prelude;
  const kept: string[] = [];
  let skipping = false;
  for (const line of prelude.split("\n")) {
    const top = /^(?:def\s+([A-Za-z_]\w*)|([A-Za-z_]\w*)\s*=(?!=))/.exec(line);
    if (top) {
      skipping = names.has(top[1] ?? top[2]);
    } else if (line.trim() !== "" && !/^\s/.test(line)) {
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }
  return kept.join("\n");
}

/** A runtime error from an interactive run, with the output printed before it. */
export type WasmRuntimeError = Error & { prints?: string[] };

export async function compileToWasmAndRun(
  code: string,
  interactiveMode?: false,
  options?: CompileOptions,
): Promise<WasmRunResult>;
export async function compileToWasmAndRun(
  code: string,
  interactiveMode: true,
  options?: CompileOptions,
): Promise<WasmInteractiveRunResult>;
export async function compileToWasmAndRun(
  code: string,
  interactiveMode: boolean = false,
  options: CompileOptions = {},
): Promise<WasmRunResult | WasmInteractiveRunResult> {
  const groups = [...(options.groups ?? []), misc, math];
  const fullPrelude = [
    ...groups.map(group => group.prelude),
    wasmMiscPrelude(options.chapter ?? 4),
  ].join("\n");

  // A chunk's own `from X import y` must compile as one of the program's
  // leading import statements (see splitLeadingImports' doc comment), which
  // means it has to precede the prepended prelude here, not follow the
  // student's code the way `code` alone would put it.
  const { imports, rest, importLines } = splitLeadingImports(code);
  const prelude = omitDefinitions(fullPrelude, importedNames(imports));
  const script = imports + "\n" + prelude + "\n" + rest + "\n";

  const errors: Error[] = [];
  let wasmExports: WasmExports | null = null;
  let output: string[] = [];
  let rawOutputs: [number, bigint][] = [];
  let debugFunctions: Pick<WasmExports, "peekShadowStack" | "getListElement"> | null = null;

  const prepared = options.moduleBindings;
  // Module calls are compiled against `script`, which has the standard
  // library prelude inserted between leading imports and the user's first
  // executable statement. Diagnostics, however, use the original user
  // source held by PyWasmEvaluator. Preserve the coordinate transform for
  // the module-call host import.
  if (prepared) {
    prepared.sourceOffset = prelude.length + 1;
  }
  const jspi = getJspi();

  try {
    const compileResult = await compileScriptToWasmBinary(
      script,
      interactiveMode,
      options,
      groups,
      {
        code,
        prelude,
        userLine: userLineOfScript(importLines, prelude),
      },
    );
    if (!compileResult.ok) {
      return createCompileFailureResult(compileResult.errors);
    }

    const memory = new WebAssembly.Memory({ initial: options.pageCount ?? DEFAULT_PAGE_COUNT });
    const runtimeState: HostRuntimeState = {
      output: [],
      rawOutputs: [],
      wasmExports: null,
      requestInput: options.requestInput,
      flushOutput: options.flushOutput,
    };

    // Imported-module support (see moduleInterop.ts). The modules.get/
    // modules.call imports are declared unconditionally in the compiled WAT,
    // so the import object must always carry them; without prepared bindings
    // they can never fire (FromImport already failed compilation), and the
    // stubs below only make that invariant loud. modules.call is async on
    // the JS side, so it is only truly callable under JSPI — on runtimes
    // without it, imported module *values* still work but calling a module
    // function raises a clear error.
    const getExports = () => runtimeState.wasmExports;
    const moduleImports = {
      get: prepared
        ? createModuleGet(memory, getExports, prepared)
        : () => {
            throw new Error(
              "Module imports are not supported here (no module bindings were supplied)",
            );
          },
      call:
        prepared && jspi
          ? new jspi.Suspending(
              createModuleCall(memory, getExports, compileResult.dataEnd, prepared),
            )
          : () => {
              throw new Error(
                "Calling an imported module function requires JS Promise Integration (JSPI), " +
                  "which this runtime does not support",
              );
            },
    };

    runtimeState.functionLabels = new Map(compileResult.functionLabels);

    const instantiated = await WebAssembly.instantiate(compileResult.wasm, {
      ...createHostImports(memory, runtimeState, compileResult.dataEnd, index =>
        hostrefDisplay(prepared, Number(index)),
      ),
      modules: moduleImports,
    });

    runtimeState.wasmExports = instantiated.instance.exports as WasmExports;
    ({ wasmExports, output, rawOutputs } = runtimeState);

    if (!wasmExports) throw new Error("WASM exports not found after instantiation");
    debugFunctions = wasmExports;
  } catch (error) {
    if (error instanceof Error) {
      errors.push(error);
      return createCompileFailureResult(errors);
    }
    throw error;
  }

  // A main() whose imports can suspend (JSPI) must be entered through
  // `promising`, which turns the activation into a promise; without module
  // bindings (or without JSPI) it is the plain synchronous export, and the
  // awaits below are no-ops on its already-settled value.
  const runMain: () => [number, bigint] | Promise<[number, bigint]> =
    (prepared || options.requestInput) && jspi
      ? jspi.promising(wasmExports.main)
      : wasmExports.main;

  if (!interactiveMode) {
    try {
      await runMain();
    } catch (error) {
      errors.push(toRunError(error));
    }
    return {
      prints: output,
      rawOutputs,
      errors,
      rawResult: null,
      renderedResult: null,
      debugFunctions,
    };
  }

  let rawResult: [number, bigint];
  try {
    rawResult = await runMain();
  } catch (error) {
    // Interactive runs throw, but whatever was printed before the error must
    // still reach the user: carry it on the error for the evaluator to flush.
    const runError: WasmRuntimeError = toRunError(error);
    runError.prints = output;
    throw runError;
  }

  wasmExports.log(rawResult[0], rawResult[1]);
  const renderedResult = output.pop();
  if (renderedResult == null) {
    throw new Error("Main function did not produce any output");
  }

  return {
    prints: output,
    rawOutputs,
    errors,
    rawResult,
    renderedResult,
    debugFunctions,
  };
}
