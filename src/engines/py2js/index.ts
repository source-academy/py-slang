import type { BaseDataVisualizerRunnerPlugin } from "@sourceacademy/runner-data-visualizer";
import { StmtNS } from "../../ast-types";
import { GenericDataHandler } from "../../modules/dataHandler";
import type { ModuleDataHandler } from "../../modules/dataHandlerTypes";
import { CHAPTER_GROUPS } from "../../stdlib/groups";
import { bundleLocalImportsWithSourceMap } from "../../modules/localImports";
import { MappedSource } from "../../modules/mappedSource";
import {
  projectSourceDiagnostic,
  rememberDiagnosticSource,
  type DiagnosticSource,
  type SourceDiagnostic,
} from "../../errors/sourceDiagnostics";
import { parse } from "../../parser";
import { Resolver } from "../../resolver";
import type { Group } from "../../stdlib/utils";
import { makeValidatorsForChapter } from "../../validator";
import { CompileMode, compileProgram, Py2JsCompileError } from "./compiler";
import { RECURSION_ERROR_MESSAGE, isStackOverflow } from "../../errors/recursion";
import { hasImports, loadChunkImports } from "./moduleInterop";
import {
  type Py2JsSourceContext,
  type Py2JsCallSource,
  annotateHostFunction,
  Py2JsRuntime,
  Py2JsRuntimeError,
  PyValue,
} from "./runtime";
import { bridgeStdlibGroups } from "./stdlibBridge";

const SUPPORTED_CHAPTERS = [1, 2, 3, 4];

export { Py2JsCompileError, Py2JsRuntime, Py2JsRuntimeError };
export type { CompileMode, PyValue };

/** Distinguishes parse, analysis, and runtime failures, including partial output. */
export class Py2JsRunError extends Error {
  readonly fileName?: string;
  readonly line?: number;
  readonly col?: number;
  constructor(
    public readonly kind: "parse" | "analysis" | "runtime",
    message: string,
    /** Output produced before the failure. */
    public readonly output: string = "",
    diagnostic?: SourceDiagnostic,
  ) {
    super(message);
    this.name = "Py2JsRunError";
    this.fileName = diagnostic?.fileName;
    this.line = diagnostic?.line;
    this.col = diagnostic?.column;
  }
}

export interface RunPy2JsOptions {
  /** Extra bindings override native builtins; a factory receives the initialized runtime. */
  extraBuiltins?: Record<string, PyValue> | ((rt: Py2JsRuntime) => Record<string, PyValue>);
  /** Local imports by absolute path, used when fileGetter is absent. */
  files?: Record<string, string>;
  /** Resolves local imports on demand, taking precedence over files. */
  fileGetter?: (path: string) => Promise<string | undefined>;
  /** Absolute entrypoint path for relative imports; defaults to /main.py. */
  entrypointFilePath?: string;
}

export interface RunPy2JsResult {
  output: string;
}

function createSourceContext(
  source: DiagnosticSource,
  onCall: (start: number, end: number, callee: PyValue) => void,
): Py2JsSourceContext {
  const tails = new Map<number, Map<number, Py2JsCallSource>>();
  const context: Py2JsSourceContext = {
    setCurrentCall: onCall,
    tailSource(start, end) {
      let ends = tails.get(start);
      if (!ends) {
        ends = new Map();
        tails.set(start, ends);
      }
      let call = ends.get(end);
      if (!call) {
        call = { context, start, end };
        ends.set(end, call);
      }
      return call;
    },
    recordError(error, start, end, callee) {
      const native = typeof callee === "function" && callee.pyBuiltin === true;
      rememberDiagnosticSource(error, source, native ? { start, end } : undefined);
    },
  };
  return context;
}

function toFileGetter(
  options: Pick<RunPy2JsOptions, "files" | "fileGetter">,
): (path: string) => Promise<string | undefined> {
  if (options.fileGetter) return options.fileGetter;
  const files = options.files ?? {};
  return path => Promise.resolve(files[path]);
}

function hasLocalImports(statements: StmtNS.Stmt[]): boolean {
  return statements.some(s => s.kind === "FromImport" && (s as StmtNS.FromImport).level > 0);
}

