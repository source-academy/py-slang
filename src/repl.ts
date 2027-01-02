/**
 * Standalone CLI for py-slang.
 *
 * Usage:
 *   yarn build:repl && yarn repl <file.py> [-v <1-4>]
 *   yarn repl <file.py> --concurrent -v 3
 *   yarn repl <file.py> --engine pynter --pynter <path-to-pynter-runner-binary> -v 3
 *   yarn repl <file.py> --engine pvml [-v <1-4>]
 *   yarn repl <file.py> --engine py2js [-v <1-4>]
 *   yarn repl <file.py> --engine wasm [-v <1-4>]
 *   yarn repl <file.py> --engine estepper [-v <3-4>] [--trace]
 *   yarn repl <file.py> --engine full-estepper [--trace]
 *
 * Runs a SICPy program through one of five engines:
 *   - cse (default): the tree-walking CSE evaluator.
 *   - pynter: compiles to PVML bytecode and executes it on a native Pynter
 *     `runner` binary (https://github.com/source-academy/pynter, built
 *     separately via CMake). Pynter is a fork of Sinter
 *     (https://github.com/source-academy/sinter) kept as a separate project
 *     so that Python-specific VM semantics don't risk destabilizing Sinter,
 *     which remains the fallback engine for the Source curriculum. Only
 *     supports §3 (-v 3), and requires --pynter <path>.
 *   - pvml: compiles to PVML bytecode and executes it directly on
 *     PVMLInterpreter, the pure-TypeScript "PVML-in-browser" VM (no WASM, no
 *     native binary — the same engine PyPvmlEvaluator1..4 use in the
 *     Conductor pathway). Supports all four SICPy chapters (-v 1-4).
 *   - py2js: compiles to JavaScript and runs it directly (src/engines/py2js)
 *     — the same engine Py2JsEvaluator1..4 use in the Conductor pathway.
 *     Supports all four SICPy chapters (-v 1-4). Runs in sync mode (via
 *     runCodePy2Js), so a program with a local import (`from .foo import x`)
 *     is not supported from this CLI — only Py2JsSession's dual/async mode
 *     handles those.
 *   - wasm: compiles to an actual WebAssembly module (src/engines/wasm) and
 *     runs it via Node's built-in WebAssembly support — the same compiler
 *     PyWasmEvaluator1..4 use in the Conductor pathway. Supports all four
 *     SICPy chapters (-v 1-4).
 *   - estepper: the environment stepper (src/conductor/estepper), the engine
 *     behind PyEStepperEvaluator3/4 — the program's output, or with --trace
 *     every step's explanation followed by the output. Chapters 3-4 only.
 *
 *   - full-estepper: the environment stepper for full Python
 *     (src/conductor/full-estepper), which is not connected to the playground yet: the program's
 *     output, or with --trace every step's explanation followed by the output. Python's own
 *     semantics (no sublanguage restrictions, so -v does not apply), for the subset that the
 *     engine supports so far; anything else stops the program with a NotImplementedError.
 *
 * The engine can also be set via the PY_SLANG_ENGINE environment variable
 * (e.g. `PY_SLANG_ENGINE=pvml yarn repl file.py`); an explicit --engine flag
 * takes precedence over it.
 *
 * Writes output to stdout. Variant maps to SICPy chapter (1–4); defaults to 4.
 */

import { readFileSync } from "fs";
import { Command } from "commander";
import { runCodePy2Js } from "./engines/py2js";
import { DEFAULT_STEP_LIMIT, runEStepper } from "./conductor/estepper/getSteps";
import { runFullEStepper } from "./conductor/full-estepper/run";
import { compileToWasmAndRun } from "./engines/wasm";
import { WASM_GROUPS } from "./engines/wasm/groups";
import { parse } from "./parser";
import { runCodePvml, runCodePvmlInterpreter } from "./pvml-runner";
import { runCode } from "./runner";

type Engine = "cse" | "pynter" | "pvml" | "py2js" | "wasm" | "estepper" | "full-estepper";

const ENGINES: Engine[] = ["cse", "pynter", "pvml", "py2js", "wasm", "estepper", "full-estepper"];

interface ReplOptions {
  variant: string;
  engine: Engine;
  pynter?: string;
  trace?: boolean;
  concurrent?: boolean;
}

async function runEStepperCli(code: string, variant: number, trace: boolean): Promise<string> {
  if (variant !== 3 && variant !== 4) {
    process.stderr.write(`--engine estepper supports chapters 3-4 only (got -v ${variant}).\n`);
    process.exit(1);
  }
  const script = code.endsWith("\n") ? code : code + "\n";
  const run = await runEStepper(parse(script), script, variant);
  const traceText = trace
    ? run.steps
        // The explanations of the start, after and final steps tell the whole story.
        .filter(step => step.markers?.[0]?.redexType !== "beforeMarker")
        .map(step => (step.markers?.[0]?.explanation ?? "") + "\n")
        .join("")
    : "";
  if (run.error !== undefined) {
    throw Object.assign(new Error(run.error), { output: traceText + run.output });
  }
  if (run.truncated) {
    throw Object.assign(
      new Error(
        run.truncatedBy === "memory"
          ? "Stopped: the steps of the program use too much memory"
          : `Stopped: the program has more than ${DEFAULT_STEP_LIMIT} steps`,
      ),
      { output: traceText + run.output },
    );
  }
  return traceText + run.output;
}

