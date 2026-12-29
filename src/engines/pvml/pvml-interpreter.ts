import {
  floorDivideFloats,
  moduloFloats,
  powerFloats,
  powerIntNegative,
  PyArithError,
  toFloat,
  trueDivideInts,
} from "../../stdlib/py-arithmetic";
import { compareCodePoints } from "../../stdlib/py-strings";
import { EqualityStep, structurallyEqual } from "../../stdlib/structural-equality";
import { toPythonString } from "../../stdlib/utils";
import { complexEquals, numericCompare, pythonMod } from "../cse/utils";
import { PyComplexNumber } from "../../types";
import {
  CLEAR_ALL_TIMEOUT_PRIMITIVE_INDEX,
  executePrimitive,
  INPUT_PRIMITIVE_INDEX,
  SET_TIMEOUT_PRIMITIVE_INDEX,
} from "./builtins";
import { runsWithoutModuleCalls } from "./sync-eligibility";
import { chunkFinished, chunkStarted, whenNoChunkRuns, type PVMLTimers } from "./timers";
import { pvmlBoxToCseValue } from "./cse-interop";
import {
  FreeVariableUnboundError,
  IndexError,
  ListIndexTypeError,
  ListMultiplyTypeError,
  NameError,
  PVMLInterpreterError,
  UnassignedLocalError,
  UnsupportedOperandTypeError,
  OverflowError,
  RecursionError,
  ZeroDivisionError,
} from "./errors";
import { RECURSION_ERROR_MESSAGE } from "../../errors/recursion";
import OpCodes from "./opcodes";
import {
  getPVMLType,
  isPVMLObject,
  PVMLArray,
  PVMLBoxType,
  PVMLClosure,
  PVMLEnvironment,
  PVMLExtern,
  PVMLHostCall,
  PVMLIR,
  PVMLIterator,
  PVMLProgram,
  PVMLType,
} from "./types";
import { charAtCodePoint, codePointLength } from "../../utils/codePoints";

/** Whether a value is excluded from §1/§2's `==`/`!=` entirely: bool (no `True == 1`) and function
 * values, closures and primitives alike (equality without `is` is undefined until §3/§4). See
 * docs/specs/python_typing_middle_12.tex. Mirrors `excludedFromChapter12Equality` in
 * src/engines/cse/operators.ts. */
function isExcludedFromChapter12Equality(value: PVMLBoxType): boolean {
  if (typeof value === "boolean") return true;
  return isPVMLObject(value) && (value.type === "closure" || value.type === "primitive");
}

/** An `int` (bigint) or `float` (number): the orderable numeric types, as the CSE machine's
 * `isNumeric`, and the only ones `//` and `%` accept (complex has neither). `isArithmeticValue` is
 * the wider set. */
function isNumericValue(value: PVMLBoxType): value is number | bigint {
  return typeof value === "number" || typeof value === "bigint";
}

/** An `int`, `float` or `complex`: every type `+`/`-`/`*`/`/`/`**` and `==`/`!=` operate on (see
 * docs/specs/python_typing_3.tex's `**` table and CSE's `isCoercedComplex`). Ordering and `//`/`%`
 * use the narrower `isNumericValue`. */
function isArithmeticValue(value: PVMLBoxType): value is number | bigint | PyComplexNumber {
  return typeof value === "number" || typeof value === "bigint" || value instanceof PyComplexNumber;
}

/** Promotes a number/bigint/complex value to PyComplexNumber, for mixed
 * arithmetic where at least one operand is already complex. */
function toComplex(value: number | bigint | PyComplexNumber): PyComplexNumber {
  if (value instanceof PyComplexNumber) return value;
  return typeof value === "bigint"
    ? PyComplexNumber.fromBigInt(value)
    : PyComplexNumber.fromNumber(value);
}

/**
 * Complex division by CPython's scaled algorithm, which avoids overflow (as PyComplexNumber.div in
 * src/types/value-types.ts). Reimplemented because that method reports division by zero through the
 * CSE machine's Context, which PVML does not have; this raises PVML's own ZeroDivisionError, as every
 * other arithmetic opcode here does.
 */
function complexDiv(a: PyComplexNumber, b: PyComplexNumber): PyComplexNumber {
  const denominator = b.real * b.real + b.imag * b.imag;
  if (denominator === 0) throw new ZeroDivisionError("complex division by zero");

  const absC = Math.abs(b.real);
  const absD = Math.abs(b.imag);
  let real: number;
  let imag: number;
  if (absD < absC) {
    const ratio = b.imag / b.real;
    const denom = b.real + b.imag * ratio;
    real = (a.real + a.imag * ratio) / denom;
    imag = (a.imag - a.real * ratio) / denom;
  } else {
    const ratio = b.real / b.imag;
    const denom = b.imag + b.real * ratio;
    real = (a.real * ratio + a.imag) / denom;
    imag = (a.imag * ratio - a.real) / denom;
  }
  return new PyComplexNumber(real, imag);
}

const __DEBUG__ =
  typeof (globalThis as Record<string, unknown>).__DEBUG__ !== "undefined" &&
  (globalThis as Record<string, unknown>).__DEBUG__;
const debug: (msg: string) => void = __DEBUG__ ? (msg: string) => console.log(msg) : () => {};

/**
 * TypeScript-based PVML Interpreter
 *
 * This interpreter runs PVML bytecode directly without needing WASM assembly.
 */

/**
 * Call frame for function execution
 */
interface CallFrame {
  closure: PVMLClosure;
  ir: PVMLIR;
  pc: number;
  env: PVMLEnvironment;
  stack: PVMLBoxType[];
  callerFrame: CallFrame | null;
  /** Where a frame running code without lines was tail-called from. */
  tailCallLine?: number;
}

/**
 * PVML Interpreter
 */
export class PVMLInterpreter {
  private program: PVMLProgram;
  private currentFrame: CallFrame | null;
  /** Backing store for LDGG/STGG (see opcodes.ts): a growable, name-indexed global environment,
   * separate from the fixed-slot PVMLEnvironment chain of locals. Populated only when the program was
   * compiled in `useGlobalMap` mode. A caller can supply it (see constructor) to share it across
   * instances, so a later REPL chunk sees an earlier chunk's globals. */
  private globalEnv: Map<string, PVMLBoxType>;
  private halted: boolean;
  private readonly onOutput: (msg: string) => void;

  private maxStackSize: number = 10000;
  private maxCallDepth: number = 1000;
  private callDepth: number = 0;

  private instructionCount: number = 0;
  /** No default cap: PVML runs in a web worker, which the frontend terminates to stop runaway code
   * (the transpiler/py2js path has no worker boundary). A caller can pass `maxInstructions`. */
  private maxInstructionLimit: number = Infinity;

  /** The SICPy chapter (1-4) `program` was compiled for. Error construction needs it because a "pair"
   * and a length-2 "list" are the same runtime value (see Context.variant in
   * src/engines/cse/context.ts). Defaults to 4, as in the CSE machine. */
  private variant: number = 4;

  /** An imported-module function call that `dispatchCall` parked instead of running, because the
   * extern's `fn` is async and `step()` is not. `executeAsync`'s driver loop awaits it right after
   * the step that set it. If it is still set where nothing can await (`invokeValue`'s nested loop),
   * that is an error; `execute()` refuses extern calls up front via `allowExtern`. */
  private pendingExtern?: { extern: PVMLExtern; args: PVMLBoxType[] };
  private readonly requestInput?: (prompt?: string) => Promise<string>;
  private readonly hostCall: PVMLHostCall = Object.assign(
    (f: PVMLBoxType, a: PVMLBoxType[]) => this.invokeValueAsync(f, a),
    { sync: (f: PVMLBoxType, a: PVMLBoxType[]) => this.invokeValueIfSync(f, a) },
  );
  private readonly timers?: PVMLTimers;
  // Parked like an imported module function, since waiting for the host is async.
  private readonly inputExtern: PVMLExtern = {
    type: "extern",
    name: "input",
    fn: async args => this.readInput(args),
  };
  private currentCallLocation?: { start: number; end: number };
  private readonly onCallLocation?: (start: number, end: number) => void;
  /** See the constructor option of the same name. */
  private readonly drawData?: (args: PVMLBoxType[]) => void;
  /** True only while `executeAsync`'s driver loop is running — the only
   * context able to await a pendingExtern. See PVMLExtern's doc comment. */
  private allowExtern = false;
  /** See the constructor option of the same name. */
  private legacyArraySemantics: boolean;

