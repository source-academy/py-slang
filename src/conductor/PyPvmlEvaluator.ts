import { VARIANT_GROUPS } from "../stdlib/groups";
import { DATA_VISUALIZER_DIRECTORY_ID } from "@sourceacademy/common-data-visualizer";
import { BasicEvaluator, IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { ModuleLoaderRunnerPlugin } from "@sourceacademy/runner-module-loader";
import { StmtNS } from "../ast-types";
import { moduleToPvml } from "../engines/pvml/modules";
import { PVMLCompiler } from "../engines/pvml/pvml-compiler";
import { PVMLInterpreter } from "../engines/pvml/pvml-interpreter";
import { createPVMLTimers } from "../engines/pvml/timers";
import { PVMLBoxType } from "../engines/pvml/types";
import { RELATIVE_IMPORT_NOT_SUPPORTED_MESSAGE } from "../errors";
import { parse } from "../parser/parser-adapter";
import { analyzeWithEnvironments } from "../resolver";
import { Group } from "../stdlib/utils";
import { PvmlDataVisualizerRunnerPlugin } from "./dataVisualizer/PvmlDataVisualizerRunnerPlugin";
import { EvaluatorError } from "./errors";
import { asInterfacableEvaluator, GenericDataHandler } from "./GenericDataHandler";
import { registerAutoCompletePlugin } from "./plugins/autocomplete";
import { registerEditorCommandsPlugin } from "./plugins/editorCommands";

function once(fn: () => Promise<void>): () => Promise<void> {
  let promise: Promise<void> | undefined;
  return () => (promise ??= fn());
}

abstract class PyPvmlEvaluatorBase extends BasicEvaluator {
  private readonly variant: number;
  private readonly groups: Group[];
  private globalEnv = new Map<string, PVMLBoxType>();
  private readonly preludeText: string;
  private readonly ensurePreludeLoaded: () => Promise<void>;
  private readonly dataHandler: GenericDataHandler;

  private moduleLoader?: ModuleLoaderRunnerPlugin;

  private readonly timers = createPVMLTimers(
    error => this.conductor.sendError(new EvaluatorError(error)),
    delta => (delta > 0 ? this.beginPendingWork() : this.endPendingWork()),
  );

  private readonly dataVisualizerPlugin?: PvmlDataVisualizerRunnerPlugin;

  protected constructor(conductor: IRunnerPlugin, variant: number, groups: Group[]) {
    super(conductor);
    registerAutoCompletePlugin(conductor, variant);
    registerEditorCommandsPlugin(conductor, variant);
    this.variant = variant;
    this.groups = groups;
    this.preludeText = groups
      .map(g => g.prelude ?? "")
      .filter(p => p.trim())
      .join("\n");
    this.dataHandler = new GenericDataHandler(this.variant);
    if (variant >= 2) {
      this.dataVisualizerPlugin = conductor.registerPlugin(PvmlDataVisualizerRunnerPlugin);
      conductor.hostLoadPlugin(DATA_VISUALIZER_DIRECTORY_ID);
    }
    this.ensurePreludeLoaded = once(async () => {
      if (this.preludeText.trim()) {
        await this.runChunk(this.preludeText, undefined, true);
      }
    });
  }

  private async runChunk(
    script: string,
    ast?: StmtNS.FileInput,
    isPrelude = false,
  ): Promise<PVMLBoxType> {
    const source = script.endsWith("\n") ? script : script + "\n";
    this.dataHandler.setCurrentSource(source);
    ast ??= parse(source);
    const { errors, environments } = analyzeWithEnvironments(
      ast,
      source,
      this.variant,
      this.groups,
      [],
      Array.from(this.globalEnv.keys()),
    );
    if (errors.length > 0) {
      throw errors[0];
    }
    const compiler = PVMLCompiler.fromProgram(ast, this.variant, environments, true);
    const program = compiler.compileProgram(ast);
    if (isPrelude) program.functions.forEach(f => (f.lines = undefined));
    const interpreter = new PVMLInterpreter(program, {
      sendOutput: msg => this.conductor.sendOutput(msg),
      requestInput: prompt => this.conductor.requestInput(prompt),
      globalEnv: this.globalEnv,
      timers: this.timers,
      programText: script,
      variant: this.variant,
      onCallLocation: (start, end) => this.dataHandler.setCurrentCallLocation(start, end),
      drawData: this.dataVisualizerPlugin && (args => this.dataVisualizerPlugin!.sendDrawing(args)),
    });
    const result = await interpreter.executeAsync();
    this.globalEnv = interpreter.getGlobalEnv();
    return result;
  }

  private async loadImports(ast: StmtNS.FileInput): Promise<void> {
    const importsByModule = new Map<string, { name: string; alias: string | undefined }[]>();
    for (const stmt of ast.statements) {
      if (stmt instanceof StmtNS.FromImport) {
        if (stmt.level > 0) {
          throw new Error(RELATIVE_IMPORT_NOT_SUPPORTED_MESSAGE);
        }
        const moduleName = stmt.module.lexeme;
        if (!importsByModule.has(moduleName)) {
          importsByModule.set(moduleName, []);
        }
        importsByModule
          .get(moduleName)!
          .push(...stmt.names.map(spec => ({ name: spec.name.lexeme, alias: spec.alias?.lexeme })));
      }
    }
    if (importsByModule.size === 0) {
      return;
    }

    this.moduleLoader ??= this.conductor.registerPlugin(
      ModuleLoaderRunnerPlugin,
      this.conductor,
      asInterfacableEvaluator(this, this.dataHandler),
    );
    const loader = this.moduleLoader;

    await Promise.all(
      [...importsByModule].map(async ([moduleName, specs]) => {
        let exports;
        try {
          exports = (await loader.requestModule(moduleName)).exports;
        } catch {
          throw new Error(`Module "${moduleName}" not found.`);
        }
        const bySymbol = new Map(exports.map(e => [e.symbol, e]));
        for (const spec of specs) {
          const entry = bySymbol.get(spec.name);
          if (!entry) {
            throw new Error(`Module "${moduleName}" has no export named "${spec.name}".`);
          }
          this.globalEnv.set(
            spec.alias ?? spec.name,
            await moduleToPvml(this.dataHandler, entry.value, spec.name),
          );
        }
      }),
    );
  }

  async evaluateChunk(chunk: string): Promise<void> {
    try {
      await this.dataVisualizerPlugin?.resetRun();
      await this.ensurePreludeLoaded();
      const ast = parse(chunk.endsWith("\n") ? chunk : chunk + "\n");
      await this.loadImports(ast);
      const returnValue = await this.runChunk(chunk, ast);
      this.conductor.sendResult(PVMLInterpreter.toJSValue(returnValue));
    } catch (e) {
      this.conductor.sendError(new EvaluatorError(e));
    }
  }
}

export class PyPvmlEvaluator1 extends PyPvmlEvaluatorBase {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 1, VARIANT_GROUPS[1]);
  }
}

export class PyPvmlEvaluator2 extends PyPvmlEvaluatorBase {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 2, VARIANT_GROUPS[2]);
  }
}

export class PyPvmlEvaluator3 extends PyPvmlEvaluatorBase {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 3, VARIANT_GROUPS[3]);
  }
}

export class PyPvmlEvaluator4 extends PyPvmlEvaluatorBase {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 4, VARIANT_GROUPS[4]);
  }
}

/** @deprecated Use the evaluator for the required chapter. */
export class PyPvmlEvaluator extends PyPvmlEvaluator4 {}
