import { fitsInt64 } from "./bigints";
import {
  f64,
  global,
  local,
  i32,
  i64,
  mut,
  wasm,
  WasmCall,
  WasmData,
  WasmExport,
  type WasmInstruction,
  type WasmNumeric,
  type WasmRaw,
} from "@sourceacademy/wasm-util";
import { ExprNS, StmtNS } from "../../ast-types";
import { RELATIVE_IMPORT_NOT_SUPPORTED_MESSAGE } from "../../errors";
import { TokenType } from "../../tokenizer";
import { LibFuncType } from "./library";
import { PRELUDE_BUILTINS } from "./wasmPrelude";
import {
  ALLOC_ENV_FX,
  APPLY_FX_NAME,
  APPLY_HOST_CLOSURE_BEGIN_FX,
  APPLY_HOST_CLOSURE_FINISH_FX,
  APPLY_HOST_CLOSURE_SET_ARG_FX,
  applyFuncFactory,
  ARITHMETIC_OP_FX,
  ARITHMETIC_OP_TAG,
  BOOL_NOT_FX,
  BOOLISE_FX,
  CHAPTER,
  CHECK_BOOL_FX,
  CHECK_INT_FX,
  CLEAR_GC_HEADER_FX,
  COLLECT_FX,
  COMPARISON_OP_FX,
  COMPARISON_OP_TAG,
  CURR_ENV,
  CURR_LINE,
  DATA_END,
  DEBUG_GET_LIST_ELEMENT_FX,
  DISCARD_SHADOW_STACK_FX,
  ENV_HEAD_SIZE,
  FROM_SPACE_END_PTR,
  FROM_SPACE_START_PTR,
  GC_OBJECT_HEADER_SIZE,
  GET_LAST_EXPR_RESULT_FX,
  GET_LEX_ADDR_FX,
  GET_LIST_ELEMENT_FX,
  HEAP_PTR,
  importedLogs,
  IS_TAG_GCABLE,
  LOG_FX,
  MAKE_BOOL_FX,
  MAKE_CLOSURE_FX,
  MAKE_COMPLEX_FX,
  MAKE_FLOAT_FX,
  MAKE_INT_FX,
  MAKE_LIST_FX,
  MAKE_NONE_FX,
  MAKE_PAIR_FX,
  MAKE_STRING_FX,
  MALLOC_FX,
  nativeFunctions,
  NEG_FX,
  PEEK_SHADOW_STACK_FX,
  PRE_APPLY_FX,
  RETURN_NONVOID_SUFFIX,
  RETURN_VOID_SUFFIX,
  SET_CONTIGUOUS_BLOCK_FX,
  SET_LEX_ADDR_FX,
  SET_LIST_ELEMENT_VALUE_FIRST_FX,
  SHADOW_STACK_BOTTOM,
  SHADOW_STACK_PTR,
  SHADOW_STACK_RESERVED_SIZE,
  SHADOW_STACK_TAG,
  SHADOW_STACK_TOP,
  SILENT_PUSH_SHADOW_STACK_FX,
  TO_SPACE_END_PTR,
  TO_SPACE_START_PTR,
} from "./runtime";
import {
  SESSION_GLOBAL_SLOTS,
  SESSION_STRING_REGION_SIZE,
  type WasmExports,
  type WasmSessionBuildState,
} from "./types";

const FOR_END_PREFIX = "_for_end_";
const FOR_STEP_PREFIX = "_for_step_";
const FOR_ITER_PREFIX = "_for_iter_";

type Binding = { name: string; tag: "local" | "nonlocal" };

interface BuilderVisitor<S, E> extends StmtNS.Visitor<S>, ExprNS.Visitor<E> {
  visit(stmt: StmtNS.Stmt): S;
  visit(stmt: ExprNS.Expr): E;
  visit(stmt: StmtNS.Stmt | ExprNS.Expr): S | E;
}

/** The line of the student's code that a line of the compiled script is, if it is one. */
export type UserLine = (scriptLine: number) => number | undefined;

// Takes the line that was running before a call, under the call's two results, and puts it back.
const RESTORE_LINE_FX_NAME = "$_restore_line";
const RESTORE_LINE_FX = wasm
  .func(RESTORE_LINE_FX_NAME)
  .params({ $line: i32, $tag: i32, $value: i64 })
  .results(i32, i64)
  .body(global.set(CURR_LINE, local.get("$line")), local.get("$tag"), local.get("$value"));

export class BuilderGenerator implements BuilderVisitor<WasmInstruction, WasmNumeric> {
  private static readonly encoder = new TextEncoder();
  private static utf8ByteLength(str: string): number {
    return BuilderGenerator.encoder.encode(str).length;
  }

  private static toWasmDataString(str: string): string {
    const bytes = BuilderGenerator.encoder.encode(str);
    return Array.from(bytes, byte => {
      const isPrintableAscii = byte >= 0x20 && byte <= 0x7e;
      const escapeInWat = ["\\", '"', "'", "\n", "\r", "\t"];
      const isSafeInWatString = !escapeInWat.includes(String.fromCharCode(byte));

      if (isPrintableAscii && isSafeInWatString) return String.fromCharCode(byte);

      return `\\${byte.toString(16).padStart(2, "0")}`;
    }).join("");
  }

  private strings: string[] = [];
  private builtIns: WasmCall[];
  private interactiveMode = false;
  private pageCount: number;
  private chapter: number;

  private environment: Binding[][] = [[]];
  private globalDeclarations: Set<string>[] = [new Set()];
  private userFunctions: WasmInstruction[][] = [];
  private forDepth = 0;
  private readonly userLine: UserLine;
  // The line of the statement being compiled; undefined in the prelude, which keeps the line
  // of the call that led into it.
  private currentLine?: number;

  private setLine(line: number): WasmInstruction {
    return global.set(CURR_LINE, i32.const(line));
  }

  // The code of `statement`, preceded by the setting of its line.
  private compileAtLine(
    statement: StmtNS.Stmt,
    compile: () => WasmInstruction = () => this.visit(statement),
  ): WasmInstruction[] {
    const outer = this.currentLine;
    this.currentLine = this.userLine(statement.startToken.line);
    const code = compile();
    const compiled =
      this.currentLine === undefined ? [code] : [this.setLine(this.currentLine), code];
    this.currentLine = outer;
    return compiled;
  }

