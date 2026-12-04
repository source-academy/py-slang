import { VARIANT_GROUPS } from "../stdlib/groups";
import type { CseTraceEnd } from "@sourceacademy/common-cse-machine";
import { CSE_DIRECTORY_ID } from "@sourceacademy/common-cse-machine";
import { DATA_VISUALIZER_DIRECTORY_ID } from "@sourceacademy/common-data-visualizer";
import { ErrorType } from "@sourceacademy/conductor/common";
import { BasicEvaluator, type IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { CseMachinePlugin } from "@sourceacademy/runner-cse-machine";
import { ModuleLoaderRunnerPlugin } from "@sourceacademy/runner-module-loader";
import { markBreakpoints } from "../breakpoints";
import { Context } from "../engines/cse/context";
import { Control } from "../engines/cse/control";
import { evaluate } from "../engines/cse/interpreter";
import { Stash } from "../engines/cse/stash";
import {
  createBufferedOutputStream,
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
  ) {
    super(conductor);
    this.variant = variant;
    this.groups = groups;
    registerAutoCompletePlugin(conductor, variant);
    this.preludeText = groups.map(g => g.prelude ?? "").join("\n");
    this.dataHandler = new GenericDataHandler(variant);
    // Local and published Conductor plugin types may differ.
    this.csePlugin = conductor.registerPlugin(
      CseMachinePlugin as never,
    ) as unknown as CseMachinePlugin;

    if (variant >= 3) {
      void conductor.hostLoadPlugin(CSE_DIRECTORY_ID);
    }

    if (variant >= 2) {
      this.dataVisualizerPlugin = conductor.registerPlugin(PythonDataVisualizerRunnerPlugin);
      conductor.hostLoadPlugin(DATA_VISUALIZER_DIRECTORY_ID);
    }

    for (const group of this.groups) {
      for (const [name, value] of group.builtins) {
        this.context.nativeStorage.builtins.set(name, value);
      }
    }
    this.conductor.registerPlugin(
      ModuleLoaderRunnerPlugin,
      this.conductor,
      asInterfacableEvaluator(this, this.dataHandler),
    );

    this.ensurePreludesLoaded = once(async () => {
      if (this.preludeText.trim()) {
        this.dataHandler.setCurrentSource(this.preludeText + "\n");
        const ast = parse(this.preludeText + "\n");
        await evaluate(this.preludeText + "\n", ast, this.context, {
          isPrelude: true,
          variant: this.variant,
          groups: [],
        });
      }
      if (this.context.errors.length > 0) {
        throw this.context.errors;
      }
    });
  }

  async evaluateChunk(chunk: string): Promise<void> {
    const { context: stdout, flush: flushOutput } = createBufferedOutputStream();
    const script = chunk + "\n";
    try {
      this.context.streams = {
        initialised: true,
        stdout,
        stderr: createErrorStream(this.conductor),
        stdin: createInputStream(this.conductor),
        flushStdout: () => flushOutput(this.conductor),
      };
      this.context.conductor = this.conductor;
      this.context.evaluator = this.dataHandler;
      this.context.dataVisualizer = this.dataVisualizerPlugin ?? null;
      await this.ensurePreludesLoaded();
      this.dataHandler.setCurrentSource(chunk);
      const ast = parse(script);
      const accepted = await this.beforeValidation?.(script, ast);
      const errors = analyze(
        ast,
        script,
        this.variant,
        this.groups,
        Object.keys(this.context.runtime.environments[0].head),
      );

      if (errors.length > 0) {
        throw errors;
      }

      accepted?.();

      const control = new Control(ast);
      const stash = new Stash();
      this.context.control = control;
      this.context.stash = stash;

      this.context.runtime.breakpointSteps = [];
      this.context.runtime.changepointSteps = [];
      this.context.runtime.break = false;
      await this.dataVisualizerPlugin?.resetRun();

      if (this.variant >= 3) {
        const config = await fetchRunConfig(this.conductor);
        // The slider starts at zero, so N steps require N + 1 snapshots.
        const maxSnapshots = Math.min(config.stepLimit ?? CSE_STEP_CAP, CSE_STEP_CAP) + 1;
        markBreakpoints(ast, config.breakpointLines ?? []);

        let end: CseTraceEnd = { status: "complete" };
        try {
          const { cutOff } = await collectSnapshots(
            this.context,
            control,
            stash,
            -1,
            this.variant,
            script,
            maxSnapshots,
            (snapshots, breakpointSteps) => this.csePlugin.sendBatch(snapshots, breakpointSteps),
          );
          if (cutOff) {
            end = {
              status: "cut-off",
              reason: `the limit of ${maxSnapshots - 1} steps was reached`,
            };
          }
        } finally {
          this.csePlugin.endRun(end);
        }
        flushOutput(this.conductor);
      } else {
        await collectSnapshots(this.context, control, stash, -1, this.variant, script, 0);
        flushOutput(this.conductor);
      }
    } catch (e) {
      flushOutput(this.conductor);
      const errors = Array.isArray(e) ? e : [e];
      await Promise.all(
        errors.map(e => {
          if (e instanceof StaticTypeErrors) {
            return Promise.all(
              e.errors.map(error =>
                displayError(
                  this.context,
                  { name: error.name, message: error.describe(script) },
                  ErrorType.EVALUATOR_TYPE,
                ),
              ),
            );
          }
          if (e instanceof SyntaxError) {
            return displayError(this.context, e, ErrorType.EVALUATOR_SYNTAX);
          }
          return displayError(this.context, e, ErrorType.INTERNAL);
        }),
      );
    } finally {
      await destroyStreams(this.context);
    }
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

export const CSE_GROUPS_4 = VARIANT_GROUPS[4];

export class PyCseEvaluator4 extends PyCseEvaluatorBase {
  constructor(conductor: IRunnerPlugin) {
    super(conductor, 4, CSE_GROUPS_4);
  }
}
