import { UserError } from "../../errors";
import type { ExprNS } from "../../ast-types";
import type { Context } from "./context";
import { Control } from "./control";
import { type Environment, isProgramEnvironment } from "./environment";
import { handleRuntimeError } from "./error";
import { appInstr } from "./instrCreator";
import { Stash, type Value } from "./stash";
import type { Node } from "./types";

const MAX_TURN = 20;
const MAX_STEPS_OF_THREADS = 10_000_000;
const MAX_SEED = 1_000_000;

/** The registers of the machine for one thread. The frames in `environments` are shared. */
interface Thread {
  control: Control;
  stash: Stash;
  environments: Environment[];
  parent: Thread | null;
  unfinishedChildren: number;
  /** How many calls of without_interrupts are active. */
  atomicDepth: number;
}

// mulberry32: small, and the same seed gives the same numbers everywhere.
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The threads of Python §3 Concurrent, which take turns on the CSE machine (docs/concurrency.md). */
export class Scheduler {
  private queue: Thread[] = [];
  private current!: Thread;
  private stepsLeftInTurn = 0;
  private stepsOfThreads = 0;
  private yielded = false;
  private random!: () => number;
  private currentSeed = 0n;

  constructor(private readonly maxSteps: number = MAX_STEPS_OF_THREADS) {}

  get seed(): bigint {
    return this.currentSeed;
  }

  set seed(seed: bigint) {
    this.currentSeed = seed;
    this.random = generator(Number(BigInt.asUintN(32, seed)));
    this.stepsLeftInTurn = 0;
  }

  /** Begins a run, whose main thread has the registers of `context`. */
  start(context: Context): void {
    this.queue = [];
    this.current = {
      control: context.control,
      stash: context.stash,
      environments: context.runtime.environments,
      parent: null,
      unfinishedChildren: 0,
      atomicDepth: 0,
    };
    this.stepsOfThreads = 0;
    this.yielded = false;
    this.seed = BigInt(Math.floor(Math.random() * MAX_SEED));
  }

  /** Makes a thread for each function; the current thread goes on when all have finished. */
  spawn(context: Context, functions: Value[], call: ExprNS.Call): void {
    const { environments } = context.runtime;
    const base = environments.slice(environments.findIndex(isProgramEnvironment));
    for (const func of functions) {
      const control = new Control();
      control.push(appInstr(0, call));
      const stash = new Stash();
      stash.push(func);
      this.queue.push({
        control,
        stash,
        environments: [...base],
        parent: this.current,
        unfinishedChildren: 0,
        atomicDepth: 0,
      });
    }
    this.current.unfinishedChildren = functions.length;
  }

  get isAtomic(): boolean {
    return this.current.atomicDepth > 0;
  }

  beginAtomic(): void {
    this.current.atomicDepth++;
  }

  endAtomic(): void {
    this.current.atomicDepth--;
  }

  yieldTurn(): void {
    this.yielded = true;
  }

  /** Called after each step: gives the registers of `context` to the thread that steps next. */
  advance(context: Context, lastNode: Node): void {
    const yielded = this.yielded;
    this.yielded = false;
    this.countStep(context, lastNode);
    if (this.current.unfinishedChildren > 0) {
      this.switchToNext(context);
    } else if (this.current.control.isEmpty()) {
      this.finishCurrent(context);
    } else if (this.turnIsOver(yielded)) {
      this.queue.push(this.current);
      this.switchToNext(context);
    }
  }

  private countStep(context: Context, lastNode: Node): void {
    if (this.current.parent === null) {
      this.stepsOfThreads = 0;
    } else if (++this.stepsOfThreads > this.maxSteps) {
      handleRuntimeError(
        context,
        new UserError(
          `The threads have run for ${this.maxSteps} steps: a deadlock is possible`,
          lastNode as ExprNS.Expr,
        ),
      );
    }
  }

  private finishCurrent(context: Context): void {
    const { parent } = this.current;
    if (parent === null) return;
    parent.unfinishedChildren--;
    if (parent.unfinishedChildren === 0) this.queue.push(parent);
    this.switchToNext(context);
  }

  private turnIsOver(yielded: boolean): boolean {
    // A thread that runs alone draws no numbers, so that a seed gives the same schedule wherever
    // the program starts its threads.
    if (this.queue.length === 0 || this.isAtomic) return false;
    if (this.stepsLeftInTurn === 0) {
      this.stepsLeftInTurn = 1 + Math.floor(this.random() * MAX_TURN);
    }
    this.stepsLeftInTurn--;
    return yielded || this.stepsLeftInTurn === 0;
  }

  private switchToNext(context: Context): void {
    this.current = this.queue.shift()!;
    this.stepsLeftInTurn = 0;
    context.control = this.current.control;
    context.stash = this.current.stash;
    context.runtime.environments = this.current.environments;
  }
}
