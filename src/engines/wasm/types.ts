import type { WasmInstruction } from "@sourceacademy/wasm-util";
import { Group } from "../../stdlib/utils";
import type { PreparedModuleBindings } from "./moduleInterop";
import { ERROR_MAP } from "./runtime/metadata";

export type WasmExports = {
  main: () => [number, bigint];
  apply: (argLen: number, callStart: number, callEnd: number) => [number, bigint];
  collect: () => void;
  log: (tag: number, value: bigint) => void;
  makeInt: (value: bigint) => [number, bigint];
  makeFloat: (value: number) => [number, bigint];
  makeComplex: (real: number, imag: number) => [number, bigint];
  makeBool: (value: number) => [number, bigint];
  makeString: (offset: number, length: number) => [number, bigint];
  makePair: (tag1: number, value1: bigint, tag2: number, value2: bigint) => [number, bigint];
  makeNone: () => [number, bigint];
  malloc: (amount: number) => number;
  makeList: (pointer: number, length: number) => [number, bigint];
  peekShadowStack: (index: number) => [number, bigint];
  getListElement: (listTag: number, listValue: bigint, index: number) => [number, bigint];
  /** The `==`/`!=`/ordering comparison of two values; `op` is a COMPARISON_OP_TAG. */
  compare: (
    xTag: number,
    xValue: bigint,
    yTag: number,
    yValue: bigint,
    op: number,
  ) => [number, bigint];
  /**
   * Invokes an arbitrary closure value from outside any compiled call site
   * — see runtime/environments.ts's APPLY_HOST_CLOSURE_BEGIN_FX doc
   * comment. Call applyClosureBegin once, then applyClosureSetArg once per
   * argument in order (converting/materialising each argument between
   * calls, not all up front — see the doc comment for why), then
   * applyClosureFinish once to actually dispatch the call and get the
   * result.
   */
  applyClosureBegin: (closureTag: number, closureValue: bigint, argCount: number) => void;
  applyClosureSetArg: (index: number, argTag: number, argValue: bigint) => void;
  applyClosureFinish: (argCount: number) => [number, bigint];
};

/** Memory layout of a REPL session (see session.ts): fixed regions so that earlier chunks'
 * pointers stay valid when later chunks are compiled as separate modules. */
export const DEFAULT_PAGE_COUNT = 16;
export const SESSION_STRING_REGION_SIZE = 32 * 1024;
export const SESSION_GLOBAL_SLOTS = 1024;

/** What a chunk compiled as part of a session inherits from the chunks before it. */
export type WasmSessionBuildState = {
  first: boolean;
  /** Function tags below this belong to earlier chunks. */
  tagBase: number;
  /** Frame-0 bindings so far, in slot order. */
  globalNames: string[];
  /** Every string literal so far, in data-region order. */
  strings: string[];
};

export type IrPass = (ir: WasmInstruction) => WasmInstruction;

export type CompileOptions = {
  irPasses?: IrPass[];
  pageCount?: number;
  disableGC?: boolean;

  chapter?: number;
  groups?: Group[];
  /** Pre-loaded imported-module bindings for the chunk's `from X import ...`
   * statements — see moduleInterop.ts and PyWasmEvaluator's loadImports.
   * Absent for import-free chunks (and for callers with no module loader,
   * where a FromImport statement then fails compilation). */
  moduleBindings?: PreparedModuleBindings;
  session?: WasmSessionBuildState;
  /** Answers input(), one line per prompt. Without it, input() reports that there is no input
   * source. It waits on the host through JSPI, so it also needs a runtime that has it. */
  requestInput?: (prompt?: string) => Promise<string>;
  /** Receives what the program has printed so far (and the prompt) before each input(), so the
   * user sees it before being asked. */
  flushOutput?: (prints: string[]) => void;
};

export const PARSE_TREE_STRINGS = [
  // node / construct tags
  "sequence",
  "assignment",
  "function_definition",
  "return_statement",
  "while_loop",
  "for_loop",
  "range_args",
  "break_statement",
  "continue_statement",
  "conditional_statement",
  "list_assignment",
  "literal",
  "name",
  "logical_composition",
  "binary_operator_combination",
  "unary_operator_combination",
  "application",
  "lambda_expression",
  "conditional_expression",
  "list_access",
  "list_expression",
  "pass_statement",
  "nonlocal_declaration",
  // operator / keyword tags
  '"+"',
  '"-"',
  '"*"',
  '"/"',
  '"//"',
  '"%"',
  '"**"',
  '"is"',
  '"is not"',
  '"=="',
  '"!="',
  '"<"',
  '"<="',
  '">"',
  '">="',
  '"and"',
  '"or"',
  '"-unary"',
  '"+unary"',
  '"not"',
] as const;

type BaseWasmRunResult = {
  prints: string[];
  rawOutputs: [number, bigint][];
  errors: Error[];

  debugFunctions: Pick<WasmExports, "peekShadowStack" | "getListElement">;
};

export type WasmRunResult = BaseWasmRunResult & {
  rawResult: null;
  renderedResult: null;
};

export type WasmInteractiveRunResult = BaseWasmRunResult & {
  rawResult: [number, bigint];
  renderedResult: string;
};

/** The error a run of compiled code ended with, as the program's author should see it. */
export function toRunError(error: unknown): Error {
  // A host with a small native stack overflows before the shadow stack does. V8 and
  // JavaScriptCore throw a RangeError, SpiderMonkey an InternalError.
  const message = (error as Partial<Error> | null | undefined)?.message;
  if (/maximum call stack|too much recursion/i.test(message ?? "")) {
    return new Error(ERROR_MAP.STACK_OVERFLOW);
  }
  // Passed on as it is: a module's error need not be an Error of this realm, and stringifying
  // it would lose its message.
  return error as Error;
}

export function createCompileFailureResult(errors: Error[]): WasmRunResult {
  return {
    prints: [],
    rawOutputs: [],
    errors,
    rawResult: null,
    renderedResult: null,
    debugFunctions: {
      peekShadowStack: () => {
        throw new Error("Debug functions not initialised");
      },
      getListElement: () => {
        throw new Error("Debug functions not initialised");
      },
    },
  };
}