  private compileStatements(statements: StmtNS.Stmt[]): WasmInstruction[] {
    return statements.flatMap(statement => this.compileAtLine(statement));
  }
  /** Bound name (alias if given) -> index into the module-binding table the
   * modules.get/modules.call host imports resolve against — the order the
   * evaluator collected the chunk's `from X import ...` bindings in (see
   * moduleInterop.ts's PreparedModuleBindings and PyWasmEvaluator's
   * loadImports). Empty when the caller supplied no bindings, in which case
   * any FromImport statement is a compile error (e.g. the CLI runner). */
  private moduleBindingIndices: Map<string, number>;
  /** Total byte length of the data-section strings — the boundary below
   * which a STRING payload pointer has no GC object header (same select
   * LOG_FX does against the DATA_END global). Set during visitFileInputStmt;
   * exposed so the modules.call host import can read string arguments (see
   * getDataEnd/moduleInterop.ts's readWasmValue). */
  private dataEnd = 0;
  private readonly session?: WasmSessionBuildState;
  private readonly initialStringCount: number;

  getDataEnd(): number {
    return this.dataEnd;
  }

  /** How `print` shows each function this chunk makes, by tag. */
  private readonly functionLabels = new Map<number, string>();

  getFunctionLabels(): [number, string][] {
    return [...this.functionLabels];
  }

  private tagBase(): number {
    return this.session?.tagBase ?? 0;
  }

  private nextTag(): number {
    return this.tagBase() + this.userFunctions.length;
  }

  /** The state the next chunk of a session starts from. */
  getSessionState(): WasmSessionBuildState {
    return {
      first: false,
      tagBase: this.nextTag(),
      globalNames: this.environment[0].map(b => b.name),
      strings: [...this.strings],
    };
  }

  private getLexAddress(name: string): [number, number] {
    for (let i = this.environment.length - 1; i >= 0; i--) {
      if (this.globalDeclarations[i].has(name)) {
        const index = this.environment[0].findIndex(b => b.name === name);
        return [this.environment.length - 1, index];
      }
      const curr = this.environment[i];
      const index = curr.findIndex(b => b.name === name);

      if (index === -1) continue;

      if (curr[index].tag === "nonlocal") {
        // Mirrors CSE's FreeVariableUnboundError (src/errors/errors.ts): a
        // `nonlocal`-declared name read before its owning enclosing scope
        // has assigned it a value.
        throw new Error(
          `NameError: cannot access free variable '${curr[index].name}' where it is not associated with a value in enclosing scope`,
        );
      }

      return [this.environment.length - 1 - i, index];
    }
    // Mirrors CSE's NameError (src/errors/errors.ts).
    throw new Error(`NameError: name '${name}' is not defined`);
  }

  private collectGlobalDeclarations(statements: StmtNS.Stmt[], nested = false): Set<string> {
    const names = new Set<string>();
    const scan = (statements: StmtNS.Stmt[]) => {
      for (const stmt of statements) {
        if (stmt instanceof StmtNS.Global) {
          stmt.names.forEach(name => names.add(name.lexeme));
        } else if (stmt instanceof StmtNS.FunctionDef) {
          if (nested) scan(stmt.body);
        } else if (stmt instanceof StmtNS.If) {
          scan(stmt.body);
          if (stmt.elseBlock) scan(stmt.elseBlock);
        } else if (stmt instanceof StmtNS.While || stmt instanceof StmtNS.For) {
          scan(stmt.body);
        }
      }
    };
    scan(statements);
    return names;
  }

  private collectDeclarations(
    statements: StmtNS.Stmt[],
    parameters?: StmtNS.FunctionDef["parameters"],
  ): Binding[] {
    const findLexemes = (stmts: StmtNS.Stmt[], forDepth: number): string[] => {
      const found: string[] = [];
      for (const stmt of stmts) {
        if (stmt instanceof StmtNS.FunctionDef) {
          // base case: function declaration
          found.push(stmt.name.lexeme);
        } else if (stmt instanceof StmtNS.Assign && stmt.target instanceof ExprNS.Variable) {
          // base case: variable declaration in assignment statement
          found.push(stmt.target.name.lexeme);
        } else if (stmt instanceof StmtNS.FromImport) {
          // base case: `from X import a, b as c` binds a and c
          found.push(...stmt.names.map(spec => (spec.alias ?? spec.name).lexeme));
        } else if (stmt instanceof StmtNS.If) {
          // recursively search if and else block
          found.push(...findLexemes(stmt.body, forDepth));
          if (stmt.elseBlock) {
            found.push(...findLexemes(stmt.elseBlock, forDepth));
          }
        } else if (stmt instanceof StmtNS.While) {
          // recursively search loop body
          found.push(...findLexemes(stmt.body, forDepth));
        } else if (stmt instanceof StmtNS.For) {
          // add _end, _step variables for range() to avoid evaluating args multiple times
          found.push(`${FOR_END_PREFIX}${forDepth}`);
          found.push(`${FOR_STEP_PREFIX}${forDepth}`);
          // add _iter variable to prevent mutation to loop variable affecting iteration
          found.push(`${FOR_ITER_PREFIX}${forDepth}`);
          // for loop target is also a declaration
          found.push(stmt.target.lexeme);
          found.push(...findLexemes(stmt.body, forDepth + 1));
        }
      }
      return found;
    };

    const globals = this.collectGlobalDeclarations(statements);
    const bindings: Binding[] = findLexemes(statements, 0)
      .filter(lexeme => !globals.has(lexeme))
      .map(lexeme => ({ name: lexeme, tag: "local" }));

    statements
      .filter(s => s instanceof StmtNS.NonLocal)
      .flatMap(s => s.names.map(n => n.lexeme))
      .forEach(l => {
        // cannot declare parameter name as nonlocal
        if (parameters && parameters.map(p => p.lexeme).includes(l)) {
          throw new Error(`${l} is a parameter and cannot be declared nonlocal!`);
        }

        // nonlocal declaration must exist in a nonlocal scope
        if (!this.environment.find((frame, i) => i !== 0 && frame.find(({ name }) => name === l))) {
          throw new Error(`No binding for nonlocal ${l} found!`);
        }

        // tag this binding as nonlocal so if it's accessed before its nonlocal statement, error
        bindings.forEach(binding => {
          if (binding.name === l) binding.tag = "nonlocal";
        });
      });

    return [
      ...(parameters?.map(p => ({ name: p.lexeme, tag: "local" as const })) ?? []),
      ...bindings,
    ];
  }

