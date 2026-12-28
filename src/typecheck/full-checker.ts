import { StmtNS } from "../ast-types";
import { parse } from "../parser/parser-adapter";
import { traverseAST } from "../validator";
import { topLevelNames } from "./checker";
import { PyrightClient, type LspDiagnostic, type WorkerFactory, type WorkerLike } from "./client";
import { tidy, toTypeDiagnostic, type TypeDiagnostic } from "./diagnostics";
import { toStub } from "./module-description";
import { temporaryDescriptions, type DescriptionSource } from "./modules";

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

// The last line of the `from __future__ import …` statements that start the program:
// Python wants nothing else, not even an import, before them.
function futureImportsEnd(program: StmtNS.Stmt): number {
  if (!(program instanceof StmtNS.FileInput)) return 0;
  let end = 0;
  for (const statement of program.statements) {
    if (
      statement instanceof StmtNS.FromImport &&
      statement.level === 0 &&
      statement.module.lexeme === "__future__"
    ) {
      end = statement.endToken.line;
    } else {
      break;
    }
  }
  return end;
}

/** Whether py-slang can parse the program: if it cannot, there is no check (running it reports why). */
export function isCheckable(source: string): boolean {
  return parseProgram(source) !== undefined;
}

// A module whose names have no type: any attribute, and any name imported from it, is `Any`.
const UNCHECKED_MODULE_STUB = "from typing import Any\n\ndef __getattr__(name: str) -> Any: ...\n";

// The modules that a program imports (`import rune`, `from rune import show`), not its own files.
function importedModules(program: StmtNS.Stmt): string[] {
  const modules = new Set<string>();
  traverseAST(program, node => {
    if (node instanceof StmtNS.FromImport && node.level === 0) modules.add(node.module.lexeme);
    if (node instanceof StmtNS.Import) node.names.forEach(({ name }) => modules.add(name.lexeme));
  });
  return [...modules];
}