function formatCaughtError(e: unknown): string {
  if (isStackOverflow(e)) return RECURSION_ERROR_MESSAGE;
  const diagnostic = projectSourceDiagnostic(e);
  if (diagnostic) return diagnostic.message;
  if (!(e instanceof Error)) return String(e);
  return /^[A-Za-z]+: /.test(e.message) ? e.message : `${e.name}: ${e.message}`;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (rt: Py2JsRuntime, source?: Py2JsSourceContext) => Promise<void>;

function compileScript(
  rt: Py2JsRuntime,
  script: string,
  variant: number,
  mode: CompileMode,
): string {
  let ast;
  try {
    ast = parse(script);
  } catch (e: unknown) {
    throw new Py2JsRunError("parse", String((e as { message?: string })?.message ?? e));
  }

  const priorGlobals = Object.keys(rt.globals);

  const resolver = new Resolver(
    script,
    ast,
    makeValidatorsForChapter(variant),
    [],
    Object.keys(rt.builtins),
    priorGlobals,
  );
  const errors = resolver.resolve(ast);
  if (errors.length > 0) {
    throw new Py2JsRunError("analysis", errors.map(e => e.message).join("\n"));
  }

  try {
    return compileProgram(ast, Object.keys(rt.builtins), { mode, repl: { priorGlobals } });
  } catch (e: unknown) {
    if (e instanceof Py2JsCompileError) throw new Py2JsRunError("analysis", e.message);
    throw e;
  }
}

function setupRuntime(
  code: string,
  variant: number,
  options: RunPy2JsOptions,
): { rt: Py2JsRuntime; script: string } {
  if (!SUPPORTED_CHAPTERS.includes(variant)) {
    throw new Py2JsRunError(
      "parse",
      `py2js currently supports chapters ${SUPPORTED_CHAPTERS.join("-")} only (got ${variant})`,
    );
  }

  const rt = new Py2JsRuntime(variant >= 3);
  const script = code.endsWith("\n") ? code : code + "\n";
  const groups = CHAPTER_GROUPS[variant] ?? [];

  rt.builtins.__program__ = code;

  const bridged = bridgeStdlibGroups(rt, groups, script, variant);
  for (const [name, value] of Object.entries(bridged)) {
    if (!(name in rt.builtins)) rt.builtins[name] = value;
  }
  const extra = options.extraBuiltins;
  const extraResolved = typeof extra === "function" ? extra(rt) : (extra ?? {});
  for (const [name, value] of Object.entries(extraResolved)) {
    rt.builtins[name] = annotateHostFunction(name, value);
  }

  const preludeText = groups
    .map(g => g.prelude ?? "")
    .filter(p => p.trim())
    .join("\n");
  if (preludeText.trim()) {
    const preludeJs = compileScript(rt, preludeText + "\n", variant, "dual");

    rt.compilingPrelude = true;
    try {
      new Function("__py", preludeJs)(rt);
    } catch (e: unknown) {
      throw new Py2JsRunError("runtime", formatCaughtError(e));
    } finally {
      rt.compilingPrelude = false;
    }
  }

  return { rt, script };
}

function prepare(
  code: string,
  variant: number,
  mode: CompileMode,
  options: RunPy2JsOptions,
): { rt: Py2JsRuntime; js: string } {
  const { rt, script } = setupRuntime(code, variant, options);
  const js = compileScript(rt, script, variant, mode);
  return { rt, js };
}

async function prepareDual(
  code: string,
  variant: number,
  options: RunPy2JsOptions,
): Promise<{ rt: Py2JsRuntime; js: string; source?: DiagnosticSource }> {
  const { rt, script } = setupRuntime(code, variant, options);

  let ast;
  try {
    ast = parse(script);
  } catch (e: unknown) {
    throw new Py2JsRunError("parse", String((e as { message?: string })?.message ?? e));
  }

  let effectiveScript = script;
  let source: DiagnosticSource | undefined;
  if (hasLocalImports(ast.statements)) {
    const entrypointFilePath = options.entrypointFilePath ?? "/main.py";
    try {
      const mapped = await bundleLocalImportsWithSourceMap(
        script,
        entrypointFilePath,
        toFileGetter(options),
        variant,
      );
      effectiveScript = mapped.text;
      source = { map: mapped, bundled: true };
    } catch (e: unknown) {
      throw new Py2JsRunError(
        "analysis",
        projectSourceDiagnostic(e)?.message ?? (e as Error)?.message ?? String(e),
        "",
        projectSourceDiagnostic(e),
      );
    }
    rt.builtins.__program__ = effectiveScript;
    try {
      ast = parse(effectiveScript);
    } catch (e: unknown) {
      if (source) rememberDiagnosticSource(e, { ...source, generatedFailure: true });
      throw new Py2JsRunError(
        "parse",
        projectSourceDiagnostic(e)?.message ?? String((e as { message?: string })?.message ?? e),
        "",
        projectSourceDiagnostic(e),
      );
    }
  }

  const priorGlobals = Object.keys(rt.globals);
  const resolver = new Resolver(
    effectiveScript,
    ast,
    makeValidatorsForChapter(variant),
    [],
    Object.keys(rt.builtins),
    priorGlobals,
  );
  const errors = resolver.resolve(ast);
  if (errors.length > 0) {
    for (const error of errors) if (source) rememberDiagnosticSource(error, source);
    throw new Py2JsRunError(
      "analysis",
      errors.map(error => projectSourceDiagnostic(error)?.message ?? error.message).join("\n"),
      "",
      errors.length === 1 ? projectSourceDiagnostic(errors[0]) : undefined,
    );
  }

  try {
    const js = compileProgram(ast, Object.keys(rt.builtins), {
      mode: "dual",
      sourceContext: source !== undefined,
      repl: { priorGlobals },
    });
    return { rt, js, source };
  } catch (e: unknown) {
    if (e instanceof Py2JsCompileError) throw new Py2JsRunError("analysis", e.message);
    throw e;
  }
}

/** Runs synchronously and returns printed output; failures throw Py2JsRunError. */
export function runCodePy2Js(
  code: string,
  variant: number,
  options: RunPy2JsOptions = {},
): RunPy2JsResult {
  const { rt, js } = prepare(code, variant, "sync", options);
  try {
    new Function("__py", js)(rt);
  } catch (e: unknown) {
    throw new Py2JsRunError(
      "runtime",

      formatCaughtError(e),
      rt.output.join(""),
    );
  }
  return { output: rt.output.join("") };
}

/** Runs with asynchronous module calls and synchronous callback implementations. */
export async function runCodePy2JsDual(
  code: string,
  variant: number,
  options: RunPy2JsOptions = {},
): Promise<RunPy2JsResult> {
  const { rt, js, source } = await prepareDual(code, variant, options);
  const context =
    source && createSourceContext(source, (start, end) => rt.setCurrentCall(start, end));
  try {
    await new AsyncFunction("__py", "__source", js)(rt, context);
  } catch (e: unknown) {
    if (source) rememberDiagnosticSource(e, source);
    throw new Py2JsRunError(
      "runtime",

      formatCaughtError(e),
      rt.output.join(""),
      projectSourceDiagnostic(e),
    );
  }
  return { output: rt.output.join("") };
}

export interface Py2JsSessionOptions extends RunPy2JsOptions {
  /** May rewrite or reject a parsed chunk; its returned callback commits the validated chunk. */
  beforeValidation?: (
    script: string,
    ast: StmtNS.FileInput,
  ) => void | (() => void) | Promise<void | (() => void)>;

  onOutput?: (line: string) => void;
  /** Reports changes in pending asynchronous work to the host. */
  onPendingWorkChange?: (delta: 1 | -1) => void;
  /** Module value handling shared with the host; defaults to an isolated handler. */
  dataHandler?: ModuleDataHandler;
  /** Resolves input from the host; absent input support raises a runtime error. */
  requestInput?: (prompt?: string) => Promise<string>;
  /** Receives draw_data calls when visualization is available. */
  dataVisualizer?: BaseDataVisualizerRunnerPlugin<PyValue>;
}

/** Runs chunks in a shared global environment; later chunks can redefine earlier bindings. */
export class Py2JsSession {
  readonly rt: Py2JsRuntime;
  private readonly variant: number;
  private readonly groups: Group[];
  private readonly dataHandler: ModuleDataHandler;

  private entrypointFilePath: string;
  private editorSource?: { fileName: string; source: string };

  private readonly fileGetter: (path: string) => Promise<string | undefined>;
  private preludeLoaded = false;
  private readonly beforeValidation?: Py2JsSessionOptions["beforeValidation"];

  constructor(variant: number, options: Py2JsSessionOptions = {}) {
    if (!SUPPORTED_CHAPTERS.includes(variant)) {
      throw new Py2JsRunError(
        "parse",
        `py2js currently supports chapters ${SUPPORTED_CHAPTERS.join("-")} only (got ${variant})`,
      );
    }
    this.variant = variant;
    this.groups = CHAPTER_GROUPS[variant] ?? [];
    this.dataHandler = options.dataHandler ?? new GenericDataHandler(variant);
    this.entrypointFilePath = options.entrypointFilePath ?? "/main.py";
    this.beforeValidation = options.beforeValidation;
    this.fileGetter = toFileGetter(options);
    this.rt = new Py2JsRuntime(variant >= 3);
    this.rt.onCurrentCall = (start, end) => this.dataHandler.setCurrentCallLocation(start, end);
    this.rt.onOutput = options.onOutput;
    this.rt.onPendingWorkChange = options.onPendingWorkChange;
    this.rt.requestInput = options.requestInput;

    const bridged = bridgeStdlibGroups(this.rt, this.groups, "", variant, options.dataVisualizer);
    for (const [name, value] of Object.entries(bridged)) {
      if (!(name in this.rt.builtins)) this.rt.builtins[name] = value;
    }
    const extra = options.extraBuiltins;
    const extraResolved = typeof extra === "function" ? extra(this.rt) : (extra ?? {});
    for (const [name, value] of Object.entries(extraResolved)) {
      this.rt.builtins[name] = annotateHostFunction(name, value);
    }
  }

  /** Sets the absolute entrypoint path; optional editor text permits matching diagnostic highlights. */
  setEntrypointFilePath(path: string, source?: string): void {
    this.entrypointFilePath = path;
    this.editorSource =
      source === undefined
        ? undefined
        : { fileName: path, source: source.endsWith("\n") ? source : source + "\n" };
  }

  /** Gives original-file diagnostics without changing the thrown exception. Owner supplies the context for a diagnostic in an error collection. */
  sourceDiagnostic(error: unknown, owner: unknown = error): SourceDiagnostic | undefined {
    return projectSourceDiagnostic(error, this.editorSource, owner);
  }

  private setProgramText(text: string): void {
    this.rt.builtins.__program__ = text;
  }

  async runChunk(code: string): Promise<void> {
    try {
      await this.runChunkWithPrelude(code);
    } catch (e: unknown) {
      if (isStackOverflow(e))
        throw new Py2JsRuntimeError("RecursionError", RECURSION_ERROR_MESSAGE);
      throw e;
    }
  }

  private async runChunkWithPrelude(code: string): Promise<void> {
    if (!this.preludeLoaded) {
      this.preludeLoaded = true;
      const preludeText = this.groups
        .map(g => g.prelude ?? "")
        .filter(p => p.trim())
        .join("\n");
      if (preludeText.trim()) {
        this.rt.compilingPrelude = true;
        try {
          await this.runChunkInternal(preludeText);
        } finally {
          this.rt.compilingPrelude = false;
        }
      }
    }
    await this.runChunkInternal(code);
  }

  private async runChunkInternal(code: string): Promise<void> {
    let script = code.endsWith("\n") ? code : code + "\n";
    let ast = parse(script);

    let mapped = MappedSource.file(this.entrypointFilePath, script);
    const bundled = hasLocalImports(ast.statements);
    if (bundled) {
      mapped = await bundleLocalImportsWithSourceMap(
        script,
        this.entrypointFilePath,
        this.fileGetter,
        this.variant,
        new Set(Object.keys(this.rt.globals)),
      );
      script = mapped.text;
      try {
        ast = parse(script);
      } catch (error) {
        rememberDiagnosticSource(error, { map: mapped, bundled: true, generatedFailure: true });
        throw error;
      }
    }

    const source: DiagnosticSource = { map: mapped, bundled };
    const context = createSourceContext(source, (start, end, callee) => {
      if (typeof callee !== "function" || (!callee.pyBuiltin && !callee.moduleClosure)) return;
      this.dataHandler.setCurrentSource(mapped.text);
      this.dataHandler.setCurrentCallLocation(start, end);
    });
    try {
      const accepted = this.rt.compilingPrelude
        ? undefined
        : await this.beforeValidation?.(script, ast);

      this.dataHandler.setCurrentSource(script);

      this.setProgramText(script);

      const priorGlobals = Object.keys(this.rt.globals);
      const resolver = new Resolver(
        script,
        ast,
        makeValidatorsForChapter(this.variant),
        [],
        Object.keys(this.rt.builtins),
        priorGlobals,
      );
      const errors = resolver.resolve(ast);
      if (errors.length > 0) throw errors[0];

      accepted?.();

      const imports = hasImports(ast.statements);
      if (imports) {
        const bindings = await loadChunkImports(this.rt, this.dataHandler, ast.statements);
        this.rt.setPendingImports(bindings);
      }

      const js = compileProgram(ast, Object.keys(this.rt.builtins), {
        mode: "dual",
        sourceContext: true,
        repl: { priorGlobals },
      });
      await new AsyncFunction("__py", "__source", js)(this.rt, context);
    } catch (error) {
      rememberDiagnosticSource(error, source);
      throw error;
    }
  }
}