  constructor(
    initialStrings: string[],
    builtInFunctions: LibFuncType[],
    interactiveMode: boolean,
    pageCount: number,
    chapter: number,
    moduleBindings: string[] = [],
    session?: WasmSessionBuildState,
    userLine: UserLine = line => line,
  ) {
    this.userLine = userLine;
    this.session = session;
    this.strings = session ? [...session.strings] : initialStrings;
    this.initialStringCount = session && !session.first ? this.strings.length : 0;
    if (session && !session.first) {
      this.environment[0] = session.globalNames.map(name => ({ name, tag: "local" as const }));
    }
    this.pageCount = pageCount;
    this.chapter = chapter;
    this.moduleBindingIndices = new Map(moduleBindings.map((name, i) => [name, i]));

    this.builtIns = builtInFunctions.map(({ name, arity, body, isVoid, hasVarArgs }) => {
      const slot = this.environment[0].length;
      this.environment[0].push({ name, tag: "local" });
      const tag = this.nextTag();
      this.functionLabels.set(tag, `<built-in function ${name}>`);
      const newBody = [
        ...body,
        wasm.return(...(isVoid ? RETURN_VOID_SUFFIX : RETURN_NONVOID_SUFFIX)),
      ];
      this.userFunctions.push(newBody);

      return wasm
        .call(SET_LEX_ADDR_FX)
        .args(
          i32.const(0),
          i32.const(slot),
          wasm
            .call(MAKE_CLOSURE_FX)
            .args(
              i32.const(hasVarArgs ? 1 : 0),
              i32.const(tag),
              i32.const(arity),
              i32.const(arity + (hasVarArgs ? 1 : 0)),
              global.get(CURR_ENV),
            ),
        );
    });
    this.interactiveMode = interactiveMode;
  }

  visit(stmt: StmtNS.Stmt): WasmInstruction;
  visit(stmt: ExprNS.Expr): WasmNumeric;
  visit(stmt: StmtNS.Stmt | ExprNS.Expr): WasmInstruction | WasmNumeric {
    return stmt.accept(this);
  }

  visitFileInputStmt(stmt: StmtNS.FileInput): WasmInstruction {
    const declarations = this.collectDeclarations(stmt.statements);
    const declared = new Set(declarations.map(binding => binding.name));
    // Nested functions can introduce module bindings before the global frame is allocated.
    for (const name of this.collectGlobalDeclarations(stmt.statements, true)) {
      if (!declared.has(name)) declarations.push({ name, tag: "local" });
    }
    if (this.session) {
      const known = new Set(this.environment[0].map(b => b.name));
      for (const binding of declarations) {
        if (known.has(binding.name)) continue;
        known.add(binding.name);
        this.environment[0].push(binding);
      }
      if (this.environment[0].length > SESSION_GLOBAL_SLOTS) {
        throw new Error(`Too many global names (the limit is ${SESSION_GLOBAL_SLOTS})`);
      }
    } else {
      this.environment[0].push(...declarations);
    }

    // In interactive mode, handle the last expression specially,
    // since we want to return its value instead of None
    const lastStmt = stmt.statements.at(-1);
    const hasLastExprForReturn = this.interactiveMode && lastStmt instanceof StmtNS.SimpleExpr;
    const body = hasLastExprForReturn
      ? [
          ...this.compileStatements(stmt.statements.slice(0, -1)),
          ...this.compileAtLine(lastStmt, () =>
            wasm.call(GET_LAST_EXPR_RESULT_FX).args(this.visit(lastStmt.expression)),
          ),
        ]
      : [...this.compileStatements(stmt.statements), wasm.call(MAKE_NONE_FX)];

    // collect all strings
    const strings: WasmData[] = [];
    let heapPointer = 0;

    this.strings.forEach((str, i) => {
      if (i >= this.initialStringCount) {
        strings.push(wasm.data(i32.const(heapPointer), BuilderGenerator.toWasmDataString(str)));
      }
      heapPointer += BuilderGenerator.utf8ByteLength(str);
    });
    if (this.session) {
      if (heapPointer > SESSION_STRING_REGION_SIZE) {
        throw new Error("Too many string literals in this session");
      }
      heapPointer = SESSION_STRING_REGION_SIZE;
    }
    this.dataEnd = heapPointer;

    // exported functions for parse
    const exports: { [key in keyof WasmExports]: WasmExport } = {
      main: wasm.export("main").func("$main"),
      apply: wasm.export("apply").func(APPLY_FX_NAME),
      collect: wasm.export("collect").func(COLLECT_FX.name),
      log: wasm.export("log").func(LOG_FX.name),
      makeInt: wasm.export("makeInt").func(MAKE_INT_FX.name),
      makeFloat: wasm.export("makeFloat").func(MAKE_FLOAT_FX.name),
      makeBool: wasm.export("makeBool").func(MAKE_BOOL_FX.name),
      makeString: wasm.export("makeString").func(MAKE_STRING_FX.name),
      makePair: wasm.export("makePair").func(MAKE_PAIR_FX.name),
      makeNone: wasm.export("makeNone").func(MAKE_NONE_FX.name),
      makeComplex: wasm.export("makeComplex").func(MAKE_COMPLEX_FX.name),
      malloc: wasm.export("malloc").func(MALLOC_FX.name),
      makeList: wasm.export("makeList").func(MAKE_LIST_FX.name),
      peekShadowStack: wasm.export("peekShadowStack").func(PEEK_SHADOW_STACK_FX.name),
      compare: wasm.export("compare").func(COMPARISON_OP_FX.name),
      getListElement: wasm.export("getListElement").func(DEBUG_GET_LIST_ELEMENT_FX.name),
      applyClosureBegin: wasm.export("applyClosureBegin").func(APPLY_HOST_CLOSURE_BEGIN_FX.name),
      applyClosureSetArg: wasm
        .export("applyClosureSetArg")
        .func(APPLY_HOST_CLOSURE_SET_ARG_FX.name),
      applyClosureFinish: wasm.export("applyClosureFinish").func(APPLY_HOST_CLOSURE_FINISH_FX.name),
    };

    const memoryEndPointer = this.pageCount * 64 * 1024;
    const semispaceEndPointer = memoryEndPointer - SHADOW_STACK_RESERVED_SIZE;
    const fromSpaceEndPointer = Math.floor(semispaceEndPointer / 2);

    return wasm
      .module()
      .imports(
        wasm.import("js", "memory").memory(this.pageCount),
        ...importedLogs,
        wasm
          .import("metacircular", "tokenize")
          .func("$_host_tokenize")
          .params(i32, i32)
          .results(i32, i64),
        wasm
          .import("metacircular", "parse")
          .func("$_host_parse")
          .params(i32, i32)
          .results(i32, i64),
        wasm
          .import("arith", "ext")
          .func("$_host_arith_ext")
          .params(i32, i32, i64, i32, i64)
          .results(i32, i64),
        wasm
          .import("compare", "ext")
          .func("$_host_compare_ext")
          .params(i32, i32, i64, i32, i64)
          .results(i32),
        wasm
          .import("bigint", "literal")
          .func("$_host_bigint_literal")
          .params(i32, i32)
          .results(i32, i64),
        wasm
          .import("builtin", "call")
          .func("$_host_builtin_call")
          .params(i32, i32, i64, i32, i64, i32, i64)
          .results(i32, i64),
        // input(): async on the JS side (it waits for the frontend), so only callable under
        // JSPI, like modules.call below.
        wasm.import("io", "input").func("$_host_input").params(i32, i64).results(i32, i64),
        wasm.import("io", "print").func("$_host_print").params(i32, i64),
        wasm.import("equality", "lists").func("$_host_list_eq").params(i64, i64).results(i32),
        wasm.import("stringify", "to_str").func("$_host_to_str").params(i32, i64).results(i32, i64),
        wasm
          .import("stringify", "to_repr")
          .func("$_host_to_repr")
          .params(i32, i64)
          .results(i32, i64),
        // Imported-module support (see moduleInterop.ts): `get` materialises
        // a pre-loaded imported value (sync); `call` runs an imported module
        // function (async on the JS side — only callable under JSPI, see
        // index.ts). Declared unconditionally, like every other host import,
        // so the import object shape is uniform; chunks without imports
        // never execute them.
        wasm.import("modules", "get").func("$_host_module_get").params(i32).results(i32, i64),
        wasm
          .import("modules", "call")
          .func("$_host_module_call")
          .params(i32, i32, i32, i32, i32)
          .results(i32, i64),
      )
      .globals(
        wasm.global(DATA_END, i32).init(i32.const(heapPointer)),
        wasm.global(HEAP_PTR, mut.i32).init(i32.const(heapPointer)),
        wasm.global(FROM_SPACE_START_PTR, mut.i32).init(i32.const(heapPointer)),
        wasm.global(FROM_SPACE_END_PTR, mut.i32).init(i32.const(fromSpaceEndPointer)),
        wasm.global(TO_SPACE_START_PTR, mut.i32).init(i32.const(fromSpaceEndPointer)),
        wasm.global(TO_SPACE_END_PTR, mut.i32).init(i32.const(semispaceEndPointer)),
        wasm.global(SHADOW_STACK_BOTTOM, i32).init(i32.const(semispaceEndPointer)),
        wasm.global(SHADOW_STACK_TOP, i32).init(i32.const(memoryEndPointer)),
        wasm.global(SHADOW_STACK_PTR, mut.i32).init(i32.const(memoryEndPointer)),
        wasm.global(CURR_ENV, mut.i32).init(i32.const(0)),
        wasm.global(CURR_LINE, mut.i32).init(i32.const(0)),
        wasm.global(CHAPTER, i32).init(i32.const(this.chapter)),
      )
      .datas(...strings)
      .funcs(
        ...nativeFunctions,
        RESTORE_LINE_FX,
        applyFuncFactory(this.userFunctions, this.session && { tagBase: this.session.tagBase }),

        wasm
          .func("$main")
          .results(i32, i64)
          .body(
            ...(this.session && !this.session.first
              ? []
              : [
                  global.set(
                    CURR_ENV,
                    wasm
                      .call(ALLOC_ENV_FX)
                      .args(
                        i32.const(this.session ? SESSION_GLOBAL_SLOTS : this.environment[0].length),
                      ),
                  ),
                ]),

            // declare built-in constants/functions in the global environment before user code
            ...this.builtIns,

            ...body,
          ),
      )
      .exports(...Object.values(exports))
      .build();
  }

