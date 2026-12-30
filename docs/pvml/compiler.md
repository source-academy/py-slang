# The PVML compiler and interpreter

This page describes py-slang's actual PVML compiler and interpreter implementation — file layout,
internal data structures, and how the pieces fit together. As compared to [PVML Specification](specification.md)
(the wire format) and [PVML Instruction Set](instruction-set.md) (the opcode reference), it places a greater emphasis
on the TypeScript code itself, under `src/engines/pvml/`.

PVML has two independent runtimes that execute the *same* compiled bytecode:

- **PVMLInterpreter** — a pure-TypeScript bytecode VM. No WASM, no native binary; runs anywhere
  this package runs, including directly in a browser tab. This is what "PVML-in-browser" refers to
  throughout the project. Supports all four SICPy chapters.
- **Native Pynter** — a fork of [Sinter](https://github.com/source-academy/sinter), a C VM, run
  either as a native binary (spawned as a subprocess) or as a WASM port. Permanently restricted to
  SICPy §3 (see [PVML Specification](specification.md)), and — being a fork of a VM built for Source, not
  Python — supports a narrower opcode/primitive set than PVMLInterpreter (see
  [PVML Instruction Set](instruction-set.md)'s "PVML-specific extensions" section for exactly which opcodes it does
  and doesn't implement).

## Usage

### Compiling

```ts
import { PVMLCompiler } from "./engines/pvml/pvml-compiler";

const program = PVMLCompiler.fromProgram(ast, variant).compileProgram(ast);
```

`fromProgram(program, variant, functionEnvironments?, useGlobalMap?, targetsPynter?)` builds the
root `PVMLCompiler`, resolving static scope via the shared `Resolver` (`src/resolver/`, the same
one the CSE machine uses) if `functionEnvironments` isn't supplied. `compileProgram` walks the AST
and returns an immutable `PVMLProgram` (an entry-point index plus a list of `PVMLIR` functions).

### Running on PVMLInterpreter ("PVML-in-browser")

```ts
import { PVMLInterpreter } from "./engines/pvml/pvml-interpreter";

const interpreter = new PVMLInterpreter(program, { sendOutput: msg => console.log(msg) });
const result = interpreter.execute();
console.log(PVMLInterpreter.toJSValue(result)); // convert to a plain JS value for display
```

### Running on native Pynter

```ts
import { assemble } from "./engines/pvml/pvml-assembler";
import { runNativePynter } from "./engines/pvml/pynter/native-pynter";

const binary = assemble(program, PYNTER_OPCODE_MAX); // compile with targetsPynter: true first
const result = await runNativePynter(binary, pathToPynterRunnerBinary);
```

`pynter/pynter-wasm.ts` (used by `PyPvmlPynterEvaluator`) offers the same VM as a WASM module
instead of a spawned subprocess.

### Standalone CLI, Conductor evaluators

See [the command line](../development.md#command-line) for `yarn repl --engine pvml|pynter`, and
[the evaluators](../development.md#evaluators) for the Conductor evaluators (`PyPvmlEvaluator1..4` for
`PVMLInterpreter`, one per chapter; `PyPvmlPynterEvaluator` for the WASM Pynter port).

## File layout

| File | Role |
| --- | --- |
| `pvml-compiler.ts` | `PVMLCompiler` — AST → `PVMLIR` |
| `PVMLIRBuilder.ts` | `PVMLIRBuilder` — mutable per-function bytecode builder, used only during compilation |
| `types.ts` | `PVMLBoxType` (the runtime value union), `PVMLIR`, `PVMLProgram`, `PVMLEnvironment`, `PVMLClosure`/`PVMLPrimitive`/`PVMLArray`/`PVMLIterator` |
| `primitives.ts` | The `PRIMITIVE_FUNCTIONS` table |
| `modules.ts` | Module imports |
| `sync-eligibility.ts` | Decides whether a function can be called back without suspending |
| `timers.ts` | `set_timeout` and `clear_all_timeout` |
| `opcodes.ts` | The `OpCodes` enum, instruction byte-size table, Pynter-compatibility metadata |
| `pvml-interpreter.ts` | `PVMLInterpreter` — the pure-TypeScript bytecode VM |
| `pvml-assembler.ts` | `assemble()`/`disassemble()` — `PVMLProgram` ↔ the Sinter/Pynter-compatible binary format |
| `builtins.ts` | `PRIMITIVE_FUNCTIONS`/`PRIMITIVE_CONSTANTS` tables and `executePrimitive()` |
| `cse-interop.ts` | Bidirectional `PVMLBoxType` ↔ CSE machine `Value` converters |
| `errors.ts` | PVML-specific error classes |
| `util.ts` | Disassembly/debug pretty-printing |
| `pynter/native-pynter.ts` | Spawns a native Pynter `runner` binary as a subprocess |
| `pynter/pynter-wasm.ts` | WASM port of Pynter |

## Implementation Details

### Compiler (`pvml-compiler.ts`, `PVMLIRBuilder.ts`)

#### Scope resolution is shared with the CSE machine, not re-derived

`PVMLCompiler.fromProgram` takes a `FunctionEnvironments` produced by `resolver/analysis.ts`'s
`analyzeWithEnvironments` (or resolves its own, if none is supplied) — the *same* static-scope
resolver the CSE machine uses. This means variable capture, `global`/`nonlocal` handling, and
per-chapter syntax restrictions (`makeValidatorsForChapter`) are identical between the two engines
by construction, not by keeping two implementations in sync by hand.

#### Visitor pattern, one method per AST node kind

`PVMLCompiler implements StmtNS.Visitor<ExpressionResult>, ExprNS.Visitor<ExpressionResult>` — every
statement/expression kind (`visitCallExpr`, `visitIfStmt`, `visitTernaryExpr`, ...) has its own
method. `compile(node)` dispatches via `node.accept(this)`. Each visit method returns
`{ maxStackSize }`, threaded up so the enclosing function's declared stack size can be computed.

#### Name resolution: `getTokenAnnotation`/`emitLoadSymbol`/`emitStoreSymbol`

A name resolves to exactly one of four kinds, cached per-token in a `WeakMap`:

- **Primitive** — an index into `PRIMITIVE_FUNCTIONS` (see "Primitive function support" below).
  Loaded as a first-class value via `NEWCP`; called directly via `CALLP`/`CALLTP` (no separate load
  step — see `emitFunctionCall`).
- **Constant** — a bare-value (never-called) entry in `PRIMITIVE_CONSTANTS`, e.g. `math_pi`. Emits a
  plain `LGCF64` with the constant baked in, bypassing the call machinery entirely.
- **Global** (`useGlobalMap` mode only) — a module-level name compiled to `LDGG`/`STGG` (name-indexed,
  dynamically growable) instead of a fixed slot.
- **Local/parent slot** — the ordinary case: an index + `envLevel` compiled to `LDLG`/`LDPG`/`STLG`/`STPG`.

#### Nested functions: `fromFunctionNode`

A `def`/lambda body compiles via a *child* `PVMLCompiler` sharing the parent's bookkeeping
`WeakMap`s (`tokenAnnotations`, `envSlotCounters`, `envSlotMaps`, `envBuilders`) — necessary because
a nested function referring to an *enclosing* scope (a sibling function, or itself recursively) must
resolve to the same slot number the parent compiler already assigned that name, not independently
reinvent slot 0. `variant`/`useGlobalMap`/`targetsPynter` are threaded through unchanged so a nested
function compiles under the same rules as its parent.

#### Tail-call optimization is a compile-time decision (`compileTail`)

Unlike the CSE machine, which detects tail position dynamically at runtime (from the shape of its
control stack — see `docs/parsing/validators.md` or the CSE interpreter's `APPLICATION` handler),
PVML decides statically: `compileTail(expr)` is the sole place that sets `isTailCall = true`, and
only immediately before compiling the direct, unwrapped value of a `return` statement — recursively
through both branches of a `Ternary`, since whichever branch executes is equally the last thing the
function does. Every consumer (`visitCallExpr`, `compileSpreadCall`, `emitFunctionCall`) captures
that flag into a local at its own entry and clears it before compiling its own children (arguments,
callee), so a call that merely *appears inside* a tail-position expression (`g(x)` in
`return f(g(x))`) is never mistaken for one. See [PVML Instruction Set](instruction-set.md)'s "Tail-call optimization"
note for the opcode-level and native-Pynter side of this.

#### Call-site argument spreading (`compileSpreadCall`)

`f(*xs)` can't use `CALL`'s fixed `numArgs` operand, since `xs`'s length isn't known until runtime.
The compiler instead builds one flat runtime array immediately before the call — each syntactic
argument (spread or plain) becomes one "piece", concatenated via a compiler-internal `_concat_arrays`
primitive (index 100, never resolvable by name) — and dispatches via the nullary `CALLA`/`CALLTA`
opcodes, which read the callee and argument array directly off the stack. See
[PVML Instruction Set](instruction-set.md) for the opcode details.

#### `targetsPynter`: what's rejected for the native pathway

When `targetsPynter` is `true` (the CLI's `--engine pynter` and `PyPvmlPynterEvaluator` set it),
the compiler rejects call-site spreading (`f(*xs)`) outright, with a clear compile-time error —
native Pynter has no representation for a runtime-variable-arity call. It also switches integer
literal encoding from the bigint constant pool (`LGCBI`) to the old int32-range/`LGCF64`-fallback
encoding, since Pynter's fixed-width binary format can't carry an arbitrary-precision constant at
all.

Complex literals and rest parameters (`def f(a, *rest): ...`) are **not** rejected — both are fully
supported by native Pynter now:

- Complex literals compile to `LGCC` for both targets identically; native Pynter has a
  heap-allocated `{real, imag}` representation (see
  [PVML Instruction Set](instruction-set.md)'s `lgc.c` entry for the wire format, which differs from the browser
  pathway's in-memory constant-pool indexing).
- A rest parameter compiles the same `NEWA`/`STAG` construction on both targets, and is represented
  on the wire via a `has_rest_param` flag in the function header (see [PVML Specification](specification.md)'s
  `Function` structure) — the VM binds the last of `num_args` slots to an array of every argument
  beyond the fixed ones, and the arity check becomes "at least the fixed count" instead of "exactly
  `num_args`".

A list literal with more than 255 elements *is* still rejected for `targetsPynter`, since `NEWA`'s
element-count operand is a genuine wire-format `u8` (see [PVML Instruction Set](instruction-set.md)'s `new.a` entry) —
this is a real, if unlikely, limit a Python program could hit, not merely an assembler convenience
width.

#### `useGlobalMap`: incremental/persistent REPL globals

Off by default. When on (only `PyPvmlEvaluator1..4` set it), module-level names compile to
`LDGG`/`STGG` instead of fixed slots, backed by `PVMLInterpreter`'s dynamically-growable `globalEnv`
map — needed because a browser REPL session's chunk *N+1* can define a name chunk *N* had no slot
for, and `global x` can introduce a name with no top-level assignment at all. Native Pynter's
single-shot prelude+script compilation never needs this.

#### `PVMLIRBuilder`: per-function bytecode staging

A mutable builder, one per function (including one per nested `def`/lambda, via `createChildBuilder`),
tracking: raw opcode/operand arrays; a string/bigint/complex constant pool (`emitUnary` interns a
`string`/`bigint`/`PyComplexNumber` argument and stores its pool index instead); jump-label
fixups (`emitJump`/`markLabel`, resolved to a byte offset in `build()`); and a running/maximum
stack-depth count, driven by a per-opcode `STACK_EFFECTS` lookup table. `build()` produces an
immutable `PVMLIR`. **Note**: the resulting `stackSize`/`maxStackDepth` is relevant to native
Pynter's fixed-size operand stack, but `PVMLInterpreter` itself never consults it at runtime to
preallocate or bound anything — its own frame `stack: PVMLBoxType[]` just grows as a plain JS array.

### Interpreter (`pvml-interpreter.ts`)

#### Call frames: a linked list, not a shared stack

```ts
interface CallFrame {
  closure: PVMLClosure;
  ir: PVMLIR;
  pc: number;
  env: PVMLEnvironment;
  stack: PVMLBoxType[];
  callerFrame: CallFrame | null;
}
```

Each frame owns its *own* operand stack — unlike native Pynter's C VM, which uses one contiguous
stack for the whole program. `PVMLInterpreter` tracks only `currentFrame`; a normal `CALL` pushes a
new frame (`callerFrame` pointing back), a `RETG`/etc. pops back to `callerFrame`, and a tail call
(`CALLT`) *replaces* `currentFrame`'s own `closure`/`ir`/`pc`/`env`/`stack` in place — no new frame
at all, which is what gives PVML's tail calls genuine O(1) stack growth.

#### `run()`/`step()`: a flat loop

`step()` holds the whole opcode `switch`, and is synchronous. `execute()` drives it with a flat loop,
`while (!this.halted && this.currentFrame) { this.step(); }`. `executeAsync()` drives the same `step()`, and can
suspend between two instructions: a call of `input` or of an imported module's function is parked, awaited by the
loop, and its result pushed before execution goes on. The Conductor evaluators (`PyPvmlEvaluator1..4`) run every
chunk this way.

A primitive that calls back into user code (`apply_in_underlying_python`) does so synchronously, through
`invokeValue(func, args)`, which drives `step()` until `currentFrame` unwinds to where it started. `input()` cannot
be called from within such a callback.

#### `PVMLEnvironment`: fixed-size slot array + parent link

Mirrors the compiler's static slot assignment exactly: `get(slot)`/`set(slot, value)` index into a
fixed-size array (sized to the function's declared `envSize`), and `getParent(level)` walks up the
parent chain — the runtime counterpart of `LDLG`/`LDPG`'s `slot`/`envLevel` operands.

#### `dispatchCall`: the single call-dispatch path

`call()` (`CALL`/`CALLT`, args popped one per operand), `callWithArray()` (`CALLA`/`CALLTA`, args from
a popped array), and `invokeValue()` (a primitive calling back into user code) all resolve to the
same `dispatchCall(func, args, isTailCall)` — given a resolved callee value (a `PVMLClosure`, or a
first-class `PVMLPrimitive` reference) and an argument array, none of them differ in *how* the callee
is actually invoked, only in how `args` was collected.

#### `globalEnv`: optionally external, for REPL persistence

Backing `LDGG`/`STGG` (only populated when the compiler ran in `useGlobalMap` mode). Can be supplied
via the constructor and retrieved via `getGlobalEnv()` afterward, so a caller running one
`PVMLInterpreter` instance per REPL chunk can thread the same map through successive instances —
this is exactly what `PyPvmlEvaluator1..4`'s `runChunk` does.

#### Safety limits

`maxStackSize` (10000 by default), `maxCallDepth` (1000 by default) and `maxInstructions` (no limit by default) are
constructor options, independent of native Pynter's own limits.

### Primitive function support (`builtins.ts`)

`PRIMITIVE_FUNCTIONS: Map<string, number>` maps a SICPy builtin name to a primitive index. Indices
below native Pynter's real dispatch-table size match Pynter's own `sivmfn_primitives[]` table
exactly (`CALLP`/`CALLTP` bake this number straight into the bytecode as a raw array index); indices
past that point (parse/tokenize/apply_in_underlying_python, `real`/`imag`/`complex`, the ~20 extra
`math` functions with no Source equivalent, ...) are browser-pathway-only extensions, safe to add
freely since native Pynter's own `CALLP` dispatch bounds-checks the index and faults cleanly on an
out-of-range one rather than reading garbage.

`PRIMITIVE_CONSTANTS: Map<string, number>` is the bare-value counterpart (`math_pi`, `math_e`, ...) —
see "Name resolution" above.

`executePrimitive(primitiveIndex, args, sendOutput, invokeValue)` is one large `switch` on
`primitiveIndex`, called by both `callPrimitive` (`CALLP`/`CALLTP`, a static compile-time index) and
`dispatchCall`'s primitive branch (a first-class `PVMLPrimitive` value, e.g. `f = abs; f(-5)`).

Where practical, a primitive *reuses* the CSE machine's own logic rather than reimplementing it —
`str()`/`repr()` reuse CSE's value-formatting code, and `parse()`/`tokenize()` reuse CSE's own
lexer/parse-tree builder — via `cse-interop.ts`'s bidirectional `PVMLBoxType ↔ Value` converters.
This obviously can't extend to native Pynter, which has its own small, separate `str()`/`repr()`
implementation in C (`str_or_repr` in `pynter`'s `primitives.c`) — deliberately minimal, covering
`None`/`bool`/`int`/`float`/`complex`/`string`/a function fallback only, with no list recursion of
its own (list-of-lists output still works, but only "for free" via `print_llist`'s own recursive
prelude-level string concatenation, not through `str()`/`repr()` directly).

## Known limitations / current gaps

- **`input()` needs `executeAsync()` and a host.** It is supported by the Conductor evaluators, but raises an error in
  a synchronous `execute()`, so in [headless runs](../development.md#running-without-a-frontend).
- **No CSE-Machine-style visualizer.** `PVMLInterpreter` has no per-step snapshots like those of the CSE machine.
- **`assert` and annotated assignment (`x: int = 5`) throw.** This is a whole-language gap shared
  with the CSE machine (both engines lack real support; CSE's is arguably worse — an internal
  "unknown evaluator error" rather than a clean message), not a PVML-specific shortfall.
- **`PyPvmlPynterEvaluator` is narrower than the other PVML pathways**: hard-coded to §3 and
  `[misc, math]` only, unlike `PyPvmlEvaluator1..4` (all four chapters, full `VARIANT_GROUPS`) and
  the CLI's `--engine pvml` (also full `VARIANT_GROUPS[3]` by default).

## Testing

- `pvml.test.ts` — table-driven end-to-end tests (source → expected result), via
  `generatePVMLTestCases()` in `src/tests/utils.ts`, mirroring `stdlib.test.ts`'s CSE-side tables.
- `pvml-compiler.test.ts` / `pvml-interpreter.test.ts` / `pvml-assembler.test.ts` — unit-level tests
  for each stage in isolation.
- `PyPvmlEvaluator.test.ts` — Conductor-evaluator-level tests: chapter selection, REPL/globalEnv
  persistence across `evaluateChunk` calls.
- `pvml-runner.test.ts` — the headless `pvml-runner.ts` API (both the native-Pynter-via-fake-binary
  and `PVMLInterpreter` backends).
- `pvml-tco-pynter.test.ts` / `operator-conformance-pynter.test.ts` — opt-in (require
  `PYNTER_RUNNER_PATH`), run against a *real* native Pynter binary rather than `PVMLInterpreter`, to
  catch anywhere the two runtimes disagree.
- `generateNativePynterTestCases()` reruns the same tables used by several CSE-side test files
  (`stdlib`, `linked-list`, `list`, `stream`, ...) against native Pynter — see
  [Tests](../development.md#tests) for how to run this and interpret failures.
