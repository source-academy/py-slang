import {
  currentEnvironment,
  type Frame,
  isPredefinedEnvironment,
} from "../engines/cse/environment";
import { getProgramEnvironment } from "../engines/cse/utils";
import { CONCURRENT_GROUPS_3, VARIANT_GROUPS } from "../stdlib/groups";
import type { CseTraceEnd } from "@sourceacademy/common-cse-machine";
import { CSE_DIRECTORY_ID } from "@sourceacademy/common-cse-machine";
import { DATA_VISUALIZER_DIRECTORY_ID } from "@sourceacademy/common-data-visualizer";
import { ErrorType } from "@sourceacademy/conductor/common";
import { BasicEvaluator, type IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { CseMachinePlugin } from "@sourceacademy/runner-cse-machine";
import { ModuleLoaderRunnerPlugin } from "@sourceacademy/runner-module-loader";
import type { StmtNS } from "../ast-types";
import { markBreakpoints } from "../breakpoints";
import { Context } from "../engines/cse/context";
import { Control } from "../engines/cse/control";
import { evaluate } from "../engines/cse/interpreter";
import { Scheduler } from "../engines/cse/scheduler";
import { Stash } from "../engines/cse/stash";
import {
  createOutputStream,
  createErrorStream,
  createInputStream,
  destroyStreams,
  displayError,
} from "../engines/cse/streams";
import { parse } from "../parser/parser-adapter";
import { StaticTypeErrors } from "../typecheck/errors";
import { analyze } from "../resolver/analysis";
import { Group } from "../stdlib/utils";
import { PythonDataVisualizerRunnerPlugin } from "./dataVisualizer/PyDataVisualizerRunnerPlugin";
import { asInterfacableEvaluator, GenericDataHandler } from "./GenericDataHandler";
import { registerAutoCompletePlugin } from "./plugins/autocomplete";
import { registerEditorCommandsPlugin } from "./plugins/editorCommands";
import type { BeforeValidation } from "./typed";
import { collectSnapshots } from "./plugins/PyCseMachinePlugin";
import { CSE_STEP_CAP, fetchRunConfig } from "./runConfig";

function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | undefined;
  return () => (promise ??= fn());
}

/** A persistent CSE evaluator with chapter-specific libraries. */
export abstract class PyCseEvaluatorBase extends BasicEvaluator {
  private context = new Context();
  private readonly variant: number;
  private readonly groups: Group[];
  private readonly preludeText: string;
  private readonly ensurePreludesLoaded: () => Promise<void>;
  private readonly csePlugin: CseMachinePlugin;
  private readonly dataHandler: GenericDataHandler;

  private readonly dataVisualizerPlugin?: PythonDataVisualizerRunnerPlugin;

  // The hook may reject or rewrite a chunk before language validation.
  protected constructor(
    conductor: IRunnerPlugin,
    variant: number,
    groups: Group[],
    private readonly beforeValidation?: BeforeValidation,
    scheduler: Scheduler | null = null,
  ) {
    super(conductor);
    this.context.scheduler = scheduler;
    this.variant = variant;
    this.groups = groups;
    registerAutoCompletePlugin(conductor, variant, scheduler !== null);
    registerEditorCommandsPlugin(conductor, variant);
    this.preludeText = groups.map(g => g.prelude ?? "").join("\n");
    this.dataHandler = new GenericDataHandler(variant);
    this.context.timeouts.host = {
      runCallback: body => this.enqueue(() => this.runTimerCallback(body)),
      pendingWorkChanged: delta => (delta > 0 ? this.beginPendingWork() : this.endPendingWork()),
    };
    this.csePlugin = this.registerCsePlugin();
    this.dataVisualizerPlugin = this.registerDataVisualizer();
    this.installBuiltins();
    this.registerModuleLoader();
    this.ensurePreludesLoaded = once(() => this.loadPrelude());
  }

  // A snapshot shows one control, stash and environment, and each thread has its own.
  private get showsMachine(): boolean {
    return this.variant >= 3 && this.context.scheduler === null;
  }

  private registerCsePlugin(): CseMachinePlugin {
    // Local and published Conductor plugin types may differ.
    const plugin = this.conductor.registerPlugin(CseMachinePlugin);
    if (this.showsMachine) {
      void this.conductor.hostLoadPlugin(CSE_DIRECTORY_ID);
    }
    return plugin;
  }

  private registerDataVisualizer(): PythonDataVisualizerRunnerPlugin | undefined {
    if (this.variant < 2) return undefined;
    const plugin = this.conductor.registerPlugin(PythonDataVisualizerRunnerPlugin);
    this.conductor.hostLoadPlugin(DATA_VISUALIZER_DIRECTORY_ID);
    return plugin;
  }

  private installBuiltins(): void {
    for (const group of this.groups) {
      for (const [name, value] of group.builtins) {
        this.context.nativeStorage.builtins.set(name, value);
      }
    }
  }

  private registerModuleLoader(): void {
    this.conductor.registerPlugin(
      ModuleLoaderRunnerPlugin,
      this.conductor,
      asInterfacableEvaluator(this, this.dataHandler),
    );
  }

  private async loadPrelude(): Promise<void> {
    if (this.preludeText.trim()) {
      const script = this.preludeText + "\n";
      this.dataHandler.setCurrentSource(script);
      await evaluate(script, parse(script), this.context, {
        isPrelude: true,
        variant: this.variant,
        groups: [],
      });
    }
    if (this.context.errors.length > 0) throw this.context.errors;
  }

  // Chunks and timer callbacks share one machine, so they run one at a time.
  private idle: Promise<unknown> = Promise.resolve();