  visitSimpleExprStmt(stmt: StmtNS.SimpleExpr): WasmInstruction {
    // Regardless of mode, drop value and check at runtime if tag is gcable
    // If gcable, discard the shadow stack

    const expr = this.visit(stmt.expression);
    return wasm
      .if(wasm.call(IS_TAG_GCABLE).args(wasm.raw`${expr} (drop)`))
      .then(wasm.call(DISCARD_SHADOW_STACK_FX));
  }

  visitGroupingExpr(expr: ExprNS.Grouping): WasmNumeric {
    return this.visit(expr.expression);
  }

  visitBinaryExpr(expr: ExprNS.Binary): WasmNumeric {
    const left = this.visit(expr.left);
    const right = this.visit(expr.right);

    const type = expr.operator.type;
    let opTag: number;
    if (type === TokenType.PLUS) opTag = ARITHMETIC_OP_TAG.ADD;
    else if (type === TokenType.MINUS) opTag = ARITHMETIC_OP_TAG.SUB;
    else if (type === TokenType.STAR) opTag = ARITHMETIC_OP_TAG.MUL;
    else if (type === TokenType.SLASH) opTag = ARITHMETIC_OP_TAG.DIV;
    else if (type === TokenType.DOUBLESLASH) opTag = ARITHMETIC_OP_TAG.FLOORDIV;
    else if (type === TokenType.PERCENT) opTag = ARITHMETIC_OP_TAG.MOD;
    else if (type === TokenType.DOUBLESTAR) opTag = ARITHMETIC_OP_TAG.POW;
    else throw new Error(`Unsupported binary operator: ${type}`);

    return wasm.call(ARITHMETIC_OP_FX).args(left, right, i32.const(opTag));
  }

  visitCompareExpr(expr: ExprNS.Compare): WasmNumeric {
    const left = this.visit(expr.left);
    const right = this.visit(expr.right);

    const type = expr.operator.type;
    let opTag: number;
    if (type === TokenType.DOUBLEEQUAL) opTag = COMPARISON_OP_TAG.EQ;
    else if (type === TokenType.NOTEQUAL) opTag = COMPARISON_OP_TAG.NEQ;
    else if (type === TokenType.LESS) opTag = COMPARISON_OP_TAG.LT;
    else if (type === TokenType.LESSEQUAL) opTag = COMPARISON_OP_TAG.LTE;
    else if (type === TokenType.GREATER) opTag = COMPARISON_OP_TAG.GT;
    else if (type === TokenType.GREATEREQUAL) opTag = COMPARISON_OP_TAG.GTE;
    else if (type === TokenType.IS) opTag = COMPARISON_OP_TAG.IS;
    else if (type === TokenType.ISNOT) opTag = COMPARISON_OP_TAG.ISNOT;
    else throw new Error(`Unsupported comparison operator: ${type}`);

    return wasm.call(COMPARISON_OP_FX).args(left, right, i32.const(opTag));
  }

  visitUnaryExpr(expr: ExprNS.Unary): WasmNumeric {
    const right = this.visit(expr.right);

    const type = expr.operator.type;
    if (type === TokenType.MINUS) return wasm.call(NEG_FX).args(right);
    else if (type === TokenType.NOT)
      return wasm.call(BOOL_NOT_FX).args(wasm.call(CHECK_BOOL_FX).args(right));
    else throw new Error(`Unsupported unary operator: ${type}`);
  }