  constructor(
    program: PVMLProgram,
    options?: {
      maxStackSize?: number;
      maxCallDepth?: number;
      maxInstructions?: number;
      sendOutput?: (msg: string) => void;
      /** Pre-existing global environment to use (and mutate in place) instead
       * of starting with an empty one — see `globalEnv` above. */
      globalEnv?: Map<string, PVMLBoxType>;
      /** This chunk's source text, exposed to Python code as the `__program__` global, as in the CSE
       * machine's `pyDefineVariable(context, "__program__", ...)` (interpreter.ts). It overwrites any
       * earlier value in a shared `globalEnv`: the latest chunk wins, as in CSE. Meaningful only for
       * `useGlobalMap` programs; see getTokenAnnotation's `__program__` case. */
      programText?: string;
      /** The chapter `program` was compiled for — see `variant` above. */
      variant?: number;
      /** Receives a source span immediately before a dynamic call dispatch. */
      onCallLocation?: (start: number, end: number) => void;
      /** Receives `draw_data`'s arguments — see `executePrimitive`'s parameter of the same name. */
      drawData?: (args: PVMLBoxType[]) => void;
      /** Answers `input()`, with its prompt if it has one. Without it, `input()` is an error. */
      requestInput?: (prompt?: string) => Promise<string>;
      /** Runs `set_timeout` callbacks. Without it, `set_timeout` does nothing. */
      timers?: PVMLTimers;
      /**
       * Set only when `program` was compiled with `targetsPynter: true` (see PVMLCompiler), e.g. via the
       * assembler's disassemble(assemble(...)) round trip (pvml-assembler.test.ts), the only place this
       * interpreter runs that dialect. That mode makes int and float the same JS `number`, as native
       * Pynter's NaN-boxed numbers are, so the spec's index-type and bounds checks (see
       * loadArrayElement/storeArrayElement) cannot tell an int index from a float one. Instead an
       * out-of-bounds read yields `undefined` and an out-of-bounds write grows the array, as native
       * Pynter's siarray_get/siarray_put do.
       */
      legacyArraySemantics?: boolean;
    },
  ) {
    this.program = program;
    this.currentFrame = null;
    this.globalEnv = options?.globalEnv ?? new Map();
    if (options?.programText !== undefined) {
      this.globalEnv.set("__program__", options.programText);
    }
    this.halted = false;
    this.onOutput = options?.sendOutput ?? (() => {});
    this.onCallLocation = options?.onCallLocation;
    this.drawData = options?.drawData;
    this.requestInput = options?.requestInput;
    this.timers = options?.timers;
    this.legacyArraySemantics = options?.legacyArraySemantics ?? false;

    if (options) {
      if (options.maxStackSize) this.maxStackSize = options.maxStackSize;
      if (options.maxCallDepth) this.maxCallDepth = options.maxCallDepth;
      if (options.maxInstructions) this.maxInstructionLimit = options.maxInstructions;
      if (options.variant) this.variant = options.variant;
    }
  }

  /** The current global environment: pass it to the next PVMLInterpreter of a REPL so that chunk sees
   * this chunk's definitions. */
  getGlobalEnv(): Map<string, PVMLBoxType> {
    return this.globalEnv;
  }

  /** Shared setup for execute()/executeAsync(): builds the entry frame and
   * resets per-run counters. */
  private prepareEntry(): void {
    const entryPointIndex = this.program.entryPoint;
    const entryFunction = this.program.functions[entryPointIndex];

    if (!entryFunction) {
      throw new Error(`Entry point function at index ${entryPointIndex} not found`);
    }

    const entryClosure: PVMLClosure = {
      type: "closure",
      ir: entryFunction,
      functionIndex: entryPointIndex,
      parentEnv: null,
    };

    const entryEnv = new PVMLEnvironment(entryFunction.envSize, null);

    this.currentFrame = {
      closure: entryClosure,
      ir: entryFunction,
      pc: 0,
      env: entryEnv,
      stack: [],
      callerFrame: null,
    };

    this.callDepth = 1;
    this.halted = false;
    this.instructionCount = 0;
  }

  /** Result of a finished run: top of stack, or undefined. Shared by
   * run()/executeAsync(). */
  private finishResult(): PVMLBoxType {
    return this.currentFrame && this.currentFrame.stack.length > 0
      ? this.currentFrame.stack[this.currentFrame.stack.length - 1]
      : undefined;
  }

  /**
   * Execute the program and return the result
   */
  execute(): PVMLBoxType {
    this.prepareEntry();
    return this.run();
  }

  /**
   * Like execute(), but runs programs that call imported-module functions (PVMLExtern values; see
   * modules.ts). Dispatch stays the synchronous step(); only an extern call suspends: dispatchCall
   * parks it in `pendingExtern`, this loop awaits its async fn, pushes the result where CALLP would
   * have pushed a primitive's (a tail-call extern works too: the compiler emits RETG after CALLT),
   * and resumes. A program without imports pays one field check per instruction.
   */
  async executeAsync(): Promise<PVMLBoxType> {
    this.prepareEntry();
    this.allowExtern = true;
    const entryFrame = this.currentFrame;
    if (this.timers) chunkStarted(this.timers);
    try {
      while (!this.halted && this.currentFrame) {
        this.step();
        if (this.pendingExtern) {
          const { extern, args } = this.pendingExtern;
          this.pendingExtern = undefined;
          this.push(await extern.fn(args, this.hostCall));
        }
      }
    } catch (error) {
      this.placeError(error);
      // The timers the chunk scheduled run on this interpreter next, so they must not inherit
      // the frames and call depth of the failure.
      if (entryFrame) {
        entryFrame.stack = [];
        this.currentFrame = entryFrame;
      }
      this.callDepth = 1;
      this.halted = true;
      this.pendingExtern = undefined;
      throw error;
    } finally {
      this.allowExtern = false;
      if (this.timers) chunkFinished(this.timers);
    }
    return this.finishResult();
  }

  /**
   * Main interpreter loop — dispatch from typed arrays
   */
  private run(): PVMLBoxType {
    while (!this.halted && this.currentFrame) {
      this.step();
    }

    return this.finishResult();
  }

  /**
   * Executes exactly one instruction, one iteration of run()'s dispatch loop. invokeValue() uses it
   * to drive a nested call (a primitive calling back into user code) to completion by stepping until
   * control returns to the calling frame. run() is a flat loop over single steps linked by
   * `currentFrame`/`callerFrame`, so this needs no resumable step machine, unlike the CSE machine.
   */
  private step(): void {
    try {
      this.executeInstruction();
    } catch (error) {
      this.placeError(error);
      throw error;
    }
  }

  // The innermost frame with a line places the error: frames of the prelude have none.
  private placeError(error: unknown): void {
    if (typeof error !== "object" || error === null) return;
    const placed = error as { line?: number };
    let frame = this.currentFrame;
    while (frame && placed.line === undefined) {
      const line = frame.ir.lines ? frame.ir.lines[frame.pc - 1] : frame.tailCallLine;
      if (line) placed.line = line;
      frame = frame.callerFrame;
    }
  }