  private enqueue(task: () => Promise<void>): Promise<void> {
    const result = this.idle.then(task);
    this.idle = result.catch(() => undefined);
    return result;
  }

  private async runTimerCallback(body: () => Promise<void>): Promise<void> {
    try {
      this.attachStreams();
      await body();
    } catch (error) {
      await this.reportErrors(error, "", true);
    } finally {
      await destroyStreams(this.context);
    }
  }

  evaluateChunk(chunk: string): Promise<void> {
    return this.enqueue(() => this.runChunk(chunk));
  }

  private async runChunk(chunk: string): Promise<void> {
    const script = chunk + "\n";
    let running = false;
    try {
      this.attachStreams();
      const ast = await this.prepareChunk(chunk, script);
      running = true;
      await this.evaluateProgram(script, ast);
    } catch (error) {
      await this.reportErrors(error, script, running);
    } finally {
      await destroyStreams(this.context);
    }
  }

  private attachStreams(): void {
    this.context.streams = {
      initialised: true,
      stdout: createOutputStream(this.conductor),
      stderr: createErrorStream(this.conductor),
      stdin: createInputStream(this.conductor),
    };
    this.context.conductor = this.conductor;
    this.context.evaluator = this.dataHandler;
    this.context.dataVisualizer = this.dataVisualizerPlugin ?? null;
  }

  private async prepareChunk(chunk: string, script: string): Promise<StmtNS.FileInput> {
    await this.ensurePreludesLoaded();
    this.dataHandler.setCurrentSource(chunk);
    const ast = parse(script);
    const accepted = await this.beforeValidation?.(script, ast);
    const errors = analyze(ast, script, this.variant, this.groups, Object.keys(this.globalFrame()));
    if (errors.length > 0) throw errors;
    accepted?.();
    return ast;
  }

  // An error inside a function leaves that function's environment as the current one.
  private globalFrame(): Frame {
    const environment = getProgramEnvironment(this.context) ?? currentEnvironment(this.context);
    return environment.head;
  }

  private resetMachine(ast: StmtNS.FileInput): void {
    this.context.control = new Control(ast);
    this.context.stash = new Stash();
    this.context.runtime.breakpointSteps = [];
    this.context.runtime.changepointSteps = [];
    this.context.runtime.break = false;
  }

  private async evaluateProgram(script: string, ast: StmtNS.FileInput): Promise<void> {
    this.resetMachine(ast);
    await this.dataVisualizerPlugin?.resetRun();
    if (this.showsMachine) {
      await this.sendSnapshots(script, ast);
    } else {
      const { control, stash } = this.context;
      await collectSnapshots(this.context, control, stash, -1, this.variant, script, 0);
    }
  }

  private async sendSnapshots(script: string, ast: StmtNS.FileInput): Promise<void> {
    const config = await fetchRunConfig(this.conductor);
    // The slider starts at zero, so N steps require N + 1 snapshots.
    const maxSnapshots = CSE_STEP_CAP + 1;
    markBreakpoints(ast, config.breakpointLines ?? []);
    const { control, stash } = this.context;
    let end: CseTraceEnd = { status: "complete" };
    try {
      await collectSnapshots(
        this.context,
        control,
        stash,
        -1,
        this.variant,
        script,
        maxSnapshots,
        (snapshots, breakpointSteps) => this.csePlugin.sendBatch(snapshots, breakpointSteps),
        () => {
          end = {
            status: "cut-off",
            reason: `the limit of ${maxSnapshots - 1} steps was reached`,
          };
        },
      );
    } finally {
      this.csePlugin.endRun(end);
    }
  }

  private async reportErrors(error: unknown, script: string, running = false): Promise<void> {
    const errors = Array.isArray(error) ? error : [error];
    await Promise.all(errors.map(error => this.reportError(error, script, running)));
  }

  private async reportError(error: unknown, script: string, running: boolean): Promise<void> {
    if (error instanceof StaticTypeErrors) {
      await Promise.all(
        error.errors.map(diagnostic =>
          displayError(
            this.context,
            {
              name: diagnostic.name,
              message: diagnostic.describe(script),
              line: diagnostic.line,
              col: diagnostic.col,
            },
            ErrorType.EVALUATOR_TYPE,
          ),
        ),
      );
      return;
    }
    const type = error instanceof SyntaxError ? ErrorType.EVALUATOR_SYNTAX : ErrorType.INTERNAL;
    // Inside a predefined function, the error's position is in that function's source. Before a
    // chunk runs, the current environment is what the previous one left.
    const environment = running ? this.context.runtime.environments[0] : undefined;
    const line = isPredefinedEnvironment(environment ?? null)
      ? environment?.studentCall?.startToken.line
      : undefined;
    const { name, message } = (error ?? {}) as { name?: string; message?: string };
    await displayError(this.context, line ? { name, message, line } : error, type);
  }
}

export class PyCseEvaluator1 extends PyCseEvaluatorBase {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 1, VARIANT_GROUPS[1]);
  }
}

export class PyCseEvaluator2 extends PyCseEvaluatorBase {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 2, VARIANT_GROUPS[2]);
  }
}

export class PyCseEvaluator3 extends PyCseEvaluatorBase {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 3, VARIANT_GROUPS[3]);
  }
}

export class PyConcurrentEvaluator3 extends PyCseEvaluatorBase {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 3, CONCURRENT_GROUPS_3, undefined, new Scheduler());
  }
}

export const CSE_GROUPS_4 = VARIANT_GROUPS[4];

export class PyCseEvaluator4 extends PyCseEvaluatorBase {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 4, CSE_GROUPS_4);
  }
}