function runFullEStepperCli(code: string, trace: boolean): string {
  // TODO(#590): without --trace this should use `evaluate`, which builds no snapshots.
  const run = runFullEStepper(code);
  // The explanations of the start, after and final steps tell the whole story: step 0, and then
  // the step before and the step after each contraction (the odd ones are the "before" steps).
  const traceText = trace
    ? run.steps
        .filter((_, i) => i % 2 === 0)
        .map(step => `${step.explanation}\n`)
        .join("")
    : "";
  if (run.error !== null) {
    throw Object.assign(new Error(`${run.error.kind}: ${run.error.message}`), {
      output: traceText + run.output,
    });
  }
  if (run.truncated) {
    throw Object.assign(new Error("Stopped: the program has too many steps"), {
      output: traceText + run.output,
    });
  }
  return traceText + run.output;
}

async function runWasm(code: string, variant: number): Promise<string> {
  const groups = WASM_GROUPS[variant];
  if (!groups) {
    process.stderr.write(
      `--engine wasm currently supports chapters 1-4 only (got -v ${variant}).\n`,
    );
    process.exit(1);
  }
  const { errors, prints } = await compileToWasmAndRun(code, false, { chapter: variant, groups });
  const output = prints.map(p => p + "\n").join("");
  if (errors.length > 0) {
    throw Object.assign(new Error(errors.map(e => e.message).join("\n")), { output });
  }
  return output;
}

async function runFile(filename: string, opts: ReplOptions): Promise<void> {
  let code: string;
  try {
    code = readFileSync(filename, "utf-8");
  } catch {
    process.stderr.write(`Cannot read file: ${filename}\n`);
    process.exit(1);
  }

  const variant = parseInt(opts.variant, 10);

  if (opts.engine === "pynter" && !opts.pynter) {
    process.stderr.write(
      "--engine pynter requires --pynter <path>, pointing at a built native Pynter `runner`" +
        " binary (see https://github.com/source-academy/pynter#build-locally). To run PVML" +
        " bytecode without a native binary, use --engine pvml instead.\n",
    );
    process.exit(1);
  }

  if (opts.engine === "pynter" && variant !== 3) {
    process.stderr.write(
      `--engine pynter only supports SICPy §3 (got -v ${opts.variant}). Pass -v 3, use --engine pvml (supports §1-4), or drop --engine to use the CSE evaluator instead.\n`,
    );
    process.exit(1);
  }

  if (opts.concurrent && (opts.engine !== "cse" || variant !== 3)) {
    process.stderr.write("--concurrent needs the CSE evaluator and SICPy §3: pass -v 3.\n");
    process.exit(1);
  }

  try {
    const output =
      opts.engine === "pynter"
        ? await runCodePvml(code, variant, { pynterPath: opts.pynter! })
        : opts.engine === "pvml"
          ? await runCodePvmlInterpreter(code, variant)
          : opts.engine === "py2js"
            ? runCodePy2Js(code, variant).output
            : opts.engine === "wasm"
              ? await runWasm(code, variant)
              : opts.engine === "estepper"
                ? await runEStepperCli(code, variant, opts.trace ?? false)
                : opts.engine === "full-estepper"
                  ? runFullEStepperCli(code, opts.trace ?? false)
                  : await runCode(code, variant, { concurrent: opts.concurrent });
    process.stdout.write(output);
  } catch (e) {
    // Show what the program printed before it failed, then the error.
    const partial = (e as { output?: unknown })?.output;
    if (typeof partial === "string") process.stdout.write(partial);
    process.stderr.write((e instanceof Error ? e.message : String(e)) + "\n");
    // Not process.exit(): it can truncate pending piped stdout, i.e. the partial output above.
    process.exitCode = 1;
  }
}

const envEngine = process.env.PY_SLANG_ENGINE;

const program = new Command()
  .name("py-slang")
  .description(
    "Run SICPy programs using the py-slang CSE, Pynter, PVML, py2js, WASM or e-stepper evaluator",
  )
  .argument("<file>", "SICPy source file to evaluate")
  .option("-v, --variant <number>", "SICPy chapter/variant (1–4)", "4")
  .option(
    "-e, --engine <name>",
    "Execution engine: cse, pynter, pvml, py2js, wasm, estepper, or full-estepper (default: $PY_SLANG_ENGINE, or cse)",
    envEngine ?? "cse",
  )
  .option(
    "--pynter <path>",
    "Path to a native Pynter `runner` binary (required for --engine pynter, which only supports -v 3)",
  )
  .option(
    "--trace",
    "With --engine estepper or full-estepper: print every step's explanation before the output",
  )
  .option("--concurrent", "Run Python §3 Concurrent, which has threads (requires -v 3)")
  .action(async (file: string, opts: ReplOptions) => {
    if (!ENGINES.includes(opts.engine)) {
      process.stderr.write(
        `Invalid engine: ${opts.engine}. Expected one of: ${ENGINES.join(", ")}.\n`,
      );
      process.exit(1);
    }
    await runFile(file, opts);
  });

program.parse();