  private executeInstruction(): void {
    if (!this.currentFrame) {
      throw new Error("No current frame");
    }

    if (this.instructionCount >= this.maxInstructionLimit) {
      throw new Error(`Exceeded maximum instruction limit (${this.maxInstructionLimit})`);
    }
    this.instructionCount++;

    const frame = this.currentFrame;
    const ir = frame.ir;

    if (frame.pc >= ir.count) {
      throw new Error(`PC ${frame.pc} out of bounds for function ${frame.closure.functionIndex}`);
    }

    const pc = frame.pc;
    frame.pc++;

    const op = ir.opcodes[pc];
    const a1 = ir.arg1s[pc];
    const a2 = ir.arg2s[pc];
    this.currentCallLocation = ir.callLocations[pc];

    if (__DEBUG__)
      debug(
        `PC=${pc} | ${OpCodes[op] || `UNKNOWN(${op})`} ${a1} ${a2} | Stack: [${frame.stack.map(v => JSON.stringify(PVMLInterpreter.toJSValue(v))).join(", ")}]`,
      );

    switch (op) {
      // Load constant instructions
      case OpCodes.LGCI:
      case OpCodes.LDCI:
        this.push(a1);
        break;

      case OpCodes.LGCF32:
      case OpCodes.LDCF32:
      case OpCodes.LGCF64:
      case OpCodes.LDCF64:
        this.push(a1);
        break;

      case OpCodes.LGCB0:
      case OpCodes.LDCB0:
        this.push(false);
        break;

      case OpCodes.LGCB1:
      case OpCodes.LDCB1:
        this.push(true);
        break;

      case OpCodes.LGCU:
        this.push(undefined);
        break;

      case OpCodes.LGCN:
        this.push(null);
        break;

      case OpCodes.LGCS:
        this.push(ir.strings[a1]);
        break;

      // Arbitrary-precision int literal: a1 indexes the bigint pool (PVMLIR's `bigints`), as LGCS
      // indexes the string table.
      case OpCodes.LGCBI:
        this.push(ir.bigints[a1]);
        break;

      // Complex literal: a1 indexes the complex pool (PVMLIR's `complexes`).
      case OpCodes.LGCC:
        this.push(ir.complexes[a1]);
        break;

      // Name-indexed global (see `globalEnv`): a1 is a string-table index, as in LGCS.
      case OpCodes.LDGG: {
        const globalName = ir.strings[a1];
        // `.get()` cannot tell an assigned None (a `null` entry) from a missing entry (`undefined`).
        if (!this.globalEnv.has(globalName)) {
          // Python's LEGB rule: a name that is not (yet) a global is looked up among the builtins.
          // So `print(1)` before a module-level `print = 0` still calls the builtin.
          const builtin = this.program.builtinFallbacks.get(globalName);
          if (builtin === undefined) {
            throw new NameError(`NameError: name '${globalName}' is not defined`);
          }
          this.push(builtin);
          break;
        }
        this.push(this.globalEnv.get(globalName));
        break;
      }

      case OpCodes.STGG:
        this.globalEnv.set(ir.strings[a1], this.pop());
        break;

      // Stack operations
      case OpCodes.POPG:
      case OpCodes.POPB:
      case OpCodes.POPF:
        this.pop();
        break;

      case OpCodes.DUP: {
        const top = this.peek();
        this.push(top);
        break;
      }

      // Arithmetic operations
      case OpCodes.ADDG: {
        const right = this.pop();
        const left = this.pop();
        const leftType = getPVMLType(left);
        const rightType = getPVMLType(right);

        if (isArithmeticValue(left) && isArithmeticValue(right)) {
          this.push(PVMLInterpreter.numericArith("+", left, right));
        } else if (leftType === PVMLType.STRING && rightType === PVMLType.STRING) {
          this.push((left as string) + (right as string));
        } else {
          throw new UnsupportedOperandTypeError(this.variant, "+", leftType, rightType);
        }
        break;
      }
      case OpCodes.ADDF: {
        const right = this.pop() as number;
        const left = this.pop() as number;
        this.push(left + right);
        break;
      }
      case OpCodes.SUBG: {
        const right = this.pop();
        const left = this.pop();
        const leftType = getPVMLType(left);
        const rightType = getPVMLType(right);

        if (isArithmeticValue(left) && isArithmeticValue(right)) {
          this.push(PVMLInterpreter.numericArith("-", left, right));
        } else {
          throw new UnsupportedOperandTypeError(this.variant, "-", leftType, rightType);
        }
        break;
      }
      case OpCodes.SUBF: {
        const right = this.pop() as number;
        const left = this.pop() as number;
        this.push(left - right);
        break;
      }
      case OpCodes.MULG: {
        const right = this.pop();
        const left = this.pop();
        const leftType = getPVMLType(left);
        const rightType = getPVMLType(right);

        // `list * int` is §3/§4 only: at §2, an array value is a cons pair
        // (see visitCallExpr's pair() builtin), which has no `*` row at any
        // chapter (docs/specs/python_typing_middle_34.tex vs _middle_12.tex).
        const isListOperand =
          this.variant >= 3 &&
          ((isPVMLObject(left) && left.type === "array") ||
            (isPVMLObject(right) && right.type === "array"));

        if (isArithmeticValue(left) && isArithmeticValue(right)) {
          this.push(PVMLInterpreter.numericArith("*", left, right));
        } else if (
          isListOperand &&
          isPVMLObject(left) &&
          left.type === "array" &&
          typeof right === "bigint"
        ) {
          this.push(this.repeatArray(left, right));
        } else if (
          isListOperand &&
          isPVMLObject(right) &&
          right.type === "array" &&
          typeof left === "bigint"
        ) {
          this.push(this.repeatArray(right, left));
        } else if (isListOperand) {
          // `list * bool`/`list * float`/`list * list`: bool is deliberately
          // not accepted as a count even though it's numeric-ish (see
          // docs/specs/python_typing_middle_34.tex).
          throw new ListMultiplyTypeError();
        } else {
          throw new UnsupportedOperandTypeError(this.variant, "*", leftType, rightType);
        }
        break;
      }
      case OpCodes.MULF: {
        const right = this.pop() as number;
        const left = this.pop() as number;
        this.push(left * right);
        break;
      }
      case OpCodes.DIVG: {
        const right = this.pop();
        const left = this.pop();
        const leftType = getPVMLType(left);
        const rightType = getPVMLType(right);

        if (isArithmeticValue(left) && isArithmeticValue(right)) {
          this.push(PVMLInterpreter.numericArith("/", left, right));
        } else {
          throw new UnsupportedOperandTypeError(this.variant, "/", leftType, rightType);
        }
        break;
      }
      case OpCodes.DIVF: {
        const right = this.pop() as number;
        const left = this.pop() as number;
        if (right === 0) throw new ZeroDivisionError("division by zero");
        this.push(left / right);
        break;
      }
      case OpCodes.FLOORDIVG: {
        const right = this.pop();
        const left = this.pop();
        const leftType = getPVMLType(left);
        const rightType = getPVMLType(right);

        if (isNumericValue(left) && isNumericValue(right)) {
          this.push(PVMLInterpreter.numericArith("//", left, right));
        } else {
          throw new UnsupportedOperandTypeError(this.variant, "//", leftType, rightType);
        }
        break;
      }
      case OpCodes.FLOORDIVF: {
        const right = this.pop() as number;
        const left = this.pop() as number;
        if (right === 0) throw new ZeroDivisionError("division by zero");
        this.push(PVMLInterpreter.arith(() => floorDivideFloats(left, right)));
        break;
      }
      case OpCodes.MODG: {
        const right = this.pop();
        const left = this.pop();
        const leftType = getPVMLType(left);
        const rightType = getPVMLType(right);
        if (isNumericValue(left) && isNumericValue(right)) {
          this.push(PVMLInterpreter.numericArith("%", left, right));
        } else {
          throw new UnsupportedOperandTypeError(this.variant, "%", leftType, rightType);
        }
        break;
      }
      case OpCodes.MODF: {
        const right = this.pop() as number;
        const left = this.pop() as number;
        if (right === 0) throw new ZeroDivisionError("integer modulo by zero");
        this.push(PVMLInterpreter.arith(() => moduloFloats(left, right)));
        break;
      }
      case OpCodes.POWG: {
        const right = this.pop();
        const left = this.pop();
        const leftType = getPVMLType(left);
        const rightType = getPVMLType(right);

        if (isArithmeticValue(left) && isArithmeticValue(right)) {
          this.push(PVMLInterpreter.powArith(left, right));
        } else {
          throw new UnsupportedOperandTypeError(this.variant, "**", leftType, rightType);
        }
        break;
      }
      // Unary operations
      case OpCodes.NEGG: {
        const operand = this.pop();
        const operandType = getPVMLType(operand);
        if (typeof operand === "number") {
          this.push(-operand);
        } else if (typeof operand === "bigint") {
          this.push(-operand);
        } else if (operand instanceof PyComplexNumber) {
          this.push(new PyComplexNumber(-operand.real, -operand.imag));
        } else {
          throw new UnsupportedOperandTypeError(this.variant, "-", operandType);
        }
        break;
      }
      case OpCodes.NEGF: {
        const operand = this.pop() as number;
        this.push(-operand);
        break;
      }
      case OpCodes.NOTG: {
        const operand = this.pop();
        if (typeof operand !== "boolean") {
          throw new UnsupportedOperandTypeError(this.variant, "not", getPVMLType(operand));
        }
        this.push(!operand);
        break;
      }
      case OpCodes.NOTB:
        this.negateBoolean();
        break;

      // Comparison operations
      case OpCodes.LTG:
        this.genericOrderedComparison("<");
        break;
      case OpCodes.LTF:
        this.lessThanNumbers();
        break;

      case OpCodes.GTG:
        this.genericOrderedComparison(">");
        break;
      case OpCodes.GTF:
        this.greaterThanNumbers();
        break;

      case OpCodes.LEG:
        this.genericOrderedComparison("<=");
        break;
      case OpCodes.LEF:
        this.lessThanOrEqualNumbers();
        break;

      case OpCodes.GEG:
        this.genericOrderedComparison(">=");
        break;
      case OpCodes.GEF:
        this.greaterThanOrEqualNumbers();
        break;

      case OpCodes.EQG:
      case OpCodes.EQF:
      case OpCodes.EQB:
        this.strictEqual();
        break;

      case OpCodes.NEQG:
      case OpCodes.NEQF:
      case OpCodes.NEQB:
        this.strictNotEqual();
        break;

      // §1/§2-restricted comparisons (see opcodes.ts): bool/function operands
      // are rejected outright, rather than the §3/§4 opcodes' bool-as-int
      // coercion (LTG/GTG/LEG/GEG/EQG/NEQG above).
      case OpCodes.LTG12:
        this.genericOrderedComparison12("<");
        break;
      case OpCodes.GTG12:
        this.genericOrderedComparison12(">");
        break;
      case OpCodes.LEG12:
        this.genericOrderedComparison12("<=");
        break;
      case OpCodes.GEG12:
        this.genericOrderedComparison12(">=");
        break;
      case OpCodes.EQG12:
        this.strictEqual12();
        break;
      case OpCodes.NEQG12:
        this.strictNotEqual12();
        break;

      case OpCodes.EQP:
        this.identityEqual();
        break;
      case OpCodes.NEQP:
        this.identityNotEqual();
        break;

      // Variable operations
      case OpCodes.LDLG:
        this.loadLocal(a1);
        break;
      case OpCodes.LDLF:
      case OpCodes.LDLB:
        this.loadLocal(a1);
        break;

      case OpCodes.STLG:
      case OpCodes.STLF:
      case OpCodes.STLB:
        this.storeLocal(a1);
        break;

      case OpCodes.LDPG:
      case OpCodes.LDPF:
      case OpCodes.LDPB:
        this.loadParent(a1, a2);
        break;

      case OpCodes.STPG:
      case OpCodes.STPF:
      case OpCodes.STPB:
        this.storeParent(a1, a2);
        break;

      // Control flow
      case OpCodes.BR:
        this.branch(a1);
        break;

      case OpCodes.BRT:
        this.branchIfTrue(a1);
        break;

      case OpCodes.BRF:
        this.branchIfFalse(a1);
        break;

      // Function operations
      case OpCodes.NEWC:
        this.createClosure(a1);
        break;

      case OpCodes.NEWCP:
        this.push({ type: "primitive", primitiveIndex: a1 });
        break;

      case OpCodes.CALL:
        this.call(a1, false);
        break;

      case OpCodes.CALLT:
        this.call(a1, true);
        break;

      case OpCodes.CALLP:
      case OpCodes.CALLTP:
        this.callPrimitive(a1, a2);
        break;

      case OpCodes.CALLA:
        this.callWithArray(false);
        break;

      case OpCodes.CALLTA:
        this.callWithArray(true);
        break;

      case OpCodes.RETG:
      case OpCodes.RETF:
      case OpCodes.RETB:
        this.return();
        break;

      case OpCodes.RETU:
        this.push(undefined);
        this.return();
        break;

      case OpCodes.RETN:
        this.push(null);
        this.return();
        break;

      // Array operations
      case OpCodes.NEWA:
        this.createArray(a1);
        break;

      case OpCodes.LDAG:
      case OpCodes.LDAB:
      case OpCodes.LDAF:
        this.loadArrayElement();
        break;

      case OpCodes.STAG:
      case OpCodes.STAB:
      case OpCodes.STAF:
        this.storeArrayElement();
        break;

      // Iterator opcodes
      case OpCodes.NEWITER: {
        const iterable = this.pop();
        if (isPVMLObject(iterable)) {
          if (iterable.type === "array") {
            const iter: PVMLIterator = {
              type: "iterator",
              kind: "list",
              array: iterable,
              index: 0,
            };
            this.push(iter);
          } else if (iterable.type === "iterator") {
            this.push(iterable); // identity
          } else {
            throw new Error("NEWITER: value is not iterable");
          }
        } else {
          throw new Error("NEWITER: value is not iterable");
        }
        break;
      }

      case OpCodes.FOR_ITER: {
        const iter = this.peek() as PVMLIterator;
        let done = false;
        let nextValue: PVMLBoxType = undefined;

        if (iter.kind === "range") {
          const going = iter.step! > 0 ? iter.current! < iter.stop! : iter.current! > iter.stop!;
          if (going) {
            nextValue = iter.current!;
            iter.current! += iter.step!;
          } else {
            done = true;
          }
        } else {
          // "list"
          if (iter.index! < iter.array!.elements.length) {
            nextValue = iter.array!.elements[iter.index!++];
          } else {
            done = true;
          }
        }

        if (done) {
          this.pop(); // remove iterator from stack
          this.branch(a1);
        } else {
          this.push(nextValue);
        }
        break;
      }

      // Environment operations
      case OpCodes.NEWENV:
        // Usually handled by CALL, but can be no-op here
        break;

      case OpCodes.POPENV:
        // Usually handled by RETG, but can be no-op here
        break;

      case OpCodes.NOP:
        // Do nothing
        break;

      default:
        throw new Error(`Unimplemented opcode: ${op} (${OpCodes[op] || "UNKNOWN"})`);
    }
  }