  visitBoolOpExpr(expr: ExprNS.BoolOp): WasmNumeric {
    // `and`/`or`'s *left* operand must be an actual bool (see
    // docs/specs/python_typing_back.tex: `bool, any -> any`) -- only the
    // right operand's short-circuit test is general BOOLISE_FX truthiness.
    const left = wasm.call(CHECK_BOOL_FX).args(this.visit(expr.left));
    const right = this.visit(expr.right);

    const type = expr.operator.type;

    // not a wasm function as it needs to short-circuit
    if (type === TokenType.AND) {
      // if x is false, then x else y
      return wasm
        .if(i64.eqz(wasm.call(BOOLISE_FX).args(left)))
        .results(i32, i64)
        .then(left)
        .else(right) as unknown as WasmNumeric; // these WILL return WasmNumeric
    } else if (type === TokenType.OR) {
      // if x is false, then y else x
      return wasm
        .if(i64.eqz(wasm.call(BOOLISE_FX).args(left)))
        .results(i32, i64)
        .then(right)
        .else(left) as unknown as WasmNumeric;
    } else throw new Error(`Unsupported boolean binary operator: ${type}`);
  }

  // Spec-wise this condition requires a genuine bool, like `and`/`or`'s left operand
  // (docs/specs/python_typing_back.tex) — same CHECK_BOOL_FX-then-BOOLISE_FX composition
  // visitBoolOpExpr uses above (py-slang#437, fixed alongside visitIfStmt below).
  visitTernaryExpr(expr: ExprNS.Ternary): WasmNumeric {
    const consequent = this.visit(expr.consequent);
    const alternative = this.visit(expr.alternative);

    const predicate = wasm.call(CHECK_BOOL_FX).args(this.visit(expr.predicate));

    return wasm
      .if(i32.wrap_i64(wasm.call(BOOLISE_FX).args(predicate)))
      .results(i32, i64)
      .then(consequent)
      .else(alternative) as unknown as WasmNumeric;
  }

  visitNoneExpr(_expr: ExprNS.None): WasmNumeric {
    return wasm.call(MAKE_NONE_FX);
  }

  visitBigIntLiteralExpr(expr: ExprNS.BigIntLiteral): WasmNumeric {
    const value = BigInt(expr.value);
    if (!fitsInt64(value)) {
      // The digits go to the data segment, like a string literal, and the host makes the int.
      const digits = value.toString();
      const call = wasm
        .call("$_host_bigint_literal")
        .args(
          i32.const(this.strings.reduce((acc, s) => acc + BuilderGenerator.utf8ByteLength(s), 0)),
          i32.const(BuilderGenerator.utf8ByteLength(digits)),
        );
      this.strings.push(digits);
      return call;
    }

    return wasm.call(MAKE_INT_FX).args(i64.const(value));
  }

  visitLiteralExpr(expr: ExprNS.Literal): WasmNumeric {
    if (typeof expr.value === "number") return wasm.call(MAKE_FLOAT_FX).args(f64.const(expr.value));
    else if (typeof expr.value === "boolean")
      return wasm.call(MAKE_BOOL_FX).args(i32.const(expr.value ? 1 : 0));
    else if (typeof expr.value === "string") {
      const toReturn = wasm
        .call(MAKE_STRING_FX)
        .args(
          i32.const(this.strings.reduce((acc, s) => acc + BuilderGenerator.utf8ByteLength(s), 0)),
          i32.const(BuilderGenerator.utf8ByteLength(expr.value)),
        );
      this.strings.push(expr.value);
      return toReturn;
    } else {
      throw new Error(`Unsupported literal type: ${typeof expr.value}`);
    }
  }

  visitComplexExpr(expr: ExprNS.Complex): WasmNumeric {
    return wasm.call(MAKE_COMPLEX_FX).args(f64.const(expr.value.real), f64.const(expr.value.imag));
  }

  visitAssignStmt(stmt: StmtNS.Assign): WasmInstruction {
    const target = stmt.target;
    if (target instanceof ExprNS.Variable) {
      const [depth, index] = this.getLexAddress(target.name.lexeme);
      const expression = this.visit(stmt.value);

      return wasm.call(SET_LEX_ADDR_FX).args(i32.const(depth), i32.const(index), expression);
    } else if (target instanceof ExprNS.Subscript) {
      // Python evaluates the right-hand side before the object and the index.
      const expression = this.visit(stmt.value);
      const value = this.visit(target.value);
      const index = this.visit(target.index);

      return wasm.call(SET_LIST_ELEMENT_VALUE_FIRST_FX).args(expression, value, index);
    }
    throw new Error("Invalid assignment target");
  }

  visitVariableExpr(expr: ExprNS.Variable): WasmNumeric {
    const [depth, index] = this.getLexAddress(expr.name.lexeme);
    return wasm.call(GET_LEX_ADDR_FX).args(i32.const(depth), i32.const(index));
  }

  visitFunctionDefStmt(stmt: StmtNS.FunctionDef): WasmInstruction {
    const [depth, index] = this.getLexAddress(stmt.name.lexeme);
    const arity = stmt.parameters.filter(p => !p.isStarred).length;
    const tag = this.nextTag();
    let hasStarred = false;
    this.userFunctions.push([]); // placeholder

    if (stmt.parameters.some(p => p.isStarred)) {
      if (stmt.parameters.filter(p => p.isStarred).length > 1) {
        throw new Error("Only one starred parameter is allowed");
      }
      if (stmt.parameters.findIndex(p => p.isStarred) !== stmt.parameters.length - 1) {
        throw new Error("Starred parameter must be the last parameter");
      }

      hasStarred = true;
    }

    const newFrame = this.collectDeclarations(stmt.body, stmt.parameters);
    const { lexeme: name, line: nameLine } = stmt.name;
    // A line that is not the user's is the prelude's.
    const isBuiltin = PRELUDE_BUILTINS.has(name) && this.userLine(nameLine) === undefined;
    this.functionLabels.set(tag, `<${isBuiltin ? "built-in " : ""}function ${name}>`);

    if (tag >= 1 << 15) throw new Error("Tag cannot be above 15-bit integer limit");
    if (arity >= 1 << 8) throw new Error("Arity cannot be above 8-bit integer limit");
    if (newFrame.length > 1 << 8)
      throw new Error("Environment length cannot be above 8-bit integer limit");

    this.environment.push(newFrame);
    this.globalDeclarations.push(this.collectGlobalDeclarations(stmt.body));
    const body = this.compileStatements(stmt.body);
    this.globalDeclarations.pop();
    this.environment.pop();

    this.userFunctions[tag - this.tagBase()] = body;

    return wasm
      .call(SET_LEX_ADDR_FX)
      .args(
        i32.const(depth),
        i32.const(index),
        wasm
          .call(MAKE_CLOSURE_FX)
          .args(
            i32.const(hasStarred ? 1 : 0),
            i32.const(tag),
            i32.const(arity),
            i32.const(newFrame.length),
            global.get(CURR_ENV),
          ),
      );
  }