// A program that py-slang cannot parse gets no check: running it reports the error.
function parseProgram(source: string): StmtNS.Stmt | undefined {
  try {
    return parse(source.endsWith("\n") ? source : source + "\n", { importsAnywhere: true });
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
  private readonly chunkFiles: string[] = [];
  private readonly declared = new Map<string, { chunk: number; annotation: string }>();
  private readonly bound = new Map<string, number>();
  private readonly sent: Record<FullCheckMode, number> = { strict: 0, lax: 0 };
  // Once a chunk has annotations the whole session is checked against the strict library.
  private annotated = false;
  private chunkQueue: Promise<unknown> = Promise.resolve();

  // The imports of each chunk of the session, to give the stubs of their modules to the worker.
  private readonly chunkModules: string[][] = [];
  // The modules whose stub the strict worker has been given (or has rejected): once each.
  private readonly stubbed = new Set<string>();

  /** @param descriptions what the types of a module that a program imports are (default: py-slang's own). */
  constructor(
    private readonly workerFactory: (mode: FullCheckMode) => Promise<WorkerFactory>,
    private readonly descriptions: DescriptionSource = temporaryDescriptions,
  ) {}

  // A program with annotations is checked against the declared types of the modules that it imports,
  // as a stub `rune.pyi` made from the description of the module. A module without a description, or
  // with one whose stub does not check, stays unchecked: its names have no type, and nothing is
  // reported. Programs without annotations are not given stubs, as the loose library is not given types.
  private async provideModules(client: PyrightClient, modules: readonly string[]): Promise<void> {
    for (const module of modules) {
      if (this.stubbed.has(module)) continue;
      this.stubbed.add(module);
      const description = this.descriptions(module);
      if (!description || description.module !== module) continue;
      const file = `${module.replace(/\./g, "/")}.pyi`;
      try {
        const found = await client.check(file, toStub(description));
        // A stub with an error is replaced by one that gives every name the type `Any`: the module
        // stays unchecked, as it is without a description, and no name of it is a warning.
        if (found.some(d => d.severity === 1)) await client.check(file, UNCHECKED_MODULE_STUB);
      } catch {
        // The module stays unresolved.
      }
    }
  }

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
    const strict = hasTypeAnnotations(program);
    const client = await this.client(strict ? "strict" : "lax");
    if (strict) await this.provideModules(client, importedModules(program));
    return this.advise(await client.check("main.py", source));
  }

  private advise(
    found: LspDiagnostic[],
    chunkLine: (line: number) => number | undefined = line => line,
  ): TypeDiagnostic[] {
    const advice: TypeDiagnostic[] = [];
    for (const finding of found.filter(d => (d.severity ?? 1) <= 2)) {
      const d = toTypeDiagnostic(finding);
      const line = chunkLine(d.line);
      const endLine = chunkLine(d.endLine) ?? line;
      if (line === undefined || endLine === undefined) continue;
      advice.push({
        ...d,
        line,
        endLine,
        severity: "warning",
        message: `Type warning: ${d.message}`,
      });
    }
    return tidy(advice);
  }

  // The file `chunk_<i>.py` star-imports the file of the chunk before it, which has the names of all the
  // chunks before that: a chunk that ends the program (`raise`, `error(...)`) does not make the next
  // ones unreachable, as it would in one file, and nothing that Python binds is missed (a star import
  // leaves out names that start with an underscore, as at run time). A variable that an earlier chunk
  // declared with a type is declared again, with that type, after it is imported under another name:
  // an imported name has no declared type, and `count = "many"` after `count: int = 0` must warn.
  // The imports go after the `__future__` imports, if the chunk starts with some. Returns where they
  // are in the file, to map the lines of the diagnostics back to the chunk.
  private addChunk(source: string, program: StmtNS.Stmt): { after: number; length: number } {
    const own = topLevelNames(program, source);
    const index = this.chunkFiles.length;
    const header = index === 0 ? [] : [`from .chunk_${index - 1} import *`];
    for (const [name, { chunk, annotation }] of this.declared) {
      if (own.definitions.includes(name) || own.annotations.has(name)) continue;
      header.push(
        `from .chunk_${chunk} import ${name} as __declared_${name}`,
        `${name}: ${annotation} = __declared_${name}`,
      );
    }
    // A star import leaves out the names that start with an underscore, and all but the `__all__` ones
    // once a chunk sets it; the namespace of the REPL keeps them, so they are imported by name.
    const hidesNames = this.bound.has("__all__") || own.all.includes("__all__");
    const named = new Map<number, string[]>();
    for (const [name, chunk] of this.bound) {
      if (own.definitions.includes(name) || (!hidesNames && !name.startsWith("_"))) continue;
      if (this.declared.has(name) && !own.annotations.has(name)) continue;
      named.set(chunk, [...(named.get(chunk) ?? []), name]);
    }
    for (const [chunk, names] of [...named].sort(([a], [b]) => a - b))
      header.push(`from .chunk_${chunk} import ${names.join(", ")}`);
    const after = futureImportsEnd(program);
    const lines = source.split("\n");
    this.chunkFiles.push([...lines.slice(0, after), ...header, ...lines.slice(after)].join("\n"));
    this.chunkModules.push(importedModules(program));
    for (const name of own.all) this.bound.set(name, index);
    for (const name of own.definitions) this.declared.delete(name);
    for (const [name, annotation] of own.annotations)
      this.declared.set(name, { chunk: index, annotation });
    this.annotated ||= hasTypeAnnotations(program);
    return { after, length: header.length };
  }

  /** Makes the chunks of an earlier session part of this one, without checking them. */
  restore(sources: readonly string[]): void {
    for (const source of sources) {
      const program = parseProgram(source);
      if (program) this.addChunk(source, program);
    }
  }

  /**
   * The warnings for a chunk of a REPL session, which can use the names of the chunks before it; its
   * lines are the lines of the chunk. A chunk that py-slang cannot parse has none and is not part of the
   * session: running it reports the error.
   */
  checkChunk(source: string): Promise<TypeDiagnostic[]> {
    const run = this.chunkQueue.then(() => this.checkChunkNow(source));
    this.chunkQueue = run.catch(() => undefined);
    return run;
  }

  private async checkChunkNow(source: string): Promise<TypeDiagnostic[]> {
    const program = parseProgram(source);
    if (!program) return [];
    const header = this.addChunk(source, program);
    const index = this.chunkFiles.length - 1;
    const mode: FullCheckMode = this.annotated ? "strict" : "lax";
    const client = await this.client(mode);
    for (let k = this.sent[mode]; k <= index; k++) {
      if (mode === "strict") await this.provideModules(client, this.chunkModules[k]);
      if (k < index) await client.check(`chunk_${k}.py`, this.chunkFiles[k]);
    }
    const found = await client.check(`chunk_${index}.py`, this.chunkFiles[index]);
    this.sent[mode] = index + 1;
    // The star import brings the name that this chunk defines again, with the type that it had.
    return this.advise(
      found.filter(d => !d.message.startsWith('Import symbol "')),
      line =>
        line <= header.after
          ? line
          : line > header.after + header.length
            ? line - header.length
            : undefined,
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
  // The chunks of the session that parse, in order: a checker that is started again is given them.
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
      this.drop(checker);
      return [];
    }
  }

  /**
   * The warnings for a chunk of a REPL session, which can use the names of the chunks before it; its
   * lines are the lines of the chunk. A chunk that does not parse has none and is not part of the
   * session: running it reports the error, and the chunks after it are still checked.
   */
  async chunkWarnings(chunk: string): Promise<TypeDiagnostic[]> {
    if (!parseProgram(chunk)) return [];
    const checker = this.get();
    this.session.push(chunk);
    try {
      return await checker.checkChunk(chunk);
    } catch {
      this.drop(checker);
      return [];
    }
  }

  dispose(): void {
    this.checker?.dispose();
    this.checker = undefined;
  }

  private drop(checker: FullPythonChecker): void {
    if (this.checker === checker) this.checker = undefined;
    checker.dispose();
  }

  private get(): FullPythonChecker {
    if (!this.checker) {
      this.checker = this.start();
      this.checker.restore(this.session);
    }
    return this.checker;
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