  // ========================================================================
  // Stack Operations
  // ========================================================================

  private push(value: PVMLBoxType): void {
    if (!this.currentFrame) {
      throw new Error("No current frame for push");
    }
    if (this.currentFrame.stack.length >= this.maxStackSize) {
      throw new Error(`Stack overflow (max: ${this.maxStackSize})`);
    }
    this.currentFrame.stack.push(value);
  }

  private pop(): PVMLBoxType {
    if (!this.currentFrame) {
      throw new Error("No current frame for pop");
    }
    if (this.currentFrame.stack.length === 0) {
      if (__DEBUG__)
        debug(`STACK UNDERFLOW! Current frame: ${this.currentFrame.closure.functionIndex}`);
      throw new Error("Stack underflow");
    }
    const value = this.currentFrame.stack.pop()!;
    if (__DEBUG__) debug(`  Popped: ${JSON.stringify(PVMLInterpreter.toJSValue(value))}`);
    return value;
  }

  private peek(offset: number = 0): PVMLBoxType {
    if (!this.currentFrame) {
      throw new Error("No current frame for peek");
    }
    const index = this.currentFrame.stack.length - 1 - offset;
    if (index < 0) {
      throw new Error("Stack underflow on peek");
    }
    return this.currentFrame.stack[index];
  }

  // ========================================================================
  // Arithmetic/Logical Operations
  // ========================================================================

  private negateBoolean(): void {
    const operand = this.pop() as boolean;
    this.push(!operand);
  }

  private lessThanNumbers(): void {
    const right = this.pop() as number;
    const left = this.pop() as number;
    this.push(left < right);
  }

  private greaterThanNumbers(): void {
    const right = this.pop() as number;
    const left = this.pop() as number;
    this.push(left > right);
  }

  private lessThanOrEqualNumbers(): void {
    const right = this.pop() as number;
    const left = this.pop() as number;
    this.push(left <= right);
  }

  private greaterThanOrEqualNumbers(): void {
    const right = this.pop() as number;
    const left = this.pop() as number;
    this.push(left >= right);
  }

  /** Booleans take part in `==`/`!=` and ordering as the ints they are at §3/§4 (`True == 1`), as in
   * CPython. Other values pass through. Used only by the §3/§4 comparison opcodes, not their §1/§2
   * counterparts (EQG12 etc.), which reject bool. Coerces to bigint, as every Python int is here (see
   * PVMLType.BIGINT). */
  private static asNumberIfBool(value: PVMLBoxType): PVMLBoxType {
    return typeof value === "boolean" ? (value ? 1n : 0n) : value;
  }

  /**
   * `==`/`!=` between two numeric (int/float/complex) values. Same-type values compare exactly; a
   * mixed bigint/float pair goes through `numericCompare` (../cse/utils, shared with CSE) to get the
   * magnitude right. If either side is complex, `complexEquals` (../cse/utils) compares the imaginary
   * parts and then the real parts exactly (`1 == (1+0j)` is True, `2**64 + 1 == 2.0**64 + 0j` is
   * False, as in CPython). NaN is unequal to everything, itself included.
   */
  private static numericEquals(
    left: number | bigint | PyComplexNumber,
    right: number | bigint | PyComplexNumber,
  ): boolean {
    if (left instanceof PyComplexNumber || right instanceof PyComplexNumber) {
      return complexEquals(left, right);
    }
    if (typeof left === "number" && Number.isNaN(left)) return false;
    if (typeof right === "number" && Number.isNaN(right)) return false;
    if (typeof left === "bigint" && typeof right === "bigint") return left === right;
    if (typeof left === "number" && typeof right === "number") return left === right;
    return numericCompare(left, right) === 0;
  }

  /** `<`/`>`/`<=`/`>=` between two int/float values: the same exact/mixed split as `numericEquals`,
   * and every comparison with a NaN is False. */
  private static numericOrder(
    op: "<" | ">" | "<=" | ">=",
    left: number | bigint,
    right: number | bigint,
  ): boolean {
    if (typeof left === "number" && Number.isNaN(left)) return false;
    if (typeof right === "number" && Number.isNaN(right)) return false;
    const cmp = numericCompare(left, right);
    switch (op) {
      case "<":
        return cmp < 0;
      case ">":
        return cmp > 0;
      case "<=":
        return cmp <= 0;
      case ">=":
        return cmp >= 0;
    }
  }

  /**
   * `+`/`-`/`*`/`/`/`//`/`%` between two int/float values, with the CSE machine's promotion rules
   * (src/engines/cse/operators.ts): if either operand is a float, both become floats (a huge bigint
   * may lose precision, as in Python); two ints stay bigint at full precision, except `/`, which
   * always gives a float (PEP 238).
   */
  private static numericArith(
    op: "+" | "-" | "*" | "/" | "//" | "%",
    left: number | bigint | PyComplexNumber,
    right: number | bigint | PyComplexNumber,
  ): number | bigint | PyComplexNumber {
    if (left instanceof PyComplexNumber || right instanceof PyComplexNumber) {
      // Only +, -, * and / reach here with a complex operand: FLOORDIVG and MODG check
      // isNumericValue first, since Python has no complex floor division or modulo.
      const l = toComplex(left);
      const r = toComplex(right);
      switch (op) {
        case "+":
          return l.add(r);
        case "-":
          return l.sub(r);
        case "*":
          return l.mul(r);
        case "/":
          return complexDiv(l, r);
        default:
          throw new PVMLInterpreterError(
            `TypeError: unsupported operand type(s) for ${op}: 'complex'`,
          );
      }
    }
    if (typeof left === "number" || typeof right === "number") {
      const l = PVMLInterpreter.arith(() => toFloat(left));
      const r = PVMLInterpreter.arith(() => toFloat(right));
      switch (op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          if (r === 0) throw new ZeroDivisionError("division by zero");
          return l / r;
        case "//":
          if (r === 0) throw new ZeroDivisionError("division by zero");
          return PVMLInterpreter.arith(() => floorDivideFloats(l, r));
        case "%":
          if (r === 0) throw new ZeroDivisionError("integer modulo by zero");
          return PVMLInterpreter.arith(() => moduloFloats(l, r));
      }
    }
    const l = left;
    const r = right;
    switch (op) {
      case "+":
        return l + r;
      case "-":
        return l - r;
      case "*":
        return l * r;
      case "/":
        if (r === 0n) throw new ZeroDivisionError("division by zero");
        return PVMLInterpreter.arith(() => trueDivideInts(l, r));
      case "//":
        if (r === 0n) throw new ZeroDivisionError("division by zero");
        return (l - pythonMod(l, r)) / r;
      case "%":
        if (r === 0n) throw new ZeroDivisionError("integer modulo by zero");
        return pythonMod(l, r);
    }
  }

