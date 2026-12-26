// This file is adapted from:
// https://github.com/source-academy/conductor
// Original author(s): Source Academy Team

import { BasicEvaluator, IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { DataType, TypedValue } from "@sourceacademy/conductor/types";
import { DATA_VISUALIZER_DIRECTORY_ID } from "@sourceacademy/common-data-visualizer";
import { ModuleLoaderRunnerPlugin } from "@sourceacademy/runner-module-loader";
import { StmtNS } from "../ast-types";
import { WasmRuntimeError } from "../engines/wasm";
import { WasmSession } from "../engines/wasm/session";
import { WASM_GROUPS } from "../engines/wasm/groups";
import { PreparedModuleBindings, prepareModuleBindings } from "../engines/wasm/moduleInterop";
import { RELATIVE_IMPORT_NOT_SUPPORTED_MESSAGE } from "../errors";
import { parse } from "../parser/parser-adapter";
import { Group } from "../stdlib/utils";
import { asInterfacableEvaluator, GenericDataHandler } from "./GenericDataHandler";
import { EvaluatorError } from "./errors";
import { Py2JsDataVisualizerRunnerPlugin } from "./dataVisualizer/Py2JsDataVisualizerRunnerPlugin";
import { registerAutoCompletePlugin } from "./plugins/autocomplete";
import { registerEditorCommandsPlugin } from "./plugins/editorCommands";

/**
 * Compiles Python to a WASM module and runs it via compileToWasmAndRun.
 *
 * Like PyCseEvaluatorBase/PyPvmlEvaluatorBase, state persists across
 * evaluateChunk calls: a WasmSession (see engines/wasm/session.ts) keeps one
 * heap and global environment, and compiles each chunk as a module on top of
 * it. evaluateFile starts a fresh session, so the REPL continues from the
 * editor program's state.
 *
 * Module imports (`from X import y`) still follow the same two-phase model
 * as the CSE machine and PVML (see PyPvmlEvaluator.ts's loadImports): before
 * compiling, `loadImports` parses the chunk once to find its FromImport
 * statements, fetches each named module through conductor's
 * ModuleLoaderRunnerPlugin, and converts its exports into the WASM engine's
 * synchronous runtime-value form (see moduleInterop.ts's
 * prepareModuleBindings) — this is the async phase, done up front so the
 * compiled program's own `modules.get`/`modules.call` host imports (see
 * builderGenerator.ts's visitFromImportStmt) never need to await anything
 * except an actual module *function call* (via JSPI — see index.ts).
 * `dataHandler` is a GenericDataHandler, the same engine-agnostic IDataHandler
 * implementation PyCseEvaluatorBase/PyPvmlEvaluatorBase use.
 */
class PyWasmEvaluator extends BasicEvaluator {
  private readonly chapter: number;
  private readonly groups: Group[];
  /** See PyPvmlEvaluatorBase's identical field doc comment. */
  private readonly dataHandler: GenericDataHandler;
  /** This evaluator's own ModuleLoaderRunnerPlugin registration — see
   * loadImports for why the static singleton is deliberately not used. */
  private moduleLoader?: ModuleLoaderRunnerPlugin;
  private session: WasmSession;
  private readonly dataVisualizerPlugin?: Py2JsDataVisualizerRunnerPlugin;

  protected constructor(conductor: IRunnerPlugin, chapter: number, groups: Group[]) {
    super(conductor);
    registerAutoCompletePlugin(conductor, chapter);
    registerEditorCommandsPlugin(conductor, chapter);
    this.chapter = chapter;
    this.groups = groups;
    this.dataHandler = new GenericDataHandler(chapter);
    if (chapter >= 2) {
      this.dataVisualizerPlugin = conductor.registerPlugin(Py2JsDataVisualizerRunnerPlugin);
      conductor.hostLoadPlugin(DATA_VISUALIZER_DIRECTORY_ID);
    }
    this.session = this.newSession();
  }

  private newSession(): WasmSession {
    return new WasmSession(this.chapter, this.groups, {
      dh: this.dataHandler,
      onCallLocation: (start, end) => this.dataHandler.setCurrentCallLocation(start, end),
      setSource: source => this.dataHandler.setCurrentSource(source),
      dataVisualizer: this.dataVisualizerPlugin,
      requestInput: prompt => this.conductor.requestInput(prompt),
      flushOutput: prints => prints.forEach(print => this.conductor.sendOutput(print)),
      timers: {
        onOutput: print => this.conductor.sendOutput(print),
        onError: error => this.conductor.sendError(new EvaluatorError(error)),
        onPendingWorkChange: delta => (delta > 0 ? this.beginPendingWork() : this.endPendingWork()),
      },
    });
  }

  /** Finds every `from X import a, b as c` statement in `ast` and resolves
   * its bindings into a PreparedModuleBindings, or undefined if the chunk
   * has no imports at all (compileToWasmAndRun then gets no
   * `moduleBindings`, and the compiled program's own uses of an import —
   * if any — fail loudly instead of silently). Mirrors
   * PyPvmlEvaluatorBase's loadImports, but returns the prepared bindings
   * (their handles live in the session's table, see WasmSession.handles)
   * rather than seeding a global environment. */
  private async loadImports(ast: StmtNS.FileInput): Promise<PreparedModuleBindings | undefined> {
    const imports = ast.statements.filter(
      (stmt): stmt is StmtNS.FromImport => stmt instanceof StmtNS.FromImport,
    );
    for (const stmt of imports) {
      if (stmt.level > 0) throw new Error(RELATIVE_IMPORT_NOT_SUPPORTED_MESSAGE);
    }
    if (imports.length === 0) return;

    this.moduleLoader ??= this.conductor.registerPlugin(
      ModuleLoaderRunnerPlugin,
      this.conductor,
      asInterfacableEvaluator(this, this.dataHandler),
    );
    const loader = this.moduleLoader;
    const moduleNames = [...new Set(imports.map(stmt => stmt.module.lexeme))];
    const modules = new Map(
      await Promise.all(
        moduleNames.map(async name => {
          try {
            return [name, (await loader.requestModule(name)).exports] as const;
          } catch {
            throw new Error(`Module "${name}" not found.`);
          }
        }),
      ),
    );
    const entries: { name: string; value: TypedValue<DataType> }[] = [];
    for (const stmt of imports) {
      const moduleName = stmt.module.lexeme;
      const exports = new Map(modules.get(moduleName)!.map(entry => [entry.symbol, entry]));
      for (const spec of stmt.names) {
        const name = spec.name.lexeme;
        const entry = exports.get(name);
        if (!entry) throw new Error(`Module "${moduleName}" has no export named "${name}".`);
        entries.push({ name: (spec.alias ?? spec.name).lexeme, value: entry.value });
      }
    }
    return prepareModuleBindings(this.dataHandler, entries, this.session.handles);
  }

  async evaluateChunk(chunk: string): Promise<void> {
    try {
      const source = chunk.endsWith("\n") ? chunk : chunk + "\n";
      this.dataHandler.setCurrentSource(source);
      const ast = parse(source);
      await this.dataVisualizerPlugin?.resetRun();
      const moduleBindings = await this.loadImports(ast);
      const { errors, prints, renderedResult } = await this.session.runChunk(
        chunk,
        true,
        moduleBindings,
      );

      // Flush what was printed before a runtime error, then report the error.
      prints.forEach(print => this.conductor.sendOutput(print));
      if (errors.length > 0) {
        errors.forEach(error => this.conductor.sendError(new EvaluatorError(error)));
        return;
      }
      if (renderedResult != null) {
        this.conductor.sendOutput(renderedResult);
      }
    } catch (error) {
      // A runtime error aborts an interactive run; show what was printed first.
      (error as WasmRuntimeError)?.prints?.forEach(print => this.conductor.sendOutput(print));
      this.conductor.sendError(new EvaluatorError(error));
    }
  }

  async evaluateFile(fileName: string, fileContent: string): Promise<void> {
    try {
      const source = fileContent.endsWith("\n") ? fileContent : fileContent + "\n";
      this.dataHandler.setCurrentSource(source);
      const ast = parse(source);
      this.session = this.newSession();
      await this.dataVisualizerPlugin?.resetRun();
      const moduleBindings = await this.loadImports(ast);
      const { errors, prints } = await this.session.runChunk(fileContent, false, moduleBindings);

      // Flush what was printed before a runtime error, then report the error.
      prints.forEach(print => this.conductor.sendOutput(print));
      if (errors.length > 0) {
        errors.forEach(error => this.conductor.sendError(new EvaluatorError(error)));
        return;
      }
    } catch (error) {
      this.conductor.sendError(new EvaluatorError(error));
    }
  }
}

export class PyWasmEvaluator1 extends PyWasmEvaluator {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 1, WASM_GROUPS[1]);
  }
}

export class PyWasmEvaluator2 extends PyWasmEvaluator {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 2, WASM_GROUPS[2]);
  }
}

export class PyWasmEvaluator3 extends PyWasmEvaluator {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 3, WASM_GROUPS[3]);
  }
}

export class PyWasmEvaluator4 extends PyWasmEvaluator {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 4, WASM_GROUPS[4]);
  }
}
