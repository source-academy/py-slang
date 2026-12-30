import { ExprNS, StmtNS } from "../../ast-types";
import { RELATIVE_IMPORT_NOT_SUPPORTED_MESSAGE } from "../../errors";
import { Environment, FunctionEnvironments, Resolver } from "../../resolver";
import math from "../../stdlib/math";
import misc from "../../stdlib/misc";
import { Token, TokenType } from "../../tokenizer";
import { PVMLIRBuilder } from "./PVMLIRBuilder";
import { PRIMITIVE_CONSTANTS, PRIMITIVE_FUNCTIONS } from "./builtins";
import OpCodes from "./opcodes";
import { PVMLBoxType, PVMLProgram } from "./types";

/** Signed 32-bit integer bounds used to decide LGCI vs LGCF64 encoding. */
const I32_MIN = -2_147_483_648;
const I32_MAX = 2_147_483_647;

/** Primitive index of the compiler-internal `_concat_arrays` helper (see
 * builtins.ts's executePrimitive case 100) — never resolvable by name from
 * Python source (no PRIMITIVE_FUNCTIONS entry), only ever emitted directly
 * by compileSpreadCall. */
const CONCAT_ARRAYS_PRIMITIVE_INDEX = 100;

interface CompilerAnnotation {
  slot: number;
  envLevel: number;
  isPrimitive: boolean;
  primitiveIndex?: number;
  /** True for a name declared in the module-level environment, when the
   * compiler is in `useGlobalMap` mode — see PVMLCompiler.useGlobalMap and
   * getTokenAnnotation(). `slot`/`envLevel` are meaningless in this case;
   * `name` is what emitLoadSymbol/emitStoreSymbol emit LDGG/STGG with. */
  isGlobal?: boolean;
  name?: string;
  /** True for a named numeric constant from a stdlib group (e.g. `math_pi`)
   * — see PRIMITIVE_CONSTANTS' doc comment in builtins.ts. `slot`/`envLevel`
   * are meaningless here, like `isGlobal`; `constantValue` is what
   * emitLoadSymbol emits directly as an LGCF64 operand, bypassing the
   * primitive-function-call machinery entirely (a constant is never called). */
  isConstant?: boolean;
  constantValue?: number;
  /** True for a name resolved against PVMLCompiler's `internalFunctions` table (e.g. an `ev3_*`
   * name — see stdlib/ev3.ts's EV3_INTERNAL_FUNCTIONS) — a "VM-internal function" in native
   * Pynter's terms, dispatched via CALLV/CALLTV/NEWCV rather than CALLP/CALLTP/NEWCP's
   * PRIMITIVE_FUNCTIONS dispatch. `deviceFunctionIndex` is what gets emitted as the opcode's `id`
   * operand. */
  isDeviceFunction?: boolean;
  deviceFunctionIndex?: number;
}

export type ExpressionResult = {
  maxStackSize: number;
};