  /**
   * `**` per docs/specs/python_typing_3.tex's table: int**int with a non-negative exponent stays an
   * arbitrary-precision int; a negative int exponent, or any float or complex operand, gives a
   * float or complex. `0 ** negative` is a ZeroDivisionError, checked before JS's `**` returns
   * Infinity.
   */
  private static powArith(
    left: number | bigint | PyComplexNumber,
    right: number | bigint | PyComplexNumber,
  ): number | bigint | PyComplexNumber {
    if (left instanceof PyComplexNumber || right instanceof PyComplexNumber) {
      return toComplex(left).pow(toComplex(right));
    }
    if (typeof left === "bigint" && typeof right === "bigint") {
      if (left === 0n && right < 0n) {
        throw new ZeroDivisionError("0.0 cannot be raised to a negative power");
      }
      if (right < 0n) return PVMLInterpreter.arith(() => powerIntNegative(left, right));
      return left ** right;
    }
    const l = PVMLInterpreter.arith(() => toFloat(left));
    const r = PVMLInterpreter.arith(() => toFloat(right));
    return PVMLInterpreter.arith(() => powerFloats(l, r));
  }

  /** Runs CPython's arithmetic (stdlib/py-arithmetic.ts); its errors are errors of this engine. */
  private static arith<T>(compute: () => T): T {
    try {
      return compute();
    } catch (e) {
      if (e instanceof PyArithError) {
        throw e.kind === "ZeroDivisionError"
          ? new ZeroDivisionError(e.message)
          : new OverflowError(`OverflowError: ${e.message}`);
      }
      throw e;
    }
  }

  /** Whether `value` is a NaN float, or a complex value with a NaN real or imaginary component
   * (mirrors the CSE machine's isNaNValue in cse/operators.ts). */
  private static isNaNValue(value: PVMLBoxType): boolean {
    if (typeof value === "number") return Number.isNaN(value);
    if (value instanceof PyComplexNumber)
      return Number.isNaN(value.real) || Number.isNaN(value.imag);
    return false;
  }

  /**
   * Structural equality of two PVML values, with Python semantics. Mirrors the CSE machine's
   * structuralEquals/handleExpandedEquality split (cse/operators.ts), the reference this is checked
   * against in operator-conformance-pvml.test.ts. Numbers compare across int/float/complex via
   * numericEquals; lists element-wise; every other value by `===`, which is by value for the boxed
   * JS primitives (strings, None) and by reference for the rest (closures, primitives, iterators).
   *
   * A top-level NaN is unequal to everything, even itself (`nan == nan` is False in CPython). List
   * elements compare by `x is y or x == y` (via `identical`), so `[math_nan] == [math_nan]` is true.
   *
   * With `restrictChapter12`, `isExcludedFromChapter12Equality` applies at every level, so a
   * bool/function nested in a list is still an error at §1/§2 (`pair(1, 2) == pair(True, 3)`). `op`
   * only builds that error's message.
   */
  private static valuesEqual(
    left: PVMLBoxType,
    right: PVMLBoxType,
    restrictChapter12: boolean,
    op: "==" | "!=" = "==",
    variant: number = 4,
  ): boolean {
    return structurallyEqual<PVMLBoxType>(left, right, (l, r, top) =>
      PVMLInterpreter.equalityStep(l, r, top, restrictChapter12, op, variant),
    );
  }

  private static equalityStep(
    left: PVMLBoxType,
    right: PVMLBoxType,
    top: boolean,
    restrictChapter12: boolean,
    op: "==" | "!=",
    variant: number,
  ): EqualityStep<PVMLBoxType> {
    if (
      restrictChapter12 &&
      (isExcludedFromChapter12Equality(left) || isExcludedFromChapter12Equality(right))
    ) {
      throw new UnsupportedOperandTypeError(variant, op, getPVMLType(left), getPVMLType(right));
    }
    if (top) {
      if (PVMLInterpreter.isNaNValue(left) || PVMLInterpreter.isNaNValue(right)) return false;
      if (left === right) return true;
    } else if (PVMLInterpreter.identical(left, right)) {
      return true;
    }
    if (isArithmeticValue(left) && isArithmeticValue(right)) {
      return PVMLInterpreter.numericEquals(left, right);
    }
    if (
      isPVMLObject(left) &&
      left.type === "array" &&
      isPVMLObject(right) &&
      right.type === "array"
    ) {
      if (left.elements.length !== right.elements.length) return false;
      return {
        leftKey: left.elements,
        rightKey: right.elements,
        left: left.elements,
        right: right.elements,
      };
    }
    return false;
  }

  private strictEqual(): void {
    const right = PVMLInterpreter.asNumberIfBool(this.pop());
    const left = PVMLInterpreter.asNumberIfBool(this.pop());
    this.push(PVMLInterpreter.valuesEqual(left, right, false, "==", this.variant));
  }

  private strictNotEqual(): void {
    const right = PVMLInterpreter.asNumberIfBool(this.pop());
    const left = PVMLInterpreter.asNumberIfBool(this.pop());
    this.push(!PVMLInterpreter.valuesEqual(left, right, false, "!=", this.variant));
  }

  /** §1/§2's `==`/`!=` (see docs/specs/python_typing_middle_12.tex): bool and
   * function values (closures/primitives) are excluded entirely, even against
   * each other (`True == True` is an error, not `true`) — unlike §3/§4, there
   * is no bool-as-int coercion here at all. */
  private strictEqual12(): void {
    const right = this.pop();
    const left = this.pop();
    this.push(PVMLInterpreter.valuesEqual(left, right, true, "==", this.variant));
  }

  private strictNotEqual12(): void {
    const right = this.pop();
    const left = this.pop();
    this.push(!PVMLInterpreter.valuesEqual(left, right, true, "!=", this.variant));
  }

  /**
   * `is`: identity, as distinct from `==`'s structural equality (docs/specs/python_typing_tail_34.tex;
   * mirrors pyIdentical in cse/operators.ts, checked by operator-conformance-pvml.test.ts). Arrays and
   * closures are boxed JS objects, so `===` compares them by reference: two separately built lists
   * with equal elements are `==` but not `is`. Scalars (number, string, boolean, None) have no
   * identity of their own, so `===` serves; the spec's one hard guarantee, that `None`/`True`/`False`
   * are single instances, holds for free.
   *
   * Complex numbers are boxed (PyComplexNumber) but are immutable scalars with no identity, as in
   * pyIdentical, so two value-equal complex numbers must be `is`-identical: that needs `.equals()`,
   * not `===`.
   *
   * No bool-as-int coercion, unlike EQG/NEQG: `1 is True` must be false.
   *
   * NaN needs its own case: `math_nan` is the only source of a NaN float in this dialect (there is
   * no string-parsing `float()`), and it is a JS `number` primitive with no identity, so
   * `NaN === NaN` is false even for the same NaN. Without the case, `x = math_nan; x is x` would be
   * False. No different NaN can be constructed, so treating any two NaNs as identical is exact.
   */
  private static identical(left: PVMLBoxType, right: PVMLBoxType): boolean {
    if (left === right) return true;
    if (typeof left === "number" && typeof right === "number") {
      return Number.isNaN(left) && Number.isNaN(right);
    }
    if (left instanceof PyComplexNumber && right instanceof PyComplexNumber) {
      // The same value, a nan part too (numbers are compared by value).
      return (
        left.equals(right) || (Object.is(left.real, right.real) && Object.is(left.imag, right.imag))
      );
    }
    return false;
  }

  private identityEqual(): void {
    const right = this.pop();
    const left = this.pop();
    this.push(PVMLInterpreter.identical(left, right));
  }

  private identityNotEqual(): void {
    const right = this.pop();
    const left = this.pop();
    this.push(!PVMLInterpreter.identical(left, right));
  }

  private genericOrderedComparison(op: "<" | ">" | "<=" | ">="): void {
    const right = PVMLInterpreter.asNumberIfBool(this.pop());
    const left = PVMLInterpreter.asNumberIfBool(this.pop());
    const leftType = getPVMLType(left);
    const rightType = getPVMLType(right);

    if (isNumericValue(left) && isNumericValue(right)) {
      this.push(PVMLInterpreter.numericOrder(op, left, right));
      return;
    }
    if (leftType === PVMLType.STRING && rightType === PVMLType.STRING) {
      const l = left as string;
      const r = right as string;
      const c = compareCodePoints(l, r);
      if (op === "<") this.push(c < 0);
      else if (op === ">") this.push(c > 0);
      else if (op === "<=") this.push(c <= 0);
      else this.push(c >= 0);
      return;
    }
    throw new UnsupportedOperandTypeError(this.variant, op, leftType, rightType);
  }

