/**
 * The differential probe: runs small Python programs on CPython and on every engine of the chapters
 * 1-4 (through `dist/repl.cjs`) and classifies where an engine's result differs from CPython's.
 */

import { spawn, spawnSync } from "child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { cpython, cpythonAvailable } from "../full-estepper/cpython";

export { cpythonAvailable };

export const ENGINES = ["cse", "pvml", "py2js", "wasm", "estepper"] as const;
export type Engine = (typeof ENGINES)[number];

/**
 * `same`: the output is CPython's, and the program fails exactly when CPython's fails.
 * `rejected`: the engine refuses a program that CPython runs, with a message about names, types or
 * the sublanguage: probably the restriction of a chapter.
 * `DIFF`: anything else.
 */
export type Class = "same" | "rejected" | "DIFF";

export interface Program {
  name: string;
  code: string;
}

export interface Result {
  output: string;
  /** The last line of stderr of a run that failed, or `TIMEOUT`. */
  error: string | null;
}

/** `Class`, optionally followed by an issue (`DIFF #580`): the known differences. */
export type Baseline = Record<string, Partial<Record<Engine, string>>>;

export const REPL = join(__dirname, "../../../dist/repl.cjs");
export const PROGRAMS = join(__dirname, "programs");
export const BASELINE = join(__dirname, "baseline.json");

export const chapter = 4;

export function loadPrograms(): Program[] {
  return readdirSync(PROGRAMS)
    .filter(file => file.endsWith(".json"))
    .sort()
    .flatMap(file => JSON.parse(readFileSync(join(PROGRAMS, file), "utf8")) as Program[]);
}

export function loadBaseline(): Baseline {
  return JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline;
}

export function saveBaseline(baseline: Baseline): void {
  writeFileSync(BASELINE, JSON.stringify(baseline, null, 2) + "\n");
}

export function classOf(entry: string | undefined): string {
  return (entry ?? "").split(" ")[0];
}

const SPLIT_PRINTS = `
import ast, sys
tree = ast.parse(sys.stdin.read())
body = []
for st in tree.body:
    call = st.value if isinstance(st, ast.Expr) else None
    if isinstance(call, ast.Call) and getattr(call.func, "id", None) == "print" and len(call.args) > 1:
        body += [ast.Expr(ast.Call(ast.Name("print", ast.Load()), [a], [])) for a in call.args]
    else:
        body.append(st)
tree.body = body
ast.fix_missing_locations(tree)
print(ast.unparse(tree))
`;

/** The print of the wasm engine takes one argument: a top-level `print(a, b)` becomes two prints. */
function splitPrints(code: string): string {
  const result = spawnSync("python3", ["-I", "-c", SPLIT_PRINTS], {
    input: code,
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout : code;
}

export function runEngine(engine: Engine, program: Program, directory: string): Promise<Result> {
  const file = join(directory, `${engine}-${Math.abs(hash(program.name))}.py`);
  const code = engine === "wasm" ? splitPrints(program.code) : program.code;
  writeFileSync(file, code + "\n");
  return new Promise(resolve => {
    const child = spawn(
      process.execPath,
      ["--experimental-wasm-jspi", REPL, file, "--engine", engine, "-v", String(chapter)],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    let stderr = "";
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ output: "", error: "TIMEOUT" });
    }, 40_000);
    child.on("close", status => {
      clearTimeout(timer);
      const lines = stderr.trim().split("\n").filter(Boolean);
      const failed = status !== 0 || stderr.trim() !== "";
      resolve({ output, error: failed ? (lines.at(-1) ?? `exit ${status}`) : null });
    });
  });
}

function hash(text: string): number {
  let h = 0;
  for (const c of text) h = (Math.imul(h, 31) + c.charCodeAt(0)) | 0;
  return h;
}

const REJECTION = /Perhaps you meant|is not defined|not defined/;
const SUBLANGUAGE =
  /not supported|Unsupported|unsupported|not allowed|only|SyntaxError: |FeatureNotSupported|must be|Expected|of the correct type|bad operand type|expected a boolean operand/;

const words = (text: string) => text.split(/\s+/).filter(Boolean);

/** An engine that refuses a program only when it reaches the operation has printed what came before. */
function isPrefix(output: string, of: string): boolean {
  const got = words(output);
  const all = words(of);
  return got.length <= all.length && got.every((word, i) => word === all[i]);
}

export function classify(
  expected: { output: string; error: string | null },
  got: Result,
  loose: boolean,
): Class {
  const sameFailure = (expected.error === null) === (got.error === null);
  if (loose && sameFailure && words(got.output).join(" ") === words(expected.output).join(" ")) {
    return "same";
  }
  if (got.output === expected.output && sameFailure) return "same";
  if (
    expected.error === null &&
    got.error &&
    (REJECTION.test(got.error) || SUBLANGUAGE.test(got.error)) &&
    isPrefix(got.output, expected.output)
  ) {
    return "rejected";
  }
  return "DIFF";
}

export interface Row {
  cpython: { output: string; error: string | null };
  engines: Record<Engine, { class: Class; result: Result }>;
}

/** Runs every program on CPython and on the given engines, `parallel` processes at a time. */
export async function probe(
  programs: Program[],
  engines: readonly Engine[] = ENGINES,
  parallel = 8,
): Promise<Map<string, Row>> {
  const directory = mkdtempSync(join(tmpdir(), "cpython-probe-"));
  try {
    const rows = new Map<string, Row>();
    for (const program of programs) {
      rows.set(program.name, {
        cpython: cpython(program.code),
        engines: {} as Row["engines"],
      });
    }
    const jobs = programs.flatMap(program => engines.map(engine => ({ program, engine })));
    let next = 0;
    const worker = async () => {
      for (let job = jobs[next++]; job; job = jobs[next++]) {
        const result = await runEngine(job.engine, job.program, directory);
        const row = rows.get(job.program.name)!;
        row.engines[job.engine] = {
          class: classify(row.cpython, result, job.engine === "wasm"),
          result,
        };
      }
    };
    await Promise.all(Array.from({ length: parallel }, worker));
    return rows;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
