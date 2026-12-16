import { StmtNS } from "../ast-types";
import { parse } from "../parser/parser-adapter";
import { traverseAST } from "../validator";
import { PyrightClient, type WorkerFactory, type WorkerLike } from "./client";
import { tidy, toTypeDiagnostic, type TypeDiagnostic } from "./diagnostics";

/** Which library the program is checked against: see {@link FullPythonChecker}. */
export type FullCheckMode = "strict" | "lax";

/** Where the workers of the Full Python type check are published: next to the evaluators. */
export const FULL_PY_CHECKER_URLS: Record<FullCheckMode, string> = {
  strict: "https://source-academy.github.io/py-slang/FullPythonChecker.js",
  lax: "https://source-academy.github.io/py-slang/FullPythonCheckerLax.js",
};

/** Whether the program has a type annotation: of a parameter, of a result, or of a variable. */
export function hasTypeAnnotations(program: StmtNS.Stmt): boolean {
  let found = false;
  traverseAST(program, node => {
    if (
      node instanceof StmtNS.AnnAssign ||
      (node instanceof StmtNS.FunctionDef &&
        (node.returns !== null || node.parameters.some(p => p.annotation !== undefined)))
    )
      found = true;
  });
  return found;
}

/** The program, or nothing if py-slang cannot parse it: running it reports why. */
function parseProgram(source: string): StmtNS.Stmt | undefined {
  try {
    return parse(source.endsWith("\n") ? source : source + "\n");
  } catch {
    return undefined;
  }
}

/**
 * The type check of Full Python: pyright, in a worker. Everything it finds is advisory: a program that
 * CPython runs runs here, so a finding is a warning ("Type warning: …") and never stops the run.
 *
 * A program with annotations is checked against the declared types of the library (Pair, LList,
 * `head(5)` is a mistake); a program without is checked against a loose library, where each function
 * has its name and arity but takes and returns anything, because pyright infers what correct dynamic
 * code does not satisfy (a pair used as a list). The two libraries are two workers
 * (src/typecheck/bundler/full.ts), and a worker is started when a program needs it.
 */
export class FullPythonChecker {
  private readonly clients: Partial<Record<FullCheckMode, Promise<PyrightClient>>> = {};

  constructor(private readonly workerFactory: (mode: FullCheckMode) => Promise<WorkerFactory>) {}

  private client(mode: FullCheckMode): Promise<PyrightClient> {
    const existing = this.clients[mode];
    if (existing) return existing;
    const started = this.workerFactory(mode).then(factory => PyrightClient.start(factory));
    this.clients[mode] = started;
    started.catch(() => {
      if (this.clients[mode] === started) delete this.clients[mode];
    });
    return started;
  }

  /** Starts the worker for the unannotated programs, which most programs are, so that it is ready for the first run. */
  preload(): void {
    this.client("lax").catch(() => undefined);
  }

  /**
   * The warnings for a program (the file the student wrote; lines count from 1). A program that py-slang
   * cannot parse has none: running it reports the error.
   */
  async check(source: string): Promise<TypeDiagnostic[]> {
    const program = parseProgram(source);
    if (!program) return [];
    const client = await this.client(hasTypeAnnotations(program) ? "strict" : "lax");
    const found = await client.check("main.py", source);
    return tidy(
      found
        .filter(d => (d.severity ?? 1) <= 2)
        .map(d => toTypeDiagnostic(d))
        .map(d => ({ ...d, severity: "warning" as const, message: `Type warning: ${d.message}` })),
    );
  }

  dispose(): void {
    for (const client of Object.values(this.clients))
      client.then(c => c.dispose()).catch(() => undefined);
  }
}

/**
 * The checker for the evaluator: never delays or stops a run. `warnings` gives none if the checker
 * could not be started or failed, and a failed checker is started again by the next call.
 */
export class LazyFullChecker {
  private checker?: FullPythonChecker;
  /** The chunks of the session that parse, in order: a later chunk uses their names. */
  private readonly session: string[] = [];

  constructor(private readonly start: () => FullPythonChecker) {}

  preload(): void {
    this.get().preload();
  }

  async warnings(source: string): Promise<TypeDiagnostic[]> {
    const checker = this.get();
    try {
      return await checker.check(source);
    } catch {
      if (this.checker === checker) this.checker = undefined;
      checker.dispose();
      return [];
    }
  }

  /**
   * The warnings for a chunk of a REPL session, checked together with the chunks before it so that it
   * can use their names; positions are positions in the chunk. A chunk that does not parse has none and
   * is not part of the session: running it reports the error, and the chunks after it are still checked.
   */
  async chunkWarnings(chunk: string): Promise<TypeDiagnostic[]> {
    if (!parseProgram(chunk)) return [];
    const before = this.session.join("\n");
    const offset = before === "" ? 0 : before.split("\n").length;
    this.session.push(chunk.replace(/\n$/, ""));
    const found = await this.warnings(before === "" ? chunk : `${before}\n${chunk}`);
    return found
      .filter(d => d.line > offset)
      .map(d => ({ ...d, line: d.line - offset, endLine: Math.max(1, d.endLine - offset) }));
  }

  private get(): FullPythonChecker {
    return (this.checker ??= this.start());
  }
}

/**
 * Starts the checker in a browser (or a web worker, as an evaluator is): the worker's script is
 * fetched when a program needs it and run from a `blob:` URL, as {@link startBrowserChecker} does.
 */
export function browserFullPythonChecker(
  urls: Record<FullCheckMode, string> = FULL_PY_CHECKER_URLS,
): FullPythonChecker {
  return new FullPythonChecker(async mode => {
    const response = await fetch(urls[mode]);
    if (!response.ok) throw new Error(`${urls[mode]}: HTTP ${response.status}`);
    const script = await response.text();
    const blob = URL.createObjectURL(new Blob([script], { type: "text/javascript" }));
    return () => new Worker(blob) as unknown as WorkerLike;
  });
}