  /** §1/§2's ordering comparisons (see docs/specs/python_typing_middle_12.tex):
   * int/float/string operands only — no bool-as-int coercion (unlike §3/§4's
   * genericOrderedComparison above), so a bool operand is simply rejected. */
  private genericOrderedComparison12(op: "<" | ">" | "<=" | ">="): void {
    const right = this.pop();
    const left = this.pop();
    const leftType = getPVMLType(left);
    const rightType = getPVMLType(right);

    if (isNumericValue(left) && isNumericValue(right)) {
      this.push(PVMLInterpreter.numericOrder(op, left, right));
      return;
    }
    if (leftType === PVMLType.STRING && rightType === PVMLType.STRING) {
      const l = left as string;
      const r = right as string;
      const c = compareCodePoints(l, r);
      if (op === "<") this.push(c < 0);
      else if (op === ">") this.push(c > 0);
      else if (op === "<=") this.push(c <= 0);
      else this.push(c >= 0);
      return;
    }
    throw new UnsupportedOperandTypeError(this.variant, op, leftType, rightType);
  }

  // ========================================================================
  // Variable Operations
  // ========================================================================

  private loadLocal(slot: number): void {
    if (!this.currentFrame) {
      throw new Error("No current frame");
    }
    const value = this.currentFrame.env.get(slot);
    // `undefined` is PVMLEnvironment's initial fill value, never a stored value (None is `null`; see
    // UnassignedLocalError), so this slot was never assigned.
    if (value === undefined) {
      throw new UnassignedLocalError(
        "UnassignedLocalError: local variable referenced before assignment",
      );
    }
    this.push(value);
  }

  private storeLocal(slot: number): void {
    if (!this.currentFrame) {
      throw new Error("No current frame");
    }
    const value = this.pop();
    if (__DEBUG__)
      debug(`[STLG] Storing to slot ${slot}: ${JSON.stringify(PVMLInterpreter.toJSValue(value))}`);
    this.currentFrame.env.set(slot, value);
  }

  private loadParent(slot: number, level: number): void {
    if (!this.currentFrame) {
      throw new Error("No current frame");
    }

    if (__DEBUG__) debug(`[LDPG] Loading from parent env: slot=${slot}, level=${level}`);

    const parentEnv = this.currentFrame.env.getParent(level);
    if (__DEBUG__) debug(`[LDPG] Parent env has ${parentEnv.getSize()} slots`);
    const value = parentEnv.get(slot);
    if (__DEBUG__)
      debug(`[LDPG] Loaded value: ${JSON.stringify(PVMLInterpreter.toJSValue(value))}`);
    // See loadLocal's identical `undefined` check — the enclosing function's
    // own slot hasn't been assigned yet.
    if (value === undefined) {
      throw new FreeVariableUnboundError(
        "FreeVariableUnboundError: free variable referenced before assignment in enclosing scope",
      );
    }
    this.push(value);
  }

  private storeParent(slot: number, level: number): void {
    if (!this.currentFrame) {
      throw new Error("No current frame");
    }
    const value = this.pop();
    const parentEnv = this.currentFrame.env.getParent(level);
    parentEnv.set(slot, value);
  }

  // ========================================================================
  // Control Flow
  // ========================================================================

  private branch(offset: number): void {
    if (!this.currentFrame) {
      throw new Error("No current frame");
    }
    this.currentFrame.pc += offset - 1;
  }

  private branchIfTrue(offset: number): void {
    const condition = this.pop();
    if (typeof condition !== "boolean") {
      throw new UnsupportedOperandTypeError(this.variant, "branch", getPVMLType(condition));
    }
    if (condition) {
      this.branch(offset);
    }
  }

  private branchIfFalse(offset: number): void {
    const condition = this.pop();
    if (typeof condition !== "boolean") {
      throw new UnsupportedOperandTypeError(this.variant, "branch", getPVMLType(condition));
    }
    if (!condition) {
      this.branch(offset);
    }
  }

  // ========================================================================
  // Function Operations
  // ========================================================================

  private createClosure(functionIndex: number): void {
    if (!this.currentFrame) {
      throw new Error("No current frame");
    }

    // Resolve against the running function's own `siblings` table (PVMLIR), not `this.program`, which
    // may be unrelated: a prelude function compiled and run in an earlier PVMLInterpreter must still
    // resolve its self- and sibling references in that compilation's table when a later instance (a
    // later REPL chunk) invokes the closure. invokeValue dispatches through `closure.ir` for the same
    // reason.
    const ir = this.currentFrame.ir.siblings[functionIndex];
    if (!ir) {
      throw new Error(`Function at index ${functionIndex} not found`);
    }

    const closure: PVMLClosure = {
      type: "closure",
      ir,
      functionIndex,
      parentEnv: this.currentFrame.env,
    };

    this.push(closure);
  }

  private call(numArgs: number, isTailCall: boolean): void {
    if (!this.currentFrame) {
      throw new Error("No current frame");
    }

    if (__DEBUG__)
      debug(
        `[CALL] numArgs=${numArgs}, stackSize=${this.currentFrame.stack}, isTail=${isTailCall}`,
      );

    // Stack layout: [... func arg1 arg2 ... argN] with argN on top
    const args = new Array<PVMLBoxType>(numArgs);
    for (let i = numArgs - 1; i >= 0; i--) {
      if (this.currentFrame?.stack.length === 0) {
        throw new Error(`Stack underflow while popping argument ${i}/${numArgs}. Stack was empty.`);
      }
      args[i] = this.pop();
    }

    if (__DEBUG__)
      debug(`[CALL] Popped ${numArgs} args, stack now has ${this.currentFrame.stack.length} items`);

    if (this.currentFrame?.stack.length === 0) {
      throw new Error(
        `Stack underflow while popping function. ` +
          `After popping ${numArgs} arguments, stack is empty. ` +
          `This means the function was never pushed onto the stack. ` +
          `Check that LDLG/LDPG is being emitted before arguments.`,
      );
    }

    const func = this.pop();
    if (__DEBUG__)
      debug(`[CALL] Popped function: ${JSON.stringify(PVMLInterpreter.toJSValue(func))}`);

    this.dispatchCall(func, args, isTailCall);
  }

  /** CALLA/CALLTA: like `call()`, but the argument list comes from a runtime
   * `PVMLArray` (built by the compiler via `_concat_arrays` — see
   * opcodes.ts's CALLA doc comment) instead of a compile-time-fixed count of
   * stack slots, for call-site argument spreading (`f(*xs)`). Stack layout:
   * `[... func argsArray]` with argsArray on top. */
  private callWithArray(isTailCall: boolean): void {
    const argsArray = this.pop();
    if (!isPVMLObject(argsArray) || argsArray.type !== "array") {
      throw new Error(
        `CALLA/CALLTA expected an array of arguments, got: ${JSON.stringify(PVMLInterpreter.toJSValue(argsArray))}`,
      );
    }
    const func = this.pop();
    this.dispatchCall(func, argsArray.elements, isTailCall);
  }

