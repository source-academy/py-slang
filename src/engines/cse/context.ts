import { ConductorError } from "@sourceacademy/conductor/common";
import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { StmtNS } from "../../ast-types";
import type { ModuleDataHandler } from "../../modules/dataHandlerTypes";
import { RuntimeSourceError } from "../../errors";
import { NativeStorage } from "../../types";
import { Control } from "./control";
import { Environment } from "./environment";
import type { Scheduler } from "./scheduler";
import { BuiltinValue, Stash, Value } from "./stash";
import { InputStreamContext, WritableContext } from "./streams";
import { Timeouts } from "./timeouts";
import { Node } from "./types";

export interface DrawingService {
  sendDrawing(values: Value[]): void | Promise<void>;
}

/** Mutable execution state shared by the CSE machine and its builtins. */
export class Context {
  public control: Control;
  public stash: Stash;

  public conductor: IRunnerPlugin | null = null;
  public evaluator: ModuleDataHandler | null = null;
  public dataVisualizer: DrawingService | null = null;

  public streams:
    | {
        initialised: false;
      }
    | {
        initialised: true;
        stdout: WritableContext<string>;
        stderr: WritableContext<ConductorError>;
        stdin: InputStreamContext;
      };
  /** Runs the threads of Python §3 Concurrent; the other languages have none. */
  public scheduler: Scheduler | null = null;
  public readonly timeouts = new Timeouts();
  public errors: RuntimeSourceError[] = [];
  public prelude: string | null = null;
  // Chapters 1-2 display cons cells as pairs; later chapters display lists.
  public variant: number = 4;
  runtime: {
    break: boolean;
    debuggerOn: boolean;
    isRunning: boolean;
    traced: boolean;
    environments: Environment[];
    nodes: Node[];
    control: Control | null;
    stash: Stash | null;
    objectCount: number;
    envStepsTotal: number;
    breakpointSteps: number[];
    changepointSteps: number[];
  };

  nativeStorage: NativeStorage;

  constructor(program?: StmtNS.Stmt) {
    this.control = new Control(program);
    this.stash = new Stash();
    this.runtime = this.createEmptyRuntime();

    if (this.runtime.environments.length === 0) {
      const globalEnvironment = this.createGlobalEnvironment();
      this.runtime.environments.push(globalEnvironment);
    }
    this.streams = this.createEmptyStreams();
    this.nativeStorage = {
      builtins: new Map<string, BuiltinValue>(),
      loadedModules: {},
      loadedModuleTypes: {},
    };
  }

  createGlobalEnvironment = (): Environment => ({
    tail: null,
    name: "global",
    head: {},
    id: "-1",
  });

  createEmptyRuntime = () => ({
    break: false,
    debuggerOn: true,
    isRunning: false,
    traced: false,
    environments: [],
    value: undefined,
    nodes: [],
    control: null,
    stash: null,
    objectCount: 0,
    envStepsTotal: 0,
    breakpointSteps: [],
    changepointSteps: [],
  });

  createEmptyStreams = (): { initialised: false } => ({
    initialised: false,
  });

  public reset(program?: StmtNS.Stmt): void {
    this.control = new Control(program);
    this.stash = new Stash();

    this.errors = [];
  }

  public copy(): Context {
    const newContext = new Context();
    newContext.control = this.control.copy();
    newContext.stash = this.stash.copy();

    return newContext;
  }

  private copyEnvironment(env: Environment): Environment {
    const newTail = env.tail ? this.copyEnvironment(env.tail) : null;
    const newEnv: Environment = {
      id: env.id,
      name: env.name,
      tail: newTail,
      head: { ...env.head },
      callExpression: env.callExpression,
      closure: env.closure,
    };
    return newEnv;
  }
}