  visitLambdaExpr(expr: ExprNS.Lambda): WasmNumeric {
    const arity = expr.parameters.filter(p => !p.isStarred).length;
    const tag = this.nextTag();
    let hasStarred = false;
    this.userFunctions.push([]); // placeholder

    if (expr.parameters.some(p => p.isStarred)) {
      if (expr.parameters.filter(p => p.isStarred).length > 1) {
        throw new Error("Only one starred parameter is allowed");
      }
      if (expr.parameters.findIndex(p => p.isStarred) !== expr.parameters.length - 1) {
        throw new Error("Starred parameter must be the last parameter");
      }

      hasStarred = true;
    }

    // no statements allowed in lambdas, so there won't be any new local declarations
    // other than parameters
    const newFrame = this.collectDeclarations([], expr.parameters);
    this.functionLabels.set(tag, "<function (anonymous)>");

    if (tag >= 1 << 15) throw new Error("Tag cannot be above 15-bit integer limit");
    if (arity >= 1 << 8) throw new Error("Arity cannot be above 8-bit integer limit");
    if (newFrame.length > 1 << 8)
      throw new Error("Environment length cannot be above 8-bit integer limit");

    this.environment.push(newFrame);
    this.globalDeclarations.push(new Set());
    const outer = this.currentLine;
    const line = (this.currentLine = this.userLine(expr.startToken.line));
    const body = this.visit(expr.body);
    this.currentLine = outer;
    this.globalDeclarations.pop();
    this.environment.pop();

    const returned = wasm.return(body, ...RETURN_NONVOID_SUFFIX);
    this.userFunctions[tag - this.tagBase()] =
      line === undefined ? [returned] : [this.setLine(line), returned];

    return wasm
      .call(MAKE_CLOSURE_FX)
      .args(
        i32.const(hasStarred ? 1 : 0),
        i32.const(tag),
        i32.const(arity),
        i32.const(newFrame.length),
        global.get(CURR_ENV),
      );
  }

  visitCallExpr(expr: ExprNS.Call): WasmNumeric {
    const callee = this.visit(expr.callee);
    const args = expr.args.map(arg => ({
      arg: this.visit(arg),
      isStarred: arg instanceof ExprNS.Starred,
    }));

    // push the return address onto the shadow stack first (for APPLY later).

    // we call PRE_APPLY next, which verifies the callee is a closure and arity matches
    // AND creates a new environment for the function call the size of the function call
    // argument length. it returns the pointer to this env, which we push onto the
    // shadow stack.

    // we manually set the arguments in the new environment using SET_CONTIGUOUS_BLOCK_FX
    // which reads the pointer to the new env from the shadow stack.

    // APPLY takes in the argument length. it reads the (3) call-state shadow stack values
    // directly. it also sets CURR_ENV, only after all arguments have been set to prevent
    // overlapping environments in nested function calls

    // if has varargs, the list elements are set directly after the last parameter
    // so we need to, in the APPLY_FX:
    // 1. set HEAP_PTR to the end of the varargs list,
    // 2. shift all the list elements over by 1 to make space for the varargs list
    // 3. make the list variable

    const call = wasm.call(APPLY_FX_NAME).args(
      wasm
        .call(SILENT_PUSH_SHADOW_STACK_FX) // (1) PUSH return address
        .args(i32.const(SHADOW_STACK_TAG.CALL_RETURN_ADDR), i64.extend_i32_u(global.get(CURR_ENV))),

      wasm.call(SILENT_PUSH_SHADOW_STACK_FX).args(
        i32.const(SHADOW_STACK_TAG.CALL_NEW_ENV), // (3) PUSH packed call env state: upper 32 = env pointer
        i64.shl(
          i64.extend_i32_u(
            wasm.call(PRE_APPLY_FX).args(
              callee, // (2) callee is already PUSHED at this point
              i32.const(args.length),
            ),
          ),
          i64.const(32),
        ),
      ),

      ...args.map((element, i) =>
        wasm
          .call(SET_CONTIGUOUS_BLOCK_FX)
          .args(
            i32.const(i),
            element.arg,
            i32.const(ENV_HEAD_SIZE),
            i32.const(element.isStarred ? 1 : 0),
          ),
      ),

      /* ! */ i32.const(args.length), // the only actual argument to APPLY, the rest are set up on the shadow stack
      i32.const(expr.startToken.indexInSource),
      i32.const(expr.endToken.indexInSource + expr.endToken.lexeme.length),
    );
    // The callee leaves its own line behind. Predefined code has no line of its own, so it puts
    // back the one that was running, which goes on the stack under the call's two results. The
    // builder's types express neither two results as a value nor one as two arguments.
    if (this.currentLine === undefined) {
      return wasm.call(RESTORE_LINE_FX_NAME).args(global.get(CURR_LINE), call);
    }
    return wasm
      .block()
      .results(i32, i64)
      .body(call, this.setLine(this.currentLine)) as unknown as WasmNumeric;
  }

  visitTupleExpr(_expr: ExprNS.Tuple): WasmNumeric {
    throw new Error("Tuples are not supported");
  }

  visitDictExpr(_expr: ExprNS.Dict): WasmNumeric {
    throw new Error("Dictionaries are not supported");
  }

  visitKeywordExpr(_expr: ExprNS.Keyword): WasmNumeric {
    throw new Error("Keyword arguments are not supported");
  }

  visitStarredExpr(expr: ExprNS.Starred): WasmNumeric {
    return this.visit(expr.value);
  }

  visitReturnStmt(stmt: StmtNS.Return): WasmInstruction {
    const value = stmt.value;

    return wasm.return(
      value ? this.visit(value) : wasm.call(MAKE_NONE_FX),
      ...RETURN_NONVOID_SUFFIX,
    );
  }

  visitNonLocalStmt(stmt: StmtNS.NonLocal): WasmInstruction {
    // because of this.collectDeclarations, this nonlocal declaration
    // is guaranteed to have a nonlocal (and not global) binding.

    // because of this.getLexAddress, it's also guaranteed to not have been
    // used illegally before this statement.

    // all that's left to do is remove the binding from the compile time environment
    // from here onwards (from the local frame).

    // if it doesn't exist in the local frame, do nothing as the statement has
    // no effect

    const currFrame = this.environment.at(-1);
    for (const name of stmt.names) {
      const bindingIndex = currFrame?.findIndex(binding => binding.name === name.lexeme);
      if (bindingIndex != null && bindingIndex !== -1) {
        currFrame?.splice(bindingIndex, 1);
      }
    }

    return wasm.nop();
  }

  // Spec-wise this condition requires a genuine bool, like `and`/`or`'s left operand
  // (docs/specs/python_typing_back.tex) — py2js and the stepper were already tightened to that
  // stricter reading (py-slang#439); this brings WASM to parity (py-slang#437). `while`'s
  // identical condition (visitWhileStmt below) is a deliberately separate, still-open gap —
  // out of scope for #437, matching the companion py2js/stepper fix's own scoping.
  visitIfStmt(stmt: StmtNS.If): WasmInstruction {
    const condition = wasm.call(CHECK_BOOL_FX).args(this.visit(stmt.condition));
    const body = this.compileStatements(stmt.body);
    const elseBody = stmt.elseBlock && this.compileStatements(stmt.elseBlock);

    return elseBody
      ? wasm
          .if(i32.wrap_i64(wasm.call(BOOLISE_FX).args(condition)))
          .then(...body)
          .else(...elseBody)
      : wasm.if(i32.wrap_i64(wasm.call(BOOLISE_FX).args(condition))).then(...body);
  }