  /**
   * Dispatches a callee with its collected arguments to `executePrimitive` (a `PVMLPrimitive`) or to a
   * new or replaced call frame (a `PVMLClosure`). Shared by `call()`, `callWithArray()` (call-site
   * spread, CALLA/CALLTA) and `invokeValue()` (a primitive calling back into user code); they differ
   * only in how `args` was collected.
   */
  private dispatchCall(func: PVMLBoxType, args: PVMLBoxType[], isTailCall: boolean): void {
    // A tail call mutates the existing frame, so one must exist. A non-tail call always builds a new
    // frame (callerFrame may be null) and the extern branch never touches currentFrame, so
    // invokeValueAsync can re-enter with no current frame, as a timer callback does after
    // executeAsync() has returned. The primitive branch still needs a frame (via push()), which
    // throws its own clear error without one.
    if (!this.currentFrame && isTailCall) {
      throw new Error("No current frame");
    }

    if (!isTailCall && this.callDepth >= this.maxCallDepth) {
      throw new RecursionError(RECURSION_ERROR_MESSAGE);
    }

    const numArgs = args.length;

    // An imported-module function (see PVMLExtern): its implementation is async host code, which this
    // synchronous method cannot run, so park the call for executeAsync's driver loop. The result lands
    // where a primitive's would, tail calls included (the trailing RETG returns it).
    if (isPVMLObject(func) && func.type === "extern") {
      if (this.currentCallLocation) {
        this.onCallLocation?.(this.currentCallLocation.start, this.currentCallLocation.end);
      }
      if (!this.allowExtern) {
        throw new PVMLInterpreterError(
          `RuntimeError: imported module function '${func.name}' can only be called under ` +
            `executeAsync() (synchronous execute() cannot await module code)`,
        );
      }
      if (this.pendingExtern) {
        // Can only happen from invokeValue's nested synchronous loop — the
        // driver loop otherwise consumes pendingExtern immediately after the
        // step that set it. See invokeValue's own guard for the user-facing
        // error; this is a pure internal-consistency backstop.
        throw new Error("Internal error: extern call dispatched while another is pending");
      }
      this.pendingExtern = { extern: func, args };
      return;
    }

    // A primitive referenced as a value (NEWCP) rather than called directly
    // — e.g. `f = abs; f(-5)` — has no function-table entry/frame of its
    // own; dispatch it the same way CALLP/CALLTP do.
    if (isPVMLObject(func) && func.type === "primitive") {
      // Prepend any args already bound to this primitive value — see
      // PVMLPrimitive's `boundArgs` doc comment (used by stream()'s
      // recursive continuation).
      const fullArgs = func.boundArgs ? [...func.boundArgs, ...args] : args;
      if (func.primitiveIndex === INPUT_PRIMITIVE_INDEX) {
        this.parkInput(fullArgs);
        return;
      }
      if (this.runTimerPrimitive(func.primitiveIndex, fullArgs)) return;
      const result = executePrimitive(
        func.primitiveIndex,
        fullArgs,
        this.onOutput,
        (f, a) => this.invokeValue(f, a),
        this.variant,
        this.drawData,
      );
      this.push(result);
      return;
    }

    if (!isPVMLObject(func) || func.type !== "closure") {
      // A PVMLInterpreterError, as in real Python (`TypeError: 'int' object is not callable`), so it
      // surfaces as a Python-level exception like every other type check here (e.g. arity()'s in
      // builtins.ts), not as an uncaught JS error.
      throw new PVMLInterpreterError(`TypeError: '${getPVMLType(func)}' object is not callable`);
    }

    const closure = func;

    // Dispatch through the closure's own code reference, not an index into `this.program.functions`:
    // the closure may come from an earlier, different compilation (see PVMLClosure's `ir`), whose
    // program this instance does not have.
    const funcDef = closure.ir;

    // A rest param (`def f(a, *rest)`, always the last parameter — see
    // PVMLIR's `hasRestParam` doc comment) absorbs every argument from its
    // own slot index onward into a single array, so the arity check only
    // requires *at least* enough args to fill the fixed params before it.
    const numFixedParams = funcDef.hasRestParam ? funcDef.numArgs - 1 : funcDef.numArgs;
    if (funcDef.hasRestParam) {
      if (numArgs < numFixedParams) {
        throw new Error(`Function expects at least ${numFixedParams} arguments but got ${numArgs}`);
      }
    } else if (numArgs !== funcDef.numArgs) {
      throw new Error(`Function expects ${funcDef.numArgs} arguments but got ${numArgs}`);
    }

    const newEnv = new PVMLEnvironment(funcDef.envSize, closure.parentEnv);
    for (let i = 0; i < numFixedParams; i++) {
      newEnv.set(i, args[i]);
      if (__DEBUG__)
        debug(`[CALL] Set env slot ${i} = ${JSON.stringify(PVMLInterpreter.toJSValue(args[i]))}`);
    }
    if (funcDef.hasRestParam) {
      const restArgs: PVMLArray = { type: "array", elements: args.slice(numFixedParams) };
      newEnv.set(numFixedParams, restArgs);
      if (__DEBUG__)
        debug(
          `[CALL] Set rest-param env slot ${numFixedParams} = ${JSON.stringify(PVMLInterpreter.toJSValue(restArgs))}`,
        );
    }

    if (__DEBUG__)
      debug(
        `[CALL] Created new env with ${funcDef.envSize} slots, parent exists: ${closure.parentEnv !== null}`,
      );

    if (isTailCall) {
      // Non-null here (the guard at the top throws otherwise), but that guard depends on isTailCall,
      // so TS cannot narrow it.
      if (!this.currentFrame) {
        throw new Error("No current frame");
      }
      const { ir, pc } = this.currentFrame;
      this.currentFrame.tailCallLine = ir.lines?.[pc - 1] ?? this.currentFrame.tailCallLine;
      this.currentFrame.closure = closure;
      this.currentFrame.ir = funcDef;
      this.currentFrame.pc = 0;
      this.currentFrame.env = newEnv;
      this.currentFrame.stack = [];
    } else {
      const newFrame: CallFrame = {
        closure,
        ir: funcDef,
        pc: 0,
        env: newEnv,
        stack: [],
        callerFrame: this.currentFrame,
      };
      this.currentFrame = newFrame;
      this.callDepth++;
    }
  }

  /**
   * Synchronously invokes a callee with an argument list from outside the bytecode loop, for
   * primitives that call back into user code (e.g. `apply_in_underlying_python`, builtins.ts) and
   * cannot await. A `PVMLPrimitive` resolves at once. For a `PVMLClosure`, `dispatchCall` (with
   * `isTailCall: false`) pushes a new frame whose `callerFrame` is `origFrame`, the frame running
   * when this was called; `return()` unwinds back to it, so stepping until `currentFrame` is
   * `origFrame` again runs the call to completion.
   *
   * If the call needs an imported-module function (an extern), including when `func` is one itself,
   * e.g. a wave closure from sound's sine_sound that play() later samples, this throws a clear error
   * instead of deadlocking, since the synchronous caller cannot await. `invokeValueAsync` is the
   * counterpart for callers that can await (every module-callback re-entry; see PVMLHostCall).
   */
  private invokeValue(func: PVMLBoxType, args: PVMLBoxType[]): PVMLBoxType {
    const origFrame = this.currentFrame;
    if (!origFrame) {
      throw new Error("No current frame");
    }

    this.dispatchCall(func, args, false);

    // dispatchCall's extern branch never touches currentFrame; it parks pendingExtern and returns,
    // whether `func` is itself the extern (currentFrame is still `origFrame`, so the loop would not
    // run) or its body makes a nested extern call mid-loop. The condition tests pendingExtern first
    // so that the first case reaches the clear error below, not `this.pop()` on an empty stack
    // ("Stack underflow").
    while (this.pendingExtern || (this.currentFrame && this.currentFrame !== origFrame)) {
      if (this.pendingExtern) {
        // This loop is synchronous and cannot await the parked extern call as executeAsync's driver
        // loop and invokeValueAsync do. Fail clearly instead of deadlocking on a result that never
        // arrives.
        const { extern } = this.pendingExtern;
        const name = extern.name;
        this.pendingExtern = undefined;
        if (extern === this.inputExtern) {
          throw new PVMLInterpreterError(
            "RuntimeError: cannot call input() from inside a callback that was itself invoked by a primitive",
          );
        }
        throw new PVMLInterpreterError(
          `RuntimeError: cannot call imported module function '${name}' from inside a ` +
            `callback that was itself invoked by a module or primitive`,
        );
      }
      this.step();
    }

    return this.pop();
  }

  // The synchronous counterpart of invokeValueAsync for a call that cannot reach a module
  // function (see runsWithoutModuleCalls). A call with no frame running, such as a timer
  // callback after its chunk has finished, has nowhere to run and takes the asynchronous path.
  private invokeValueIfSync(
    func: PVMLBoxType,
    args: PVMLBoxType[],
  ): { value: PVMLBoxType } | undefined {
    if (!this.currentFrame || this.pendingExtern || !runsWithoutModuleCalls(func)) {
      return undefined;
    }
    return { value: this.invokeValue(func, args) };
  }

  /**
   * The async counterpart of `invokeValue`, for callers that can await a nested extern call: every
   * module-callback re-entry (PVMLHostCall, passed to a PVMLExtern's `fn`) is async. The same
   * frame-based nested-call mechanism, but it awaits `extern.fn` (as executeAsync's driver loop
   * does) instead of throwing when `pendingExtern` appears.
   *
   * `origFrame` may be `null`: a scheduled callback (e.g. sound_matrix's `set_timeout`) fires from a
   * real timer that can run after the chunk's `executeAsync()` has returned and unwound
   * `currentFrame` to null. This call is then the top-level driver, `dispatchCall` builds a frame
   * with `callerFrame: null`, and "until currentFrame is back to origFrame" reads "until it is null
   * again".
   */
  private async invokeValueAsync(func: PVMLBoxType, args: PVMLBoxType[]): Promise<PVMLBoxType> {
    const origFrame = this.currentFrame;
    const wasAllowExtern = this.allowExtern;
    this.allowExtern = true;
    try {
      this.dispatchCall(func, args, false);

      while (this.pendingExtern || (this.currentFrame && this.currentFrame !== origFrame)) {
        if (this.pendingExtern) {
          const { extern, args: externArgs } = this.pendingExtern;
          this.pendingExtern = undefined;
          this.push(await extern.fn(externArgs, this.hostCall));
          continue;
        }
        this.step();
      }

      return this.pop();
    } finally {
      this.allowExtern = wasAllowExtern;
    }
  }

  // set_timeout and clear_all_timeout need the interpreter itself, to run the callback later, so
  // they are not in executePrimitive. Returns false when there is no host to run callbacks.
  private runTimerPrimitive(primitiveIndex: number, args: PVMLBoxType[]): boolean {
    const timers = this.timers;
    if (!timers) return false;
    if (primitiveIndex === CLEAR_ALL_TIMEOUT_PRIMITIVE_INDEX) {
      if (args.length !== 0) {
        throw new PVMLInterpreterError(
          `TypeError: clear_all_timeout() takes exactly 0 arguments (${args.length} given)`,
        );
      }
      for (const id of timers.pending) {
        clearTimeout(id);
        timers.onPendingWorkChange?.(-1);
      }
      timers.pending.clear();
      timers.generation += 1;
      this.push(undefined);
      return true;
    }
    if (primitiveIndex !== SET_TIMEOUT_PRIMITIVE_INDEX) return false;
    if (args.length !== 2) {
      throw new PVMLInterpreterError(
        `TypeError: set_timeout() takes exactly 2 arguments (${args.length} given)`,
      );
    }
    const [callee, delay] = args;
    if (
      !isPVMLObject(callee) ||
      (callee.type !== "closure" && callee.type !== "primitive" && callee.type !== "extern")
    ) {
      throw new PVMLInterpreterError(
        `TypeError: set_timeout() expects a function as its first argument, got '${getPVMLType(callee)}'`,
      );
    }
    if (typeof delay !== "bigint" && typeof delay !== "number") {
      throw new PVMLInterpreterError(
        `TypeError: set_timeout() expects a number as its second argument, got '${getPVMLType(delay)}'`,
      );
    }
    const generation = timers.generation;
    const id = setTimeout(() => {
      timers.pending.delete(id);
      timers.chain = timers.chain
        .then(async () => {
          await whenNoChunkRuns(timers);
          if (timers.generation !== generation) return;
          // A callback that fails leaves its frames behind, which the next one must not inherit.
          const { currentFrame, callDepth } = this;
          try {
            await this.invokeValueAsync(callee, []);
          } finally {
            this.currentFrame = currentFrame;
            this.callDepth = callDepth;
            this.pendingExtern = undefined;
          }
        })
        .catch(error => timers.onError(error))
        .finally(() => timers.onPendingWorkChange?.(-1));
    }, Number(delay));
    timers.pending.add(id);
    timers.onPendingWorkChange?.(1);
    this.push(undefined);
    return true;
  }