export class PVMLCompiler
  implements StmtNS.Visitor<ExpressionResult>, ExprNS.Visitor<ExpressionResult>
{
  private builder: PVMLIRBuilder;
  private currentEnvironment: Environment;
  private functionEnvironments: FunctionEnvironments;
  /**
   * True immediately before compiling a Call (or Ternary) expression known
   * to be in tail position — i.e. its value is returned right away, with
   * nothing else left to do in this function call. Set *only* by
   * compileTail, which is the sole entry point for tail-position compiling
   * (see its doc comment for why the scoping has to be this narrow).
   * visitCallExpr/compileSpreadCall/emitFunctionCall capture this flag into
   * a local at their own entry and immediately reset the field to `false`
   * before compiling their own children (arguments, callee) — a call that
   * merely *appears inside* a tail-position expression (e.g. `g(x)` in
   * `return f(g(x))`) is never itself a tail call, and must not reuse the
   * current frame (CALLT's frame-reuse clears `currentFrame.stack`, which
   * would corrupt any still-pending operands).
   */
  private isTailCall: boolean;
  /** The Python chapter being compiled for (1-4). Determines which of the
   * §1/§2- vs §3/§4-specific comparison opcodes getCompareOpCode() emits (see
   * opcodes.ts) — the compiler bakes the chapter's rules into the choice of
   * opcode so the interpreter/VM never needs a runtime "which chapter is
   * this" check. Threaded through to every child compiler (fromFunctionNode)
   * so a nested function/lambda compiles for the same chapter as its parent. */
  private readonly variant: number;
  /** When true, names declared at module level compile to LDGG/STGG (a
   * dynamically-growable, name-indexed global store) instead of the usual
   * fixed-slot LDPG/STPG. Off by default — native Pynter's single-shot
   * prelude+script compilation never needs globals to grow after the fact,
   * so it keeps using the plain slot-based module environment unchanged;
   * only py-slang's own PVMLInterpreter opts in, for its incremental/
   * persistent (browser REPL) use case, where a later chunk can introduce a
   * global a fixed-size array wouldn't have room for. Threaded through to
   * every child compiler (fromFunctionNode), same as `variant`. */
  private readonly useGlobalMap: boolean;
  /** When true, Python `int` literals compile to the old int32-range-LGCI /
   * LGCF64-fallback encoding (indistinguishable from a float once on the
   * stack) instead of always going through the bigint constant pool (LGCBI).
   * Native Pynter's single-shot, embedded/32-bit-target compilation is the
   * only caller that sets this — its NaN-boxed value representation already
   * distinguishes int from float at the VM level (NANBOX_TINT), and its
   * fixed-width binary format can't carry arbitrary-precision constants at
   * all (see opcodes.ts's LGCBI doc comment), so there is nothing for it to
   * gain from LGCBI and no way to serialise it if it tried. Every other
   * caller (py-slang's own PVMLInterpreter, the "full power of the desktop
   * browser" target) keeps the default `false`, matching the CSE machine's
   * own int/float (bigint/number) split. Threaded through to every child
   * compiler (fromFunctionNode), same as `variant`/`useGlobalMap`. */
  private readonly targetsPynter: boolean;
  /** `ev3_*`-style "VM-internal function" name -> device-function index (see
   * stdlib/ev3.ts's EV3_INTERNAL_FUNCTIONS). Empty by default — only EV3Engine/Ev3Evaluator pass
   * a non-empty table today. A name found here resolves to a CALLV/CALLTV/NEWCV device-call
   * annotation instead of falling through to the "Primitive function not implemented" error.
   * Threaded through to every child compiler (fromFunctionNode), same as `variant`. */
  private readonly internalFunctions: ReadonlyMap<string, number>;

  private tokenAnnotations: WeakMap<Token, CompilerAnnotation>;
  private envSlotCounters: WeakMap<Environment, number>;
  private envSlotMaps: WeakMap<Environment, Map<string, number>>;
  /** The builder whose function scope corresponds to each Environment — see getOrAssignSlot(). */
  private envBuilders: WeakMap<Environment, PVMLIRBuilder>;
  private tmpCounter = 0;

  private loopStack: Array<{
    breakLabel: number;
    continueLabel: number;
    iteratorOnStack: boolean;
  }> = [];

  /**
   * `tokenAnnotations`/`envSlotCounters`/`envSlotMaps` default to fresh maps
   * (the root compiler's case, via fromProgram) but MUST be passed through
   * from `fromFunctionNode` when creating a child compiler for a nested
   * function/lambda body. They track slot numbers per Environment object —
   * if each nested compiler got its own fresh maps, the first time it
   * resolves a name from an *enclosing* scope (e.g. a function referring to
   * a sibling or to itself recursively) it would independently assign that
   * name slot 0 in its own bookkeeping, colliding with whatever slot the
   * parent compiler already assigned that same environment's other names.
   */
  constructor(
    currentEnvironment: Environment,
    functionEnvironments: FunctionEnvironments,
    builder: PVMLIRBuilder,
    variant: number,
    useGlobalMap: boolean = false,
    targetsPynter: boolean = false,
    tokenAnnotations: WeakMap<Token, CompilerAnnotation> = new WeakMap(),
    envSlotCounters: WeakMap<Environment, number> = new WeakMap(),
    envSlotMaps: WeakMap<Environment, Map<string, number>> = new WeakMap(),
    envBuilders: WeakMap<Environment, PVMLIRBuilder> = new WeakMap(),
    internalFunctions: ReadonlyMap<string, number> = new Map(),
  ) {
    this.builder = builder;
    this.currentEnvironment = currentEnvironment;
    this.functionEnvironments = functionEnvironments;
    this.isTailCall = false;
    this.variant = variant;
    this.useGlobalMap = useGlobalMap;
    this.targetsPynter = targetsPynter;
    this.internalFunctions = internalFunctions;
    this.tokenAnnotations = tokenAnnotations;
    this.envSlotCounters = envSlotCounters;
    this.envSlotMaps = envSlotMaps;
    this.envBuilders = envBuilders;
    this.envBuilders.set(currentEnvironment, builder);
  }

  /**
   * Create PVMLCompiler from program AST.
   * Pass pre-computed environments (from analyzeWithEnvironments) to avoid a second resolver run.
   */
  static fromProgram(
    program: StmtNS.FileInput,
    variant: number,
    functionEnvironments?: FunctionEnvironments,
    useGlobalMap: boolean = false,
    targetsPynter: boolean = false,
    internalFunctions: ReadonlyMap<string, number> = new Map(),
  ): PVMLCompiler {
    if (!functionEnvironments) {
      const resolver = new Resolver("", program, [], [misc, math]);
      functionEnvironments = resolver.resolveEnvironments(program);
    }
    const mainEnv = functionEnvironments.get(program);
    if (!mainEnv) {
      throw new Error("Main program environment not found");
    }
    PVMLIRBuilder.resetIndex();
    const builder = new PVMLIRBuilder(0);
    return new PVMLCompiler(
      mainEnv,
      functionEnvironments,
      builder,
      variant,
      useGlobalMap,
      targetsPynter,
      undefined,
      undefined,
      undefined,
      undefined,
      internalFunctions,
    );
  }

  fromFunctionNode(node: StmtNS.FunctionDef | ExprNS.Lambda | ExprNS.MultiLambda): PVMLCompiler {
    const nextEnvironment = this.functionEnvironments.get(node);
    if (!nextEnvironment) {
      throw new Error(`Function environment not found`);
    }
    for (const param of node.parameters) {
      nextEnvironment.lookupNameCurrentEnvWithError(param);
    }
    const numArgs = node.parameters.length;
    // Display-only name for str()/repr() on a closure over this function
    // (see PVMLIR's `functionName` doc comment) — a FunctionDef's declared
    // name, or "(anonymous)" for a lambda/multi-lambda, matching how the CSE
    // machine names these (src/stdlib/utils.ts's toPythonString).
    const functionName = node instanceof StmtNS.FunctionDef ? node.name.lexeme : "(anonymous)";
    // A rest param (`def f(a, *rest)`) must be the closure's *last*
    // parameter — see PVMLIR's `hasRestParam` doc comment, whose whole
    // encoding (numArgs - 1 fixed params, the last slot absorbing every
    // remaining argument) assumes this. `def f(x, *args, z): ...` (`z`
    // keyword-only in real CPython) isn't spec'd for any Source Academy
    // Python chapter at all — docs/specs/python_3_bnf.tex's own
    // `rest-names` grammar disallows anything after the `*name`, and CSE
    // doesn't give it working semantics either (environment.ts's
    // createEnvironment simply never binds `z` once the rest param is
    // consumed, and this dialect has no keyword-argument call syntax for
    // anything to ever supply it through) — so there's no keyword-only
    // *feature* here for PVML to be missing; rejecting the shape outright
    // is, if anything, more consistent with the spec than silently parsing
    // it into a permanently-unbound parameter the way CSE does. Reject it
    // at compile time rather than silently mis-splitting parameters
    // (`hasRestParam` used to key only off "is *any* parameter starred",
    // which for a case like this
    // treated the trailing `z` as the rest param instead of `args`).
    const starredIndex = node.parameters.findIndex(p => p.isStarred);
    const hasRestParam = starredIndex !== -1;
    if (hasRestParam && starredIndex !== node.parameters.length - 1) {
      throw new Error(
        "A rest parameter (*args) must be the last parameter — PVML has no keyword-only parameters",
      );
    }
    // Native Pynter now has real rest-parameter support: `has_rest_param`
    // (pvm_function_t's former `padding` byte, see pvml-assembler.ts's
    // serialiseFunction) tells the native VM's op_call/op_call_t handler to
    // bind only `numArgs - 1` fixed params and collect every remaining
    // caller-supplied argument into a fresh array bound to the last slot —
    // see pynter's vm.c for the matching implementation.
    const builder = this.builder.createChildBuilder(numArgs, functionName, hasRestParam);

    const compiler = new PVMLCompiler(
      nextEnvironment,
      this.functionEnvironments,
      builder,
      this.variant,
      this.useGlobalMap,
      this.targetsPynter,
      this.tokenAnnotations,
      this.envSlotCounters,
      this.envSlotMaps,
      this.envBuilders,
      this.internalFunctions,
    );

    const slotMap = new Map<string, number>();
    compiler.envSlotMaps.set(nextEnvironment, slotMap);

    for (let i = 0; i < node.parameters.length; i++) {
      const paramName = node.parameters[i].lexeme;
      slotMap.set(paramName, i);
    }

    compiler.envSlotCounters.set(nextEnvironment, numArgs);

    return compiler;
  }

  /** The builtins that this program also binds at module level (see `PVMLProgram`). */
  private readonly builtinFallbacks = new Map<string, PVMLBoxType>();

  /**
   * Gives module-level names the slots that the earlier programs of a Pynter session gave them.
   * For the root compiler, before compileProgram.
   */
  useGlobalSlots(slots: ReadonlyMap<string, number>): void {
    this.envSlotMaps.set(this.currentEnvironment, new Map(slots));
    this.envSlotCounters.set(this.currentEnvironment, 0);
  }

  /** The slots of the module-level names, for the next program of the session. */
  getGlobalSlots(): Map<string, number> {
    const slots = this.envSlotMaps.get(this.currentEnvironment) ?? new Map<string, number>();
    // A temporary is only in use while its program runs.
    return new Map([...slots].filter(([name]) => !name.startsWith("<")));
  }

  compileProgram(program: StmtNS.FileInput): PVMLProgram {
    this.compile(program);

    const allBuilders = this.builder.getAllBuilders(true);
    const functions = allBuilders.map(b => b.build());

    return new PVMLProgram(0, functions, this.builtinFallbacks);
  }

  compile(node: StmtNS.Stmt | ExprNS.Expr): ExpressionResult {
    return node.accept(this);
  }

  private getTokenAnnotation(token: Token): CompilerAnnotation {
    let annotation = this.tokenAnnotations.get(token);
    if (annotation) {
      return annotation;
    }

    const name = token.lexeme;
    const parentEnv = this.currentEnvironment.lookupNameEnv(token);

    // The absolute-root environment (no enclosing scope at all) holds
    // builtins/prelude names, dispatched by primitive index — never a
    // fixed-slot or (in useGlobalMap mode) name-indexed variable lookup.
    const isPrimitiveEnv = parentEnv !== null && parentEnv.enclosing === null;
    // One level below the absolute root is the module-level environment —
    // Python's global scope (see resolver.ts's isModuleLevel check, which
    // uses the same test). In useGlobalMap mode this is where LDGG/STGG take
    // over from the fixed-slot LDPG/STPG the "Pynter mode" (useGlobalMap
    // false) keeps using — see the `useGlobalMap` field doc comment.
    const isModuleLevelEnv =
      this.useGlobalMap &&
      parentEnv !== null &&
      parentEnv.enclosing !== null &&
      parentEnv.enclosing.enclosing === null;

    // `__program__` (the running script's own source text — see
    // PVMLInterpreter's `programText` constructor option) sits in the
    // resolver's absolute-root names map alongside every other builtin (see
    // resolver.ts's initial `moduleNames`), so it would otherwise hit
    // isPrimitiveEnv below and fail as an unregistered primitive: unlike
    // every other root-level name, its value isn't known until the
    // interpreter actually runs (it's the literal source text of whichever
    // chunk is executing), so it can't be a PRIMITIVE_FUNCTIONS/
    // PRIMITIVE_CONSTANTS entry — it's injected into globalEnv at runtime
    // instead, the same LDGG mechanism as any other useGlobalMap-mode global.
    if (this.useGlobalMap && name === "__program__") {
      annotation = { slot: -1, envLevel: -1, isPrimitive: false, isGlobal: true, name };
    } else if (isPrimitiveEnv) {
      const constantValue = PRIMITIVE_CONSTANTS.get(name);
      if (constantValue !== undefined) {
        annotation = {
          slot: -1,
          envLevel: -1,
          isPrimitive: false,
          isConstant: true,
          constantValue,
        };
      } else {
        const primitiveIndex = PRIMITIVE_FUNCTIONS.get(name);
        if (primitiveIndex !== undefined) {
          annotation = {
            slot: primitiveIndex,
            envLevel: 0,
            isPrimitive: true,
            primitiveIndex,
          };
        } else {
          const deviceFunctionIndex = this.internalFunctions.get(name);
          if (deviceFunctionIndex === undefined) {
            throw new Error(`Primitive function ${name} not implemented`);
          }
          annotation = {
            slot: -1,
            envLevel: -1,
            isPrimitive: false,
            isDeviceFunction: true,
            deviceFunctionIndex,
          };
        }
      }
    } else if (isModuleLevelEnv) {
      // A module-level name that is also an enabled builtin (the root environment holds it): until
      // it is assigned, it means the builtin.
      if (parentEnv.enclosing!.names.has(name)) {
        const constantValue = PRIMITIVE_CONSTANTS.get(name);
        const primitiveIndex = PRIMITIVE_FUNCTIONS.get(name);
        if (constantValue !== undefined) this.builtinFallbacks.set(name, constantValue);
        else if (primitiveIndex !== undefined) {
          this.builtinFallbacks.set(name, { type: "primitive", primitiveIndex });
        }
      }
      annotation = {
        slot: -1,
        envLevel: -1,
        isPrimitive: false,
        isGlobal: true,
        name,
      };
    } else if (parentEnv != null) {
      const envLevel = this.currentEnvironment.lookupName(token);
      const slot = this.getOrAssignSlot(parentEnv, name);

      annotation = {
        slot,
        envLevel,
        isPrimitive: false,
      };
    } else {
      throw new Error(`Variable ${name} not found in environment`);
    }

    this.tokenAnnotations.set(token, annotation);
    return annotation;
  }

  // The name has characters that no Python identifier has, so it cannot collide with a user's variable.
  private newTempSlot(kind: string): number {
    return this.getOrAssignSlot(this.currentEnvironment, `<${kind} ${this.tmpCounter++}>`);
  }

  private getOrAssignSlot(env: Environment, name: string): number {
    let slotMap = this.envSlotMaps.get(env);
    if (!slotMap) {
      slotMap = new Map();
      this.envSlotMaps.set(env, slotMap);
      this.envSlotCounters.set(env, 0);
    }

    let slot = slotMap.get(name);
    if (slot === undefined) {
      slot = this.envSlotCounters.get(env)!;
      // Slots that useGlobalSlots brought in need not be the first ones.
      const taken = new Set(slotMap.values());
      while (taken.has(slot)) slot++;
      // Pynter's environments are indexed by one byte.
      if (this.targetsPynter && slot >= 0xff) {
        throw new Error(`Too many variables in one scope: ${name} is one more than 255`);
      }
      slotMap.set(name, slot);
      this.envSlotCounters.set(env, slot + 1);
      // Charge the new local slot to whichever builder's function scope `env`
      // actually is — NOT necessarily `this.builder`, since `env` can be an
      // *enclosing* scope reached via a cross-scope reference (e.g. a
      // function calling a sibling, or referring to itself recursively).
      const owningBuilder = this.envBuilders.get(env);
      if (!owningBuilder) {
        throw new Error("No builder registered for environment");
      }
      owningBuilder.noteSymbolUsed();
    }
    return slot;
  }

  private emitLoadSymbol(token: Token): ExpressionResult {
    const annotation = this.getTokenAnnotation(token);

    if (annotation.isConstant) {
      // A named numeric constant (e.g. `math_pi`) — pushed directly as a
      // float, bypassing the primitive-function-call machinery entirely
      // (see PRIMITIVE_CONSTANTS' doc comment in builtins.ts).
      this.builder.emitUnary(OpCodes.LGCF64, annotation.constantValue);
      return { maxStackSize: 1 };
    }
    if (annotation.isPrimitive) {
      // A primitive referenced as a value rather than called directly (e.g.
      // `is_function(print)`, `f = abs`) — NEWCP pushes a callable reference
      // to it, mirroring native Pynter's "ifn" nanbox tag. A direct call
      // (`print(x)`) never reaches this branch: emitFunctionCall emits
      // CALLP/CALLTP straight from the primitive index instead.
      this.builder.emitUnary(OpCodes.NEWCP, annotation.primitiveIndex);
      return { maxStackSize: 1 };
    }
    if (annotation.isDeviceFunction) {
      // Same idea as the isPrimitive/NEWCP case just above, for a VM-internal
      // ("device") function referenced as a value rather than called
      // directly (e.g. `f = ev3_hello; f()`) — NEWCV pushes a callable
      // reference to it (native Pynter's op_new_c_v, 0x4F). A direct call
      // never reaches this branch: emitFunctionCall emits CALLV/CALLTV
      // straight from the device-function index instead.
      this.builder.emitUnary(OpCodes.NEWCV, annotation.deviceFunctionIndex);
      return { maxStackSize: 1 };
    }
    if (annotation.isGlobal) {
      this.builder.emitUnary(OpCodes.LDGG, annotation.name);
      return { maxStackSize: 1 };
    }
    if (annotation.envLevel === 0) {
      this.builder.emitUnary(OpCodes.LDLG, annotation.slot);
    } else {
      this.builder.emitBinary(OpCodes.LDPG, annotation.slot, annotation.envLevel);
    }
    return { maxStackSize: 1 };
  }

  private emitStoreSymbol(token: Token): void {
    const annotation = this.getTokenAnnotation(token);

    if (annotation.isConstant) {
      throw new Error(`Cannot assign to constant symbol: ${token.lexeme}`);
    }
    if (annotation.isPrimitive) {
      throw new Error(`Cannot assign to primitive symbol: ${token.lexeme}`);
    }
    if (annotation.isDeviceFunction) {
      throw new Error(`Cannot assign to device function symbol: ${token.lexeme}`);
    }

    if (annotation.isGlobal) {
      this.builder.emitUnary(OpCodes.STGG, annotation.name);
      return;
    }

    if (annotation.envLevel === 0) {
      this.builder.emitUnary(OpCodes.STLG, annotation.slot);
    } else {
      this.builder.emitBinary(OpCodes.STPG, annotation.slot, annotation.envLevel);
    }
  }

  private emitFunctionCall(
    token: Token,
    numArgs: number,
    isTailCall: boolean,
    location?: { start: number; end: number },
  ): void {
    const annotation = this.getTokenAnnotation(token);

    if (annotation.isPrimitive) {
      const primitiveOpcode = isTailCall ? OpCodes.CALLTP : OpCodes.CALLP;
      this.builder.emitPrimitiveCall(primitiveOpcode, annotation.primitiveIndex!, numArgs);
    } else if (annotation.isDeviceFunction) {
      // Same encoding/calling-convention as CALLP/CALLTP just above (see
      // emitPrimitiveCall's doc comment and opcodes.ts's CALLV/CALLTV entry):
      // arguments are taken directly off the stack, no callee value involved
      // — native Pynter's do_internal_function (vm.c) dispatches through
      // `sivmfn_vminternals[id]` instead of `sivmfn_primitives[id]`, with
      // every other detail (arg popping, tail-call frame reuse, wire layout
      // {id, numArgs}) identical between the two opcode families.
      const deviceOpcode = isTailCall ? OpCodes.CALLTV : OpCodes.CALLV;
      this.builder.emitPrimitiveCall(deviceOpcode, annotation.deviceFunctionIndex!, numArgs);
    } else {
      const userOpcode = isTailCall ? OpCodes.CALLT : OpCodes.CALL;
      this.builder.emitCall(userOpcode, numArgs, location);
    }
  }

  visitLiteralExpr(expr: ExprNS.Literal): ExpressionResult {
    const value = expr.value;

    if (value === null) {
      this.builder.emitNullary(OpCodes.LGCN);
    } else {
      switch (typeof value) {
        case "boolean":
          this.builder.emitNullary(value ? OpCodes.LGCB1 : OpCodes.LGCB0);
          break;
        case "number":
          // Reached only for Python float literals — int literals go through
          // BigIntLiteral (see visitBigIntLiteralExpr), never this node (see
          // python-grammar.ts's astBigInt vs this node's construction site).
          // A whole-numbered float like `1.0` must still compile as a float,
          // never LGCI, or it becomes bit-identical to the int `1` in native
          // Pynter's NaN-box encoding (breaking `1 is 1.0`).
          this.builder.emitUnary(OpCodes.LGCF64, value);
          break;
        case "string":
          this.builder.emitUnary(OpCodes.LGCS, value);
          break;
        default:
          throw new Error("Unsupported literal type");
      }
    }

    return { maxStackSize: 1 };
  }

  visitTupleExpr(_expr: ExprNS.Tuple): ExpressionResult {
    throw new Error("Tuples are not supported by the PVML compiler");
  }

  visitDictExpr(_expr: ExprNS.Dict): ExpressionResult {
    throw new Error("Dictionaries are not supported by the PVML compiler");
  }

  visitKeywordExpr(_expr: ExprNS.Keyword): ExpressionResult {
    throw new Error("Keyword arguments are not supported by the PVML compiler");
  }

  visitStarredExpr(_expr: ExprNS.Starred): ExpressionResult {
    // A Starred expression as a direct call argument (`f(*xs)`) is handled
    // entirely by visitCallExpr/compileSpreadCall, without ever visiting the
    // node through here — that's the only place `*expr` syntax is valid in
    // this language (no tuple-unpacking assignment targets exist at all, see
    // AssignTarget in ast-types.ts), so reaching this method at all means a
    // bare/standalone spread outside a call's argument list, which is a
    // syntax error.
    throw new Error("Starred expressions are only supported as call arguments (f(*xs))");
  }

  visitBigIntLiteralExpr(expr: ExprNS.BigIntLiteral): ExpressionResult {
    if (this.targetsPynter) {
      const numValue = Number(expr.value);
      if (Number.isInteger(numValue) && I32_MIN <= numValue && numValue <= I32_MAX) {
        this.builder.emitUnary(OpCodes.LGCI, numValue);
      } else {
        this.builder.emitUnary(OpCodes.LGCF64, numValue);
      }
    } else {
      // Always preserve full precision and the int/float distinction — see
      // `targetsPynter`'s doc comment and opcodes.ts's LGCBI doc comment.
      // `expr.value` is the literal's raw digit string (BigIntLiteral.value),
      // not yet a JS bigint — emitUnary's string-vs-bigint dispatch relies on
      // actually passing a `bigint` here, not a numeric string.
      this.builder.emitUnary(OpCodes.LGCBI, BigInt(expr.value));
    }

    return { maxStackSize: 1 };
  }

  visitComplexExpr(expr: ExprNS.Complex): ExpressionResult {
    // Native Pynter now has a real complex-number representation (a
    // heap-allocated {real, imag} pair, single-precision to match this VM's
    // existing scalar float width — see pynter/vm/include/pynter/heap_obj.h's
    // siheap_complex_t) — LGCC is emitted for both targets identically; the
    // difference is purely in how the assembler serialises it (see
    // pvml-assembler.ts).
    this.builder.emitUnary(OpCodes.LGCC, expr.value);
    return { maxStackSize: 1 };
  }

  visitListExpr(expr: ExprNS.List): ExpressionResult {
    const n = expr.elements.length;
    // Spill to a named slot because PVML has no direct stack-to-array-store
    const tmpSlot = this.newTempSlot("list_tmp");

    if (this.targetsPynter) {
      // NEWA's operand is a genuine wire-format uint8 for native Pynter
      // (pynter/opcode.h's `oneindex` struct, shared with LDLG/STLG/CALL/
      // etc. — see pvml-assembler.ts's putU(8, ...) for this opcode) — not
      // just an assembler convenience width. A literal beyond this silently
      // truncates (e.g. 256 elements assembles as operand 0), pre-sizing
      // the array far smaller than the STAG stores that follow will write
      // into. Rejecting at compile time, same as CALLA/CALLTA spreading
      // below, is the appropriate fix rather than a wire-format change; the
      // browser-only pathway below has no such fixed-width constraint, so
      // the check is scoped to this branch.
      if (n > 255) {
        throw new Error(`List literal exceeds maximum supported size of 255 elements (got ${n})`);
      }
      // NEWA's operand is the list literal's final element count: native
      // Pynter's op_new_a pre-sizes the array to it up front (siarray_new(n)
      // with count set to n immediately, all slots initially undef), rather
      // than starting empty and growing it one slot at a time as elements
      // are stored. This matters beyond just this literal: native's STAG
      // (siarray_put, via op_sta_g) does a strict, non-growing Python
      // subscript-assignment bounds check for every store, including a
      // user's own `xs[i] = v` (issue #294/#299 — no silent auto-extend) —
      // that check is only correct if `count` already reflects the list's
      // true length by the time any STAG runs, which pre-sizing here
      // guarantees even mid-construction (each store below lands on an
      // already-in-range slot, not a one-past-the-end append). See
      // pynter/vm/src/vm.c's op_new_a and pop_array_args.
      this.builder.emitUnary(OpCodes.NEWA, n);
      this.builder.emitUnary(OpCodes.STLG, tmpSlot);

      for (let i = 0; i < n; i++) {
        this.builder.emitUnary(OpCodes.LDLG, tmpSlot);
        this.builder.emitUnary(OpCodes.LGCI, i);
        this.compile(expr.elements[i]);
        this.builder.emitNullary(OpCodes.STAG);
      }
    } else {
      // Browser-pathway (non-Pynter) compilation: this bytecode only ever
      // runs on PVMLInterpreter, never the real native binary or the
      // assembler (LGCBI below already makes a targetsPynter=false program
      // unassemblable), so it's free to pre-size the array up front instead
      // of relying on storeArrayElement's old auto-grow-by-one-slot
      // behavior, which issue #294 removed (student assignment past the end
      // must raise, not grow). PVMLInterpreter's createArray reads the size
      // straight back from this NEWA's own operand. The loop index must be a
      // genuine bigint (LGCBI), not LGCI's plain number, to satisfy
      // storeArrayElement's "list indices must be integers" check like any
      // other Python int index would.
      this.builder.emitUnary(OpCodes.NEWA, n);
      this.builder.emitUnary(OpCodes.STLG, tmpSlot);

      for (let i = 0; i < n; i++) {
        this.builder.emitUnary(OpCodes.LDLG, tmpSlot);
        this.builder.emitUnary(OpCodes.LGCBI, BigInt(i));
        this.compile(expr.elements[i]);
        this.builder.emitNullary(OpCodes.STAG);
      }
    }

    this.builder.emitUnary(OpCodes.LDLG, tmpSlot);

    return { maxStackSize: 3 + 1 };
  }

  visitSubscriptExpr(expr: ExprNS.Subscript): ExpressionResult {
    this.compile(expr.value);
    this.compile(expr.index);
    this.builder.emitNullary(OpCodes.LDAG);
    return { maxStackSize: 2 };
  }

  visitVariableExpr(expr: ExprNS.Variable): ExpressionResult {
    this.emitLoadSymbol(expr.name);
    return { maxStackSize: 1 };
  }

  private getBinaryOpCode(operator: Token): number {
    switch (operator.type) {
      case TokenType.PLUS:
        return OpCodes.ADDG;
      case TokenType.MINUS:
        return OpCodes.SUBG;
      case TokenType.STAR:
        return OpCodes.MULG;
      case TokenType.SLASH:
        return OpCodes.DIVG;
      case TokenType.PERCENT:
        return OpCodes.MODG;
      case TokenType.DOUBLESLASH:
        return OpCodes.FLOORDIVG;
      case TokenType.DOUBLESTAR:
        return OpCodes.POWG;
      default:
        throw new Error(`Unsupported binary operator: ${operator.lexeme}`);
    }
  }

  /**
   * `==`/`!=`/ordering mean different things at §1/§2 (bool — and for `==`/`!=`,
   * function — operands are rejected outright: docs/specs/python_typing_middle_12.tex)
   * vs §3/§4 (bool participates as the int it is, no exclusions:
   * python_typing_middle_34.tex). Rather than have the VM ask "which chapter is
   * this program?" at runtime, the compiler bakes that choice into which of the
   * two opcode families it emits — see the EQG12/NEQG12/LTG12/GTG12/LEG12/GEG12
   * comment in opcodes.ts.
   */
  private getCompareOpCode(operator: Token): number {
    const restricted = this.variant <= 2;
    switch (operator.type) {
      case TokenType.LESS:
        return restricted ? OpCodes.LTG12 : OpCodes.LTG;
      case TokenType.GREATER:
        return restricted ? OpCodes.GTG12 : OpCodes.GTG;
      case TokenType.LESSEQUAL:
        return restricted ? OpCodes.LEG12 : OpCodes.LEG;
      case TokenType.GREATEREQUAL:
        return restricted ? OpCodes.GEG12 : OpCodes.GEG;
      case TokenType.DOUBLEEQUAL:
        return restricted ? OpCodes.EQG12 : OpCodes.EQG;
      case TokenType.NOTEQUAL:
        return restricted ? OpCodes.NEQG12 : OpCodes.NEQG;
      // `is`/`is not` only exist at §3/§4 at all (rejected at §1/§2 by
      // NoIsOperatorValidator before compilation ever starts), so there's no
      // chapter-gated opcode choice to make here. They test identity (Python
      // pointer equality), a different question from `==`/`!=`'s structural
      // equality — e.g. two separately-constructed but element-wise-equal
      // lists are `==` but not `is`. They therefore get their own opcodes
      // rather than reusing EQG/NEQG.
      case TokenType.IS:
        return OpCodes.EQP;
      case TokenType.ISNOT:
        return OpCodes.NEQP;
      default:
        throw new Error(`Unsupported comparison operator: ${operator.lexeme}`);
    }
  }

  private compileBinOp(left: ExprNS.Expr, right: ExprNS.Expr, opcode: number): ExpressionResult {
    const leftResult = this.compile(left);
    const rightResult = this.compile(right);
    this.builder.emitNullary(opcode);
    return {
      maxStackSize: Math.max(leftResult.maxStackSize, 1 + rightResult.maxStackSize),
    };
  }

  visitBinaryExpr(expr: ExprNS.Binary): ExpressionResult {
    return this.compileBinOp(expr.left, expr.right, this.getBinaryOpCode(expr.operator));
  }

  visitCompareExpr(expr: ExprNS.Compare): ExpressionResult {
    return this.compileBinOp(expr.left, expr.right, this.getCompareOpCode(expr.operator));
  }

  visitBoolOpExpr(expr: ExprNS.BoolOp): ExpressionResult {
    if (expr.operator.type === TokenType.AND) {
      // left && right -> left ? right : false
      const testResult = this.compile(expr.left);
      const elseLabel = this.builder.emitJump(OpCodes.BRF);

      const conseqResult = this.compile(expr.right);
      const endLabel = this.builder.emitJump(OpCodes.BR);

      this.builder.markLabel(elseLabel);
      this.builder.emitNullary(OpCodes.LGCB0);
      const altResult = { maxStackSize: 1 };

      this.builder.markLabel(endLabel);

      return {
        maxStackSize: Math.max(
          testResult.maxStackSize,
          conseqResult.maxStackSize,
          altResult.maxStackSize,
        ),
      };
    } else if (expr.operator.type === TokenType.OR) {
      // left || right -> left ? true : right
      const testResult = this.compile(expr.left);
      const elseLabel = this.builder.emitJump(OpCodes.BRF);

      this.builder.emitNullary(OpCodes.LGCB1);
      const conseqResult = { maxStackSize: 1 };
      const endLabel = this.builder.emitJump(OpCodes.BR);

      this.builder.markLabel(elseLabel);
      const altResult = this.compile(expr.right);

      this.builder.markLabel(endLabel);

      return {
        maxStackSize: Math.max(
          testResult.maxStackSize,
          conseqResult.maxStackSize,
          altResult.maxStackSize,
        ),
      };
    }
    throw new Error(`Unsupported boolean operator: ${expr.operator.lexeme}`);
  }

  visitUnaryExpr(expr: ExprNS.Unary): ExpressionResult {
    let opcode: number;

    switch (expr.operator.type) {
      case TokenType.NOT:
        opcode = OpCodes.NOTG;
        break;
      case TokenType.MINUS:
        opcode = OpCodes.NEGG;
        break;
      case TokenType.PLUS:
        return this.compile(expr.right);
      default:
        throw new Error(`Unsupported unary operator: ${expr.operator.lexeme}`);
    }

    const operandResult = this.compile(expr.right);
    this.builder.emitNullary(opcode);

    return { maxStackSize: operandResult.maxStackSize };
  }

  /** Compiles a call's argument list left to right, returning the peak extra
   * stack depth they need (relative to whatever's already on the stack —
   * e.g. a callee value — when the first argument starts compiling). Shared
   * by both branches of visitCallExpr. */
  private compileCallArgs(args: ExprNS.Expr[]): number {
    let maxArgStackSize = 0;
    for (let i = 0; i < args.length; i++) {
      const argResult = this.compile(args[i]);
      maxArgStackSize = Math.max(maxArgStackSize, i + argResult.maxStackSize);
    }
    return maxArgStackSize;
  }

  visitCallExpr(expr: ExprNS.Call): ExpressionResult {
    // Capture-and-clear: this call's own tail-ness is whatever the ambient
    // flag was on entry, but compiling its callee/arguments below must not
    // see it — a nested call inside an argument (`f(g(x))`) or a computed
    // callee is never itself in tail position. See isTailCall's doc comment.
    const isTail = this.isTailCall;
    this.isTailCall = false;

    if (expr.args.some(arg => arg instanceof ExprNS.Starred)) {
      // A spread argument (`f(*xs)`) makes the actual argument count runtime-
      // variable, independent of whether the callee is a statically-known
      // name — a spread call to a known function still needs CALLA/CALLTA,
      // not the CALLP/CALL fast path below.
      return this.compileSpreadCall(expr, isTail);
    }

    if (expr.callee instanceof ExprNS.Variable) {
      const callee: ExprNS.Variable = expr.callee;

      // CALLP/CALLTP (primitive calls) and CALLV/CALLTV (device/VM-internal
      // calls) both take their arguments directly off the stack with no
      // function value involved (see emitFunctionCall) — only a genuine
      // non-primitive, non-device (closure) call needs its callee's value
      // loaded first. Loading it here regardless would push a stray
      // NEWCP/NEWCV value that CALLP/CALLV never consumes, corrupting the
      // stack for every primitive/device call.
      const calleeAnnotation = this.getTokenAnnotation(callee.name);
      const isDirectDispatchCallee =
        calleeAnnotation.isPrimitive || calleeAnnotation.isDeviceFunction;
      const functionStackEffect = isDirectDispatchCallee
        ? 0
        : this.emitLoadSymbol(callee.name).maxStackSize;

      const maxArgStackSize = this.compileCallArgs(expr.args);

      const numArgs = expr.args.length;
      this.emitFunctionCall(callee.name, numArgs, isTail, {
        start: expr.startToken.indexInSource,
        end: expr.endToken.indexInSource + expr.endToken.lexeme.length,
      });

      return {
        maxStackSize: functionStackEffect + maxArgStackSize,
      };
    }

    // General case: the callee is a computed expression (a call result, an
    // immediately-invoked lambda, a subscript, etc.), not a statically-known
    // name — push whatever it evaluates to (a closure, or a first-class
    // primitive reference), then dispatch via CALL/CALLT. There's no CALLP
    // fast path here (no compile-time-known primitive index to encode), but
    // the interpreter's dispatchCall already handles a runtime PVMLPrimitive
    // callee value dynamically — the same mechanism that already makes
    // `f = abs; f(-5)` work today.
    const calleeResult = this.compile(expr.callee);
    const maxArgStackSize = this.compileCallArgs(expr.args);

    const numArgs = expr.args.length;
    const userOpcode = isTail ? OpCodes.CALLT : OpCodes.CALL;
    this.builder.emitCall(userOpcode, numArgs, {
      start: expr.startToken.indexInSource,
      end: expr.endToken.indexInSource + expr.endToken.lexeme.length,
    });

    return {
      maxStackSize: calleeResult.maxStackSize + maxArgStackSize,
    };
  }

  /**
   * Compiles a call with at least one spread argument (`f(*xs)`, or a mix
   * like `f(a, *xs, b)`). `xs`'s length isn't known until runtime, but
   * CALL/CALLT's `numArgs` operand is a static instruction byte (and, being
   * ≤ PYNTER_OPCODE_MAX, its semantics can't change to accommodate this) —
   * so instead this builds one flat runtime args array and dispatches via
   * CALLA/CALLTA (see opcodes.ts's doc comment there).
   *
   * Each syntactic argument becomes one "piece": a plain argument is wrapped
   * in a fresh 1-element array (compileSingleElementArray); a spread
   * argument's value is used directly (it's already a Python list, i.e. a
   * PVMLArray). CONCAT_ARRAYS_PRIMITIVE_INDEX (see builtins.ts's
   * executePrimitive case 100) flattens all the pieces — however many there
   * are, whichever are spreads — into one array in a single CALLP, since the
   * *piece* count is always statically known even though the *flattened*
   * length isn't.
   */
  private compileSpreadCall(expr: ExprNS.Call, isTail: boolean): ExpressionResult {
    if (this.targetsPynter) {
      throw new Error(
        "Call-site argument spreading (*args) is not supported when compiling for native Pynter",
      );
    }

    const calleeResult = this.compile(expr.callee);

    let maxPieceStackSize = 0;
    for (let i = 0; i < expr.args.length; i++) {
      const arg = expr.args[i];
      const pieceResult =
        arg instanceof ExprNS.Starred
          ? this.compile(arg.value)
          : this.compileSingleElementArray(arg);
      maxPieceStackSize = Math.max(maxPieceStackSize, i + pieceResult.maxStackSize);
    }

    this.builder.emitPrimitiveCall(OpCodes.CALLP, CONCAT_ARRAYS_PRIMITIVE_INDEX, expr.args.length);

    const userOpcode = isTail ? OpCodes.CALLTA : OpCodes.CALLA;
    this.builder.emitNullary(userOpcode, {
      start: expr.startToken.indexInSource,
      end: expr.endToken.indexInSource + expr.endToken.lexeme.length,
    });

    return {
      maxStackSize: calleeResult.maxStackSize + maxPieceStackSize,
    };
  }

  /** Wraps a single compiled value in a fresh 1-element array — builds one
   * "piece" for compileSpreadCall's argument flattening. Same pre-sized-NEWA
   * pattern as visitListExpr's non-Pynter branch, specialized to exactly one
   * element -- this is unconditionally browser-pathway-only code:
   * compileSpreadCall (this method's only caller) already throws for
   * targetsPynter above. */
  private compileSingleElementArray(expr: ExprNS.Expr): ExpressionResult {
    const tmpSlot = this.newTempSlot("spread_piece");
    this.builder.emitUnary(OpCodes.NEWA, 1);
    this.builder.emitUnary(OpCodes.STLG, tmpSlot);

    this.builder.emitUnary(OpCodes.LDLG, tmpSlot);
    this.builder.emitUnary(OpCodes.LGCBI, 0n);
    const elemResult = this.compile(expr);
    this.builder.emitNullary(OpCodes.STAG);

    this.builder.emitUnary(OpCodes.LDLG, tmpSlot);

    return { maxStackSize: Math.max(2 + elemResult.maxStackSize, 1) };
  }

  visitTernaryExpr(expr: ExprNS.Ternary): ExpressionResult {
    // Captured once: whether this ternary itself is in tail position — only
    // ever true when reached via compileTail (see its doc comment). If so,
    // both branches are equally in tail position (whichever one executes is
    // the last thing the function does) and are compiled via compileTail
    // too, so a Call/Ternary nested in either branch is handled recursively.
    // A plain `this.compile(...)` call (the non-tail case, e.g. this ternary
    // is a call argument or an assignment's value) never sets isTailCall in
    // the first place, so nothing needs clearing here for that branch.
    const isTail = this.isTailCall;
    this.isTailCall = false;

    const testResult = this.compile(expr.predicate);
    const elseLabel = this.builder.emitJump(OpCodes.BRF);

    const conseqResult = isTail ? this.compileTail(expr.consequent) : this.compile(expr.consequent);
    const endLabel = this.builder.emitJump(OpCodes.BR);

    this.builder.markLabel(elseLabel);
    const altResult = isTail ? this.compileTail(expr.alternative) : this.compile(expr.alternative);

    this.builder.markLabel(endLabel);

    return {
      maxStackSize: Math.max(
        testResult.maxStackSize,
        conseqResult.maxStackSize,
        altResult.maxStackSize,
      ),
    };
  }

  visitNoneExpr(_expr: ExprNS.None): ExpressionResult {
    this.builder.emitNullary(OpCodes.LGCN);
    return { maxStackSize: 1 };
  }

  /** Compile a closure body, emit RETG, and emit NEWC in the parent scope. */
  private compileClosure(
    node: StmtNS.FunctionDef | ExprNS.Lambda | ExprNS.MultiLambda,
    compileBody: (compiler: PVMLCompiler) => ExpressionResult,
  ): ExpressionResult {
    const compiler = this.fromFunctionNode(node);
    compiler.builder.setLine(node.startToken.line);
    const { maxStackSize } = compileBody(compiler);
    // Falling off the end of a function body without hitting an explicit
    // `return` yields None in Python. compileBody (compileStatements, for a
    // FunctionDef/MultiLambda; a single Return, for a Lambda) always leaves
    // the stack exactly as it found it on the fallthrough path — statements
    // other than a bare expression push nothing, and a bare expression
    // statement pushes its value only to immediately pop it again — so there
    // is nothing to discard here, just Python's None to push explicitly. An
    // explicit `return` elsewhere in the body (visitReturnStmt) emits its
    // own RETG and exits before ever reaching this point, so this only fires
    // on true fallthrough.
    compiler.builder.emitNullary(OpCodes.LGCN);
    compiler.builder.emitNullary(OpCodes.RETG);
    this.builder.emitUnary(OpCodes.NEWC, compiler.builder.getFunctionIndex());
    return { maxStackSize: Math.max(maxStackSize, 1) };
  }

  visitLambdaExpr(expr: ExprNS.Lambda): ExpressionResult {
    const ast = new StmtNS.Return(expr.startToken, expr.endToken, expr.body);
    return this.compileClosure(expr, c => c.compile(ast));
  }

  visitMultiLambdaExpr(expr: ExprNS.MultiLambda): ExpressionResult {
    return this.compileClosure(expr, c => c.compileStatements(expr.body));
  }

  visitGroupingExpr(expr: ExprNS.Grouping): ExpressionResult {
    return this.compile(expr.expression);
  }

  visitSimpleExprStmt(stmt: StmtNS.SimpleExpr): ExpressionResult {
    return this.compile(stmt.expression);
  }

  visitReturnStmt(stmt: StmtNS.Return): ExpressionResult {
    if (!stmt.value) {
      // Bare `return` (no expression) yields Python's None explicitly.
      this.builder.emitNullary(OpCodes.LGCN);
      this.builder.emitNullary(OpCodes.RETG);
      return { maxStackSize: 1 };
    }
    // stmt.value is returned immediately with nothing left to do afterward —
    // the definition of tail position.
    const result = this.compileTail(stmt.value);
    this.builder.emitNullary(OpCodes.RETG);
    return result;
  }

  /**
   * Compiles `expr` knowing it is in tail position — its value is returned
   * immediately, with nothing else left to do in this function call. Called
   * only from visitReturnStmt (for its direct `value`) and recursively from
   * visitTernaryExpr's branches (whichever branch executes is equally the
   * last thing the function does).
   *
   * This is the *only* place that ever sets `isTailCall = true`, and only
   * immediately before dispatching directly into a Call (or Ternary, or a
   * Grouping wrapping one) — for every other expression shape (`f(x) + 1`,
   * `[f(x)]`, a bare variable, ...) it just calls the ordinary `compile()`,
   * leaving `isTailCall` at its default `false`. This narrow scoping is
   * deliberate: unlike Call/Ternary, most expression-compiling methods
   * (visitBinaryExpr, visitUnaryExpr, ...) have no reason to know about
   * isTailCall and don't clear it before compiling their own children — if
   * this method blindly set the flag for *any* stmt.value shape, it would
   * leak into e.g. `f(x)` inside `return f(x) + 1`, wrongly making a
   * non-tail call reuse the current frame (CALLT clears
   * `currentFrame.stack`, corrupting the pending `+ 1`).
   */
  private compileTail(expr: ExprNS.Expr): ExpressionResult {
    if (expr instanceof ExprNS.Grouping) {
      return this.compileTail(expr.expression);
    }
    if (expr instanceof ExprNS.Call || expr instanceof ExprNS.Ternary) {
      this.isTailCall = true;
      const result = this.compile(expr);
      this.isTailCall = false;
      return result;
    }
    return this.compile(expr);
  }

  // Assign is a statement, not an expression — like every other statement
  // (see compileStatements' doc comment), it leaves nothing on the stack:
  // STAG/STLG/STPG/STGG each pop exactly what the preceding sub-expressions
  // pushed (STAG: -3 for [array, index, value]; the plain-variable store
  // opcodes: -1 for [value]), netting to zero.
  visitAssignStmt(stmt: StmtNS.Assign): ExpressionResult {
    if (stmt.target instanceof ExprNS.Subscript) {
      // Python evaluates the right-hand side before the object and the index; STAG wants the value last.
      const tmpSlot = this.newTempSlot("assign_tmp");
      const valResult = this.compile(stmt.value);
      this.builder.emitUnary(OpCodes.STLG, tmpSlot);
      const arrResult = this.compile(stmt.target.value);
      const idxResult = this.compile(stmt.target.index);
      this.builder.emitUnary(OpCodes.LDLG, tmpSlot);
      this.builder.emitNullary(OpCodes.STAG);
      return {
        maxStackSize: Math.max(
          valResult.maxStackSize,
          arrResult.maxStackSize,
          1 + idxResult.maxStackSize,
          3,
        ),
      };
    }

    const initResult = this.compile(stmt.value);
    this.emitStoreSymbol(stmt.target.name);
    return initResult;
  }

  visitFunctionDefStmt(stmt: StmtNS.FunctionDef): ExpressionResult {
    const result = this.compileClosure(stmt, c => c.compileStatements(stmt.body));
    this.emitStoreSymbol(stmt.name);
    return result;
  }

  // If is a statement, leaving nothing on the stack (see compileStatements'
  // doc comment) — both branches run through compileStatements, which
  // always nets to zero, so the two paths trivially agree on stack depth at
  // endLabel where they converge, with no placeholder value needed for a
  // missing else branch.
  visitIfStmt(stmt: StmtNS.If): ExpressionResult {
    const testResult = this.compile(stmt.condition);
    const elseLabel = this.builder.emitJump(OpCodes.BRF);

    const conseqResult = this.compileStatements(stmt.body);
    const endLabel = this.builder.emitJump(OpCodes.BR);

    this.builder.markLabel(elseLabel);
    const altResult = stmt.elseBlock ? this.compileStatements(stmt.elseBlock) : { maxStackSize: 0 };

    this.builder.markLabel(endLabel);

    return {
      maxStackSize: Math.max(
        testResult.maxStackSize,
        conseqResult.maxStackSize,
        altResult.maxStackSize,
      ),
    };
  }

  visitWhileStmt(stmt: StmtNS.While): ExpressionResult {
    const loopLabel = this.builder.markLabel();
    const endLabel = this.builder.getNextLabel();

    this.loopStack.push({
      breakLabel: endLabel,
      continueLabel: loopLabel,
      iteratorOnStack: false,
    });

    const testResult = this.compile(stmt.condition);
    this.builder.emitJump(OpCodes.BRF, endLabel);

    // compileStatements always nets to zero, so nothing to discard here.
    const bodyResult = this.compileStatements(stmt.body);
    this.builder.emitJump(OpCodes.BR, loopLabel);

    this.loopStack.pop();

    this.builder.markLabel(endLabel);

    return {
      maxStackSize: Math.max(testResult.maxStackSize, bodyResult.maxStackSize),
    };
  }

  visitPassStmt(_stmt: StmtNS.Pass): ExpressionResult {
    return { maxStackSize: 0 };
  }

  visitClassStmt(_stmt: StmtNS.Class): ExpressionResult {
    throw new Error("Classes are not supported by the PVML compiler");
  }
  visitDecoratedStmt(_stmt: StmtNS.Decorated): ExpressionResult {
    throw new Error("Decorators are not supported by the PVML compiler");
  }
  visitTryStmt(_stmt: StmtNS.Try): ExpressionResult {
    throw new Error("try statements are not supported by the PVML compiler");
  }
  visitRaiseStmt(_stmt: StmtNS.Raise): ExpressionResult {
    throw new Error("raise statements are not supported by the PVML compiler");
  }
  visitWithStmt(_stmt: StmtNS.With): ExpressionResult {
    throw new Error("with statements are not supported by the PVML compiler");
  }
  visitDelStmt(_stmt: StmtNS.Del): ExpressionResult {
    throw new Error("del statements are not supported by the PVML compiler");
  }
  visitTypeAliasStmt(_stmt: StmtNS.TypeAlias): ExpressionResult {
    throw new Error(
      "type statements are not supported by the PVML compiler (they are erased before a program runs)",
    );
  }
  visitImportStmt(_stmt: StmtNS.Import): ExpressionResult {
    throw new Error("import statements are not supported by the PVML compiler");
  }

  visitAugAssignStmt(_stmt: StmtNS.AugAssign): ExpressionResult {
    throw new Error("Augmented assignment is not supported by the PVML compiler");
  }
  visitAttributeAssignStmt(_stmt: StmtNS.AttributeAssign): ExpressionResult {
    throw new Error("Assignment to attributes is not supported by the PVML compiler");
  }
  visitForUnpackStmt(_stmt: StmtNS.ForUnpack): ExpressionResult {
    throw new Error("Unpacking in for loops is not supported by the PVML compiler");
  }
  visitAttributeExpr(_expr: ExprNS.Attribute): ExpressionResult {
    throw new Error("Attribute access is not supported by the PVML compiler");
  }
  visitCompareChainExpr(_expr: ExprNS.CompareChain): ExpressionResult {
    throw new Error("Chained comparisons is not supported by the PVML compiler");
  }

  visitSetExpr(_expr: ExprNS.Set): ExpressionResult {
    throw new Error("Sets are not supported by the PVML compiler");
  }
  visitComprehensionExpr(_expr: ExprNS.Comprehension): ExpressionResult {
    throw new Error("Comprehensions are not supported by the PVML compiler");
  }
  visitYieldExpr(_expr: ExprNS.Yield): ExpressionResult {
    throw new Error("Generators (yield) are not supported by the PVML compiler");
  }
  visitSliceExpr(_expr: ExprNS.Slice): ExpressionResult {
    throw new Error("Slices are not supported by the PVML compiler");
  }
  visitDoubleStarredExpr(_expr: ExprNS.DoubleStarred): ExpressionResult {
    throw new Error("Dictionary unpacking are not supported by the PVML compiler");
  }

  visitTupleAssignStmt(_stmt: StmtNS.TupleAssign): ExpressionResult {
    throw new Error("Tuple assignment is not supported by the PVML compiler");
  }

  visitAnnAssignStmt(_stmt: StmtNS.AnnAssign): ExpressionResult {
    throw new Error("AnnAssign not yet implemented in PVML compiler");
  }

  visitBreakStmt(_stmt: StmtNS.Break): ExpressionResult {
    if (this.loopStack.length === 0) {
      throw new Error("Break statement outside loop");
    }
    const { breakLabel, iteratorOnStack } = this.loopStack[this.loopStack.length - 1];
    if (iteratorOnStack) {
      this.builder.emitNullary(OpCodes.POPG); // drop iterator
    }
    this.builder.emitJump(OpCodes.BR, breakLabel);
    return { maxStackSize: 0 };
  }

  visitContinueStmt(_stmt: StmtNS.Continue): ExpressionResult {
    if (this.loopStack.length === 0) {
      throw new Error("Continue statement outside loop");
    }
    const { continueLabel } = this.loopStack[this.loopStack.length - 1];
    this.builder.emitJump(OpCodes.BR, continueLabel);
    return { maxStackSize: 0 };
  }

  visitFromImportStmt(_stmt: StmtNS.FromImport): ExpressionResult {
    if (_stmt.level > 0) {
      // Local-file imports (leading dots) aren't implemented on PVML yet —
      // reject explicitly rather than silently no-op'ing, which would leave
      // the imported name unbound instead of raising a clear error (see
      // PyPvmlEvaluator.ts's loadImports, which already rejects this earlier
      // for the conductor entrypoint; this is the same guard for any direct,
      // non-conductor caller).
      throw new Error(RELATIVE_IMPORT_NOT_SUPPORTED_MESSAGE);
    }
    // A genuine no-op, matching the CSE machine's own FromImport handler
    // (src/engines/cse/interpreter.ts): SICPy has no real per-file module
    // system — every stdlib group's names are preloaded into the global
    // scope by the runner/evaluator before any user code runs, so a name
    // this statement "imports" is already resolvable by the time it's used.
    // Emits nothing at all — like every statement (see compileStatements'
    // doc comment), it has no value to leave on the stack.
    return { maxStackSize: 0 };
  }

  visitGlobalStmt(_stmt: StmtNS.Global): ExpressionResult {
    return { maxStackSize: 0 };
  }

  visitNonLocalStmt(_stmt: StmtNS.NonLocal): ExpressionResult {
    return { maxStackSize: 0 };
  }

  visitAssertStmt(_stmt: StmtNS.Assert): ExpressionResult {
    throw new Error("Assert not yet implemented in PVML compiler");
  }

  visitForStmt(stmt: StmtNS.For): ExpressionResult {
    this.compile(stmt.iter);
    this.builder.emitNullary(OpCodes.NEWITER);

    const loopStartLabel = this.builder.markLabel();
    const loopEndLabel = this.builder.getNextLabel();

    this.loopStack.push({
      breakLabel: loopEndLabel,
      continueLabel: loopStartLabel,
      iteratorOnStack: true,
    });

    // FOR_ITER: if exhausted, pops iter and jumps to loopEnd; else pushes next value
    this.builder.emitJump(OpCodes.FOR_ITER, loopEndLabel);

    // Iterator stays on stack below the value. Routed through emitStoreSymbol
    // (not a hardcoded local-slot store) so a module-level `for` target
    // correctly uses STGG in useGlobalMap mode, exactly like any other
    // module-level assignment — see emitStoreSymbol/getTokenAnnotation.
    this.emitStoreSymbol(stmt.target);

    // compileStatements always nets to zero, so nothing to discard here.
    const bodyResult = this.compileStatements(stmt.body);

    this.builder.emitJump(OpCodes.BR, loopStartLabel);

    this.loopStack.pop();

    // Iterator already popped by FOR_ITER on exhaustion
    this.builder.markLabel(loopEndLabel);

    return { maxStackSize: Math.max(bodyResult.maxStackSize + 2, 2) };
  }

  /**
   * The only place a statement sequence's final value matters: a program's
   * overall result (what the REPL/test harness reports as "what did running
   * this produce"), which is not a Python language feature at all — Python
   * statements never produce a value the way an expression does; running a
   * script just runs it. This mirrors the CSE machine's own mechanism for
   * the same non-interactive-but-testable need (runCSEMachine's
   * `stash.peek() ?? None` after the whole program finishes): whatever the
   * last bare-expression statement evaluated to, or None if the program's
   * last statement isn't an expression (or there are no statements at all).
   * The *last* statement is genuinely special only here — nowhere else, in
   * particular not in compileStatements below, which every other statement
   * sequence (function/lambda/if/while/for bodies) goes through instead.
   */
  /**
   * A Python script has no "return value" at all — running one is exec(),
   * not calling a function, and this dialect has no REPL/interactive mode
   * that would need one (see compileStatements' doc comment: nothing here
   * is "the value of the program" the way an expression has a value). The
   * entry function's own body is compiled exactly like any other statement
   * sequence, uniformly, with the last statement no different from any
   * other; RETU (push JS `undefined`, not Python's `None` — see its doc
   * comment in opcodes.ts) then ends execution without requiring anything
   * on the stack at all, matching compileStatements' own net-zero
   * guarantee.
   */
  visitFileInputStmt(stmt: StmtNS.FileInput): ExpressionResult {
    const { maxStackSize } = this.compileStatements(stmt.statements);
    this.builder.emitNullary(OpCodes.RETU);
    return { maxStackSize };
  }

  /**
   * Compiles a statement sequence for a function/lambda/if/while/for body —
   * and, via visitFileInputStmt above, the top-level program itself, with
   * no special-casing there either. Always leaves the stack exactly as it
   * found it (net-zero), matching Python's own statement semantics: only an
   * expression used as a statement (SimpleExpr — e.g. a bare `1 + 1` or a
   * call whose result is discarded) produces a value at all, and even that
   * value is immediately popped again since nothing here needs it — every
   * other statement kind (Assign, FunctionDef, If, While, For, Pass,
   * Global, NonLocal, FromImport, Break, Continue, Return, ...) emits no
   * placeholder value of its own to begin with. The *position* of a
   * statement in this list never matters, including the last one: Python
   * statements don't have a value, so there is no "value of a block" to
   * propagate anywhere, top-level or nested. (Return/Break/Continue are
   * also, individually, net-zero here despite transiently pushing something
   * internally — Return's pushed value is consumed by its own RETG, and
   * Break/Continue's own unconditional jump skips past whatever follows in
   * this same statement list, so nothing here needs to pop after them
   * either.)
   */
  compileStatements(statements: StmtNS.Stmt[]): ExpressionResult {
    let maxStackSize = 0;

    for (const stmt of statements) {
      const isExprStmt = stmt instanceof StmtNS.SimpleExpr;
      const outerLine = this.builder.setLine(stmt.startToken.line);
      const result = this.compile(stmt);
      maxStackSize = Math.max(maxStackSize, result.maxStackSize);
      if (isExprStmt) {
        this.builder.emitNullary(OpCodes.POPG);
      }
      this.builder.setLine(outerLine);
    }

    return { maxStackSize };
  }
}