  visitPassStmt(_stmt: StmtNS.Pass): WasmInstruction {
    return wasm.nop();
  }

  visitWhileStmt(stmt: StmtNS.While): WasmInstruction {
    const condition = this.visit(stmt.condition);
    const line = this.currentLine;
    const body = this.compileStatements(stmt.body);

    return wasm.block("$exit").body(
      wasm.loop().body(
        // The body moves the line, and the condition runs again after it.
        ...(line === undefined ? [] : [this.setLine(line)]),
        wasm
          .if(i32.wrap_i64(wasm.call(BOOLISE_FX).args(condition)))
          .then(wasm.block("$continue").body(...body), wasm.br(1)), // 1 to jump to the beginning of the loop
      ),
    );
  }

  visitForStmt(stmt: StmtNS.For): WasmRaw {
    if (
      !(stmt.iter instanceof ExprNS.Call) ||
      !(stmt.iter.callee instanceof ExprNS.Variable) ||
      stmt.iter.callee.name.lexeme !== "range"
    ) {
      throw new Error("Only range() is supported in for loops");
    } else if (stmt.iter.args.length === 0) {
      throw new Error("range() requires at least one argument");
    } else if (stmt.iter.args.length > 3) {
      throw new Error("range() accepts at most 3 arguments");
    }

    this.forDepth += 1;
    const body = this.compileStatements(stmt.body);
    this.forDepth -= 1;

    const targetLex = this.getLexAddress(stmt.target.lexeme).map(n => i32.const(n));
    const iterLex = this.getLexAddress(`${FOR_ITER_PREFIX}${this.forDepth}`).map(n => i32.const(n));
    const endLex = this.getLexAddress(`${FOR_END_PREFIX}${this.forDepth}`).map(n => i32.const(n));
    const stepLex = this.getLexAddress(`${FOR_STEP_PREFIX}${this.forDepth}`).map(n => i32.const(n));

    const setIter = wasm
      .call(SET_LEX_ADDR_FX)
      .args(...targetLex, wasm.call(GET_LEX_ADDR_FX).args(...iterLex));
    const loopCondition = (comparison: WasmNumeric) =>
      i32.wrap_i64(
        wasm
          .call(BOOLISE_FX)
          .args(
            wasm
              .call(COMPARISON_OP_FX)
              .args(
                wasm.call(GET_LEX_ADDR_FX).args(...iterLex),
                wasm.call(GET_LEX_ADDR_FX).args(...endLex),
                comparison,
              ),
          ),
      );
    const loopStep = (step: WasmNumeric) =>
      wasm
        .call(SET_LEX_ADDR_FX)
        .args(
          ...iterLex,
          wasm
            .call(ARITHMETIC_OP_FX)
            .args(
              wasm.call(GET_LEX_ADDR_FX).args(...iterLex),
              step,
              i32.const(ARITHMETIC_OP_TAG.ADD),
            ),
        );

    const rangeArgs = stmt.iter.args;
    const checkedRangeArg = (arg: ExprNS.Expr) => wasm.call(CHECK_INT_FX).args(this.visit(arg));

    if (rangeArgs.length === 1 || rangeArgs.length === 2) {
      return wasm.raw`
      ${wasm.call(SET_LEX_ADDR_FX).args(...iterLex, rangeArgs.length === 1 ? wasm.call(MAKE_INT_FX).args(i64.const(0)) : checkedRangeArg(rangeArgs[0]))}
      ${wasm.call(SET_LEX_ADDR_FX).args(...endLex, rangeArgs.length === 1 ? checkedRangeArg(rangeArgs[0]) : checkedRangeArg(rangeArgs[1]))}
      
      ${wasm
        .block("$exit")
        .body(
          wasm
            .loop()
            .body(
              wasm
                .if(loopCondition(i32.const(COMPARISON_OP_TAG.LT)))
                .then(
                  wasm.block("$continue").body(setIter, ...body),
                  loopStep(wasm.call(MAKE_INT_FX).args(i64.const(1))),
                  wasm.br(1),
                ),
            ),
        )}`;
    } else {
      return wasm.raw`
      ${wasm.call(SET_LEX_ADDR_FX).args(...iterLex, checkedRangeArg(rangeArgs[0]))}
      ${wasm.call(SET_LEX_ADDR_FX).args(...endLex, checkedRangeArg(rangeArgs[1]))}
      ${wasm.call(SET_LEX_ADDR_FX).args(...stepLex, checkedRangeArg(rangeArgs[2]))}

      ${wasm
        .if(
          i32.wrap_i64(
            wasm
              .call(BOOLISE_FX)
              .args(
                wasm
                  .call(COMPARISON_OP_FX)
                  .args(
                    wasm.call(GET_LEX_ADDR_FX).args(...stepLex),
                    wasm.call(MAKE_INT_FX).args(i64.const(0)),
                    i32.const(COMPARISON_OP_TAG.GT),
                  ),
              ),
          ),
        )
        .then(
          wasm
            .block("$exit")
            .body(
              wasm
                .loop()
                .body(
                  wasm
                    .if(loopCondition(i32.const(COMPARISON_OP_TAG.LT)))
                    .then(
                      wasm.block("$continue").body(setIter, ...body),
                      loopStep(wasm.call(GET_LEX_ADDR_FX).args(...stepLex)),
                      wasm.br(1),
                    ),
                ),
            ),
        )
        .else(
          wasm
            .block("$exit")
            .body(
              wasm
                .loop()
                .body(
                  wasm
                    .if(loopCondition(i32.const(COMPARISON_OP_TAG.GT)))
                    .then(
                      wasm.block("$continue").body(setIter, ...body),
                      loopStep(wasm.call(GET_LEX_ADDR_FX).args(...stepLex)),
                      wasm.br(1),
                    ),
                ),
            ),
        )}`;
    }
  }

  visitBreakStmt(_stmt: StmtNS.Break): WasmInstruction {
    return wasm.br("$exit");
  }

  visitContinueStmt(_stmt: StmtNS.Continue): WasmInstruction {
    return wasm.br("$continue");
  }