  // The prompt goes to the output without a newline, as in CPython, before the wait.
  private async readInput(args: PVMLBoxType[]): Promise<PVMLBoxType> {
    if (args.length > 1) {
      throw new PVMLInterpreterError(
        `TypeError: input() takes at most 1 argument (${args.length} given)`,
      );
    }
    if (!this.requestInput) {
      throw new PVMLInterpreterError("RuntimeError: input() is not available here");
    }
    const prompt = args.length > 0 ? toPythonString(pvmlBoxToCseValue(args[0])) : undefined;
    if (prompt !== undefined) this.onOutput(prompt);
    return this.requestInput(prompt);
  }

  private parkInput(args: PVMLBoxType[]): void {
    if (!this.allowExtern) {
      throw new PVMLInterpreterError(
        "RuntimeError: input() can only be called under executeAsync() (synchronous execute() cannot wait for input)",
      );
    }
    if (this.pendingExtern) {
      throw new Error("Internal error: input() dispatched while another call is pending");
    }
    this.pendingExtern = { extern: this.inputExtern, args };
  }

  private callPrimitive(primitiveIndex: number, numArgs: number): void {
    if (__DEBUG__) debug(`[CALLP] primitiveIndex=${primitiveIndex}, numArgs=${numArgs}`);

    // Primitives pop N arguments only — no function object on the stack
    const args = new Array<PVMLBoxType>(numArgs);
    for (let i = numArgs - 1; i >= 0; i--) {
      if (this.currentFrame?.stack.length === 0) {
        throw new Error(`Stack underflow in primitive call while popping argument ${i}/${numArgs}`);
      }
      args[i] = this.pop();
    }

    if (primitiveIndex === INPUT_PRIMITIVE_INDEX) {
      this.parkInput(args);
      return;
    }
    if (this.runTimerPrimitive(primitiveIndex, args)) return;

    if (__DEBUG__)
      debug(
        `[CALLP] Calling primitive ${primitiveIndex} with args: ${JSON.stringify(args.map(a => PVMLInterpreter.toJSValue(a)))}`,
      );

    const result = executePrimitive(
      primitiveIndex,
      args,
      this.onOutput,
      (f, a) => this.invokeValue(f, a),
      this.variant,
      this.drawData,
    );
    this.push(result);

    if (__DEBUG__)
      debug(`[CALLP] Primitive returned: ${JSON.stringify(PVMLInterpreter.toJSValue(result))}`);
  }

  private return(): void {
    if (!this.currentFrame) {
      throw new Error("No current frame");
    }

    // Pop return value from CURRENT (callee's) stack
    const returnValue = this.pop();

    if (__DEBUG__)
      debug(`[RETG] Returning value: ${JSON.stringify(PVMLInterpreter.toJSValue(returnValue))}`);

    const callerFrame = this.currentFrame.callerFrame;

    if (!callerFrame) {
      this.halted = true;
      this.push(returnValue);
      return;
    }

    this.currentFrame = callerFrame;
    this.callDepth--;
    this.push(returnValue);

    if (__DEBUG__)
      debug(
        `[RETG] Pushed return value to caller's stack, size now: ${this.currentFrame.stack.length}`,
      );
  }

  // ========================================================================
  // Array Operations
  // ========================================================================

  private createArray(size: number): void {
    // NEWA pre-sizes the array to the list literal's final element count, for both targetsPynter and
    // browser compilation (see visitListExpr), as native Pynter's op_new_a/siarray_new does
    // (pynter/vm/src/vm.c). storeArrayElement does not auto-grow; the STAG loop that follows
    // overwrites every slot, in range.
    const arr: PVMLArray = {
      type: "array",
      elements: new Array<PVMLBoxType>(size).fill(undefined),
    };
    this.push(arr);
  }

  private loadArrayElement(): void {
    const indexValue = this.pop();
    const arr = this.pop();

    if (this.legacyArraySemantics) {
      if (typeof arr !== "string" && (!isPVMLObject(arr) || arr.type !== "array")) {
        throw new Error("Cannot index non-array value");
      }
      const idx = Number(indexValue);
      const elements = typeof arr === "string" ? [...arr] : arr.elements;
      // Mirrors native Pynter's siarray_get: an out-of-bounds read isn't a
      // fault, it yields undefined. See legacyArraySemantics' doc comment.
      this.push(idx >= 0 && idx < elements.length ? elements[idx] : undefined);
      return;
    }

    // `bool` is deliberately rejected as an index, unlike real Python (see
    // docs/specs/python_typing_middle_34.tex) -- a Python `int` is always a
    // JS `bigint` on this pathway (PVMLType.BIGINT), so this also catches
    // float/str/list/etc. indices, not just bool.
    if (typeof indexValue !== "bigint") {
      throw new ListIndexTypeError();
    }
    const idx = Number(indexValue);

    if (typeof arr === "string") {
      const length = codePointLength(arr);
      // Mirrors the CSE machine's LIST_ACCESS, which likewise has no
      // separate "string index out of range" wording.
      if (idx < -length || idx >= length) {
        throw new IndexError();
      }
      this.push(charAtCodePoint(arr, idx < 0 ? idx + length : idx));
      return;
    }

    if (!isPVMLObject(arr) || arr.type !== "array") {
      throw new Error("Cannot index non-array value");
    }

    const length = arr.elements.length;
    // Valid range is -length..length-1, with negative indices wrapping
    // (docs/specs/python_typing_middle_34.tex). Unlike native Pynter's siarray_get, an
    // out-of-bounds read is an error.
    if (idx < -length || idx >= length) {
      throw new IndexError();
    }
    this.push(arr.elements[idx < 0 ? idx + length : idx]);
  }

  private storeArrayElement(): void {
    const value = this.pop();
    const indexValue = this.pop();
    const arr = this.pop();

    if (!isPVMLObject(arr) || arr.type !== "array") {
      throw new Error("Cannot index non-array value");
    }

    if (this.legacyArraySemantics) {
      const idx = Number(indexValue);
      if (idx < 0) {
        throw new Error(`Array index ${idx} out of bounds`);
      }
      // Mirrors native Pynter's siarray_put: writing past the end grows the
      // array (leaving a gap of `undefined`s) rather than faulting. See
      // legacyArraySemantics' doc comment.
      arr.elements[idx] = value;
      return;
    }

    if (typeof indexValue !== "bigint") {
      throw new ListIndexTypeError();
    }
    const idx = Number(indexValue);
    const length = arr.elements.length;

    // No auto-grow, unlike native Pynter's siarray_put: writing past the end raises, as in the CSE
    // machine and docs/specs/python_typing_middle_34.tex.
    if (idx < -length || idx >= length) {
      throw new IndexError(true);
    }
    arr.elements[idx < 0 ? idx + length : idx] = value;
  }

  /**
   * `list * int` / `int * list`: repeats `arr`'s elements `count` times as
   * shallow copies (the same `PVMLBoxType` references, not deep clones), or
   * `[]` for `count <= 0` — see docs/specs/python_typing_middle_34.tex.
   */
  private repeatArray(arr: PVMLArray, count: bigint): PVMLArray {
    const elements: PVMLBoxType[] = [];
    for (let i = 0n; i < count; i++) {
      for (const el of arr.elements) {
        elements.push(el);
      }
    }
    const repeated: PVMLArray = { type: "array", elements };
    return repeated;
  }

  // ========================================================================
  // Utility Methods
  // ========================================================================

  /**
   * Convert runtime value to JavaScript value for display
   */
  static toJSValue(value: PVMLBoxType): unknown {
    if (value === null || value === undefined) return value;
    if (
      typeof value === "number" ||
      typeof value === "bigint" ||
      typeof value === "boolean" ||
      typeof value === "string"
    )
      return value;
    // Stringified, unlike bigint, which structured-clones natively: a class instance is not
    // guaranteed to survive a conductor/postMessage boundary. `.toString()` matches str()/repr()
    // (see cse-interop.ts).
    if (value instanceof PyComplexNumber) return value.toString();
    if (isPVMLObject(value)) {
      if (value.type === "closure") return `<closure:${value.functionIndex}>`;
      if (value.type === "primitive") return `<primitive:${value.primitiveIndex}>`;
      if (value.type === "array") return value.elements.map(e => PVMLInterpreter.toJSValue(e));
      if (value.type === "iterator") return `<iterator>`;
      if (value.type === "opaque") return `<opaque>`;
      if (value.type === "extern") return `<module function:${value.name}>`;
    }
    return String(value);
  }
}