  visitListExpr(expr: ExprNS.List): WasmCall {
    const length = expr.elements.length;
    const elements = expr.elements.map(el => this.visit(el));

    // SET_CONTIGUOUS_BLOCK_FX to set list elements in a contiguous block
    // in the heap, and then make the list with MAKE_LIST_FX

    // ! indicates actual arguments - the rest are for setting up the list
    // in the shadow stack for SET_CONTIGUOUS_BLOCK_FX to write to
    return wasm.call(MAKE_LIST_FX).args(
      wasm
        .call(SILENT_PUSH_SHADOW_STACK_FX)
        .args(
          i32.const(SHADOW_STACK_TAG.LIST_STATE),
          i64.or(
            i64.shl(
              i64.extend_i32_u(
                wasm
                  .call(CLEAR_GC_HEADER_FX)
                  .args(wasm.call(MALLOC_FX).args(i32.const(length * 12 + GC_OBJECT_HEADER_SIZE))),
              ),
              i64.const(32),
            ),
            i64.extend_i32_u(i32.const(length)),
          ),
        ),

      ...elements.map((element, i) =>
        wasm
          .call(SET_CONTIGUOUS_BLOCK_FX)
          .args(i32.const(i), element, i32.const(GC_OBJECT_HEADER_SIZE), i32.const(0)),
      ),

      /* ! */ i32.wrap_i64(
        i64.shr_u(i64.load(i32.add(global.get(SHADOW_STACK_PTR), i32.const(4))), i64.const(32)),
      ),
      /* ! */ i32.wrap_i64(i64.load(i32.add(global.get(SHADOW_STACK_PTR), i32.const(4)))),
      wasm.call(DISCARD_SHADOW_STACK_FX), // discard the list state from the shadow stack
    );
  }

  visitSubscriptExpr(expr: ExprNS.Subscript): WasmNumeric {
    const value = this.visit(expr.value);
    const index = this.visit(expr.index);

    return wasm.call(GET_LIST_ELEMENT_FX).args(value, index);
  }

  // UNIMPLEMENTED PYTHON CONSTRUCTS
  visitMultiLambdaExpr(_expr: ExprNS.MultiLambda): WasmNumeric {
    throw new Error("Method not implemented.");
  }
  visitClassStmt(_stmt: StmtNS.Class): WasmInstruction {
    throw new Error("Classes are not supported");
  }
  visitDecoratedStmt(_stmt: StmtNS.Decorated): WasmInstruction {
    throw new Error("Decorators are not supported");
  }
  visitTryStmt(_stmt: StmtNS.Try): WasmInstruction {
    throw new Error("try statements are not supported");
  }
  visitRaiseStmt(_stmt: StmtNS.Raise): WasmInstruction {
    throw new Error("raise statements are not supported");
  }
  visitWithStmt(_stmt: StmtNS.With): WasmInstruction {
    throw new Error("with statements are not supported");
  }
  visitDelStmt(_stmt: StmtNS.Del): WasmInstruction {
    throw new Error("del statements are not supported");
  }
  visitTypeAliasStmt(_stmt: StmtNS.TypeAlias): WasmInstruction {
    throw new Error("type statements are not supported (they are erased before a program runs)");
  }
  visitImportStmt(_stmt: StmtNS.Import): WasmInstruction {
    throw new Error("import statements are not supported");
  }
  visitAugAssignStmt(_stmt: StmtNS.AugAssign): WasmInstruction {
    throw new Error("Augmented assignment is not supported");
  }
  visitAttributeAssignStmt(_stmt: StmtNS.AttributeAssign): WasmInstruction {
    throw new Error("Assignment to attributes is not supported");
  }
  visitForUnpackStmt(_stmt: StmtNS.ForUnpack): WasmInstruction {
    throw new Error("Unpacking in for loops is not supported");
  }
  visitAttributeExpr(_expr: ExprNS.Attribute): WasmNumeric {
    throw new Error("Attribute access is not supported");
  }
  visitCompareChainExpr(_expr: ExprNS.CompareChain): WasmNumeric {
    throw new Error("Chained comparisons is not supported");
  }

  visitSetExpr(_expr: ExprNS.Set): WasmNumeric {
    throw new Error("Sets are not supported");
  }
  visitComprehensionExpr(_expr: ExprNS.Comprehension): WasmNumeric {
    throw new Error("Comprehensions are not supported");
  }
  visitYieldExpr(_expr: ExprNS.Yield): WasmNumeric {
    throw new Error("Generators (yield) are not supported");
  }
  visitSliceExpr(_expr: ExprNS.Slice): WasmNumeric {
    throw new Error("Slices are not supported");
  }
  visitDoubleStarredExpr(_expr: ExprNS.DoubleStarred): WasmNumeric {
    throw new Error("Dictionary unpacking are not supported");
  }

  visitTupleAssignStmt(_stmt: StmtNS.TupleAssign): WasmInstruction {
    throw new Error("Tuple assignment is not supported");
  }
  visitAnnAssignStmt(_stmt: StmtNS.AnnAssign): WasmInstruction {
    throw new Error("Method not implemented.");
  }
  /** `from X import a, b as c` compiles to one store per imported name: the
   * modules.get host import materialises the (already-loaded and
   * pre-converted — see moduleInterop.ts) value for that binding index as a
   * wasm value, and SET_LEX_ADDR binds it. The actual module *loading*
   * happened before compilation even started (PyWasmEvaluator's
   * loadImports), mirroring the CSE machine's and PVML's two-phase model —
   * this statement only materialises values into the environment, which is
   * also why it must run during main() rather than at instantiation time
   * (heap/shadow-stack globals are only live inside main). */
  visitFromImportStmt(stmt: StmtNS.FromImport): WasmInstruction {
    if (stmt.level > 0) {
      // Local-file imports (leading dots) aren't implemented on the WASM
      // engine yet — reject explicitly rather than treating the dotted path
      // as a conductor module name (see PyWasmEvaluator.ts's loadImports,
      // which already rejects this earlier for the conductor entrypoint;
      // this is the same guard for any direct, non-conductor caller).
      throw new Error(RELATIVE_IMPORT_NOT_SUPPORTED_MESSAGE);
    }
    return wasm.raw`${stmt.names.map(spec => {
      const boundName = (spec.alias ?? spec.name).lexeme;
      const bindingIndex = this.moduleBindingIndices.get(boundName);
      if (bindingIndex === undefined) {
        throw new Error(
          `Module imports are not supported here (no module bindings were supplied for "${boundName}" — ` +
            `use an evaluator with a module loader, e.g. PyWasmEvaluator)`,
        );
      }
      const [depth, index] = this.getLexAddress(boundName);
      return wasm
        .call(SET_LEX_ADDR_FX)
        .args(
          i32.const(depth),
          i32.const(index),
          wasm.call("$_host_module_get").args(i32.const(bindingIndex)),
        );
    })}`;
  }
  visitGlobalStmt(_stmt: StmtNS.Global): WasmInstruction {
    return wasm.nop();
  }
  visitAssertStmt(_stmt: StmtNS.Assert): WasmInstruction {
    throw new Error("Method not implemented.");
  }
}
