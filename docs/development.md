# Working on py-slang

How to build and test is in the [README](../README.md); this page is for people who work on the code.

## Evaluators

`src/conductor/index.ts` exports the evaluators. `yarn build` asks which one to build, `yarn build --evaluator <name>` names it, and `yarn build --all` builds every one. `yarn dev` takes the same options and then rebuilds on every change. An evaluator is compiled to `dist/<name>.js` and `dist/<name>.cjs`.

| Evaluators                                                                  | How they run a program                                                                                                                 |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `PyCseEvaluator1` to `4`                                                    | the CSE machine                                                                                                                        |
| `PyConcurrentEvaluator3`                                                    | Python §3 Concurrent: threads on the CSE machine ([design](concurrency.md))                                                            |
| `Py2JsEvaluator1` to `4`                                                    | compiled to JavaScript                                                                                                                 |
| `PyPvmlEvaluator1` to `4`                                                   | compiled to PVML bytecode, run by an interpreter in TypeScript                                                                         |
| `PyPvmlPynterEvaluator`                                                     | §3 as PVML, run on the WebAssembly port of [Pynter](https://github.com/source-academy/pynter), with the `misc` and `math` library only |
| `PyWasmEvaluator1` to `4`                                                   | compiled to WebAssembly                                                                                                                |
| `PyodideEvaluator1` to `4`, `PyodideEvaluatorFull`                          | CPython through Pyodide                                                                                                                |
| `PyStepperEvaluator1`, `2`                                                  | the Stepper                                                                                                                            |
| `PyEStepperEvaluator3`, `4`                                                 | the environment stepper                                                                                                                |
| `TypedPyCseEvaluator4`, `TypedPy2JsEvaluator4`, `TypedPyEStepperEvaluator4` | Python §4 Typed                                                                                                                        |

How a host talks to an evaluator is described in [Working with conductor](https://github.com/source-academy/conductor/blob/main/docs/development.md). How the evaluators behave in the REPL is described in [The REPL](https://docs.sourceacademy.org/learner/repl), with one exception: a chapter evaluator rejects a whole entry that uses an undeclared name, while Python Full (`PyodideEvaluatorFull`) runs real Python, so the entry runs up to that name, and what it did before stays done.

## Trying a change in a local Source Academy

A common issue when developing modifications to py-slang is how to test it using your own local frontend. Unlike [js-slang](https://github.com/source-academy/js-slang), py-slang isn't a build-time npm dependency of the frontend — it's loaded at runtime as a Conductor evaluator bundle, resolved via a URL from the [Language Directory](https://github.com/source-academy/language-directory).

First, build the evaluator you want to test (or run it in watch mode using `yarn dev`) and serve it locally, e.g.:

```shell
yarn build --evaluator PyCseEvaluator4
## OR
yarn dev --evaluator PyCseEvaluator4
npx http-server dist -p 4001 --cors
```

This serves the built bundle at `http://localhost:4001/PyCseEvaluator4.js`. Then run your own local copy of the [Language Directory](https://github.com/source-academy/language-directory) with the relevant Python evaluator's `path` pointed at that URL instead of the deployed one, and configure your local frontend to use it — see the Language Directory's [Local testing](https://github.com/source-academy/language-directory#local-testing) instructions for how to wire this up.

## Command line

`py-slang` can also be run as a standalone CLI, outside of Conductor, via `src/repl.ts`. An engine is selected with `-e`/`--engine` (or the `PY_SLANG_ENGINE` environment variable — an explicit `--engine` flag takes precedence over it):

```shell
yarn build:repl
yarn repl <path to python file> [-v <1-4>]                            # cse (default): the tree-walking CSE machine
yarn repl <path to python file> --concurrent -v 3                     # Python §3 Concurrent, on the CSE machine
yarn repl <path to python file> --engine pvml [-v <1-4>]              # PVML bytecode on PVMLInterpreter, pure TypeScript
yarn repl <path to python file> --engine pynter --pynter <path> -v 3  # PVML bytecode on a native Pynter binary
yarn repl <path to python file> --engine py2js [-v <1-4>]             # compiles to JavaScript and runs it directly
yarn repl <path to python file> --engine wasm [-v <1-4>]              # compiles to an actual WebAssembly module and runs it
yarn repl <path to python file> --engine estepper [-v <3-4>] [--trace] # the environment stepper
yarn repl <path to python file> --engine full-estepper [--trace]      # the environment stepper for full Python (partial)
```

`--engine pvml` compiles the file to PVML bytecode and runs it directly on `PVMLInterpreter` — the same pure-TypeScript, no-native-binary-required VM `PyPvmlEvaluator1..4` use in the Conductor pathway (see [Evaluators](#evaluators)). It supports all four SICPy chapters, the same stdlib groups as the CSE machine at each chapter (`VARIANT_GROUPS` in `src/runner.ts`), and — like the other engines below — proper tail-calls (see below).

`--engine pynter` instead compiles the file to PVML bytecode and runs it on a native [Pynter](https://github.com/source-academy/pynter) `runner` binary — the same compiler as `--engine pvml`, but executed by a native C VM instead of the TypeScript interpreter (the name assumes it's understood to be running under Node, unlike a browser-hosted engine). Pynter is a fork of [Sinter](https://github.com/source-academy/sinter), kept as a separate sister project so that giving the native VM Python-specific semantics doesn't risk destabilizing Sinter, which remains the fallback engine for the Source curriculum. This requires building `runner` from the Pynter repo separately (see its [build instructions](https://github.com/source-academy/pynter#build-locally)) and pointing `--pynter` at the resulting binary, and only supports `-v 3` (SICPy §3) — the CLI exits with an error for any other variant, or if `--pynter` is omitted:

```shell
yarn repl <path to python file> --engine pynter --pynter <path to pynter's runner binary> -v 3
```

For example, if `pynter` is checked out as a sibling of `py-slang` (i.e. both under the same parent directory) and its `runner` has been built there per the instructions linked above, run from `py-slang`'s root:

```shell
yarn repl <path to python file> --engine pynter --pynter ../pynter/build/runner/runner -v 3
```

`src/tests/utils.ts`'s `generateNativePynterTestCases()` reruns the existing CSE test suite against `--engine pynter`-equivalent code when `PYNTER_RUNNER_PATH` is set to a built `runner` binary — a convenient way to see current pass/fail coverage; see [Tests](#tests).

`--engine py2js` compiles the file to JavaScript and runs it directly (`src/engines/py2js`) — the same engine `Py2JsEvaluator1..4` use in the Conductor pathway. It supports all four SICPy chapters. It runs in sync mode (`runCodePy2Js`), so a program with a local import (`from .foo import x`) isn't supported from this CLI path — only `Py2JsSession`'s dual/async mode handles those.

`--engine wasm` compiles the file to an actual WebAssembly module — a different bytecode target than PVML — via `src/engines/wasm`, and runs it with Node's built-in WebAssembly support; the same compiler `PyWasmEvaluator1..4` use in the Conductor pathway. It supports all four SICPy chapters.

The bytecode is described in the [PVML specification](pvml/specification.md) and its [instruction set](pvml/instruction-set.md), and the implementation in [The PVML compiler and interpreter](pvml/compiler.md). For programs on a LEGO EV3, see [Working on EV3 support](ev3.md).

`yarn build:repl` produces `dist/repl.cjs`, so a server such as a grader needs no Yarn at run time: `node dist/repl.cjs <file.py> [-v <1-4>] [-e <engine>]`, a self-contained bundle. The program's output goes to stdout; errors go to stderr with exit status 1. Build from a pinned tag or commit.

`yarn wasm <path to python file>` runs the WebAssembly compiler on its own.

## Running without a frontend

"Headless" means running a program without a Source Academy frontend attached: the standalone CLI above (every engine) and the library runners (`runCode`, `runCodePvmlInterpreter`, `runCodePvml`, `runCodePy2Js`). There is no Conductor host, so no data visualizer, no module loader, no interactive input and (for `cse` and `wasm`) no timers. The playground is not headless: it runs the Conductor evaluators (`PyCseEvaluator` and the others) in a runner worker, one `evaluateChunk` call per REPL entry, and `runCode` and the CLI are what the standalone tools use, such as the `sicp` test script and `src/repl.ts`.

The guiding rule: **a program that runs in the browser should also run headless and print the same output**, so functions that exist only to talk to the user interface degrade gracefully instead of being undefined or failing. Where that is impossible, the function is documented here as unsupported.

| Function                                        | Headless behavior                                                                                                                                                                                                                                                                                                                                             | Why                                                                                                                                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `draw_data(value1, *values)` (§2+)              | Draws nothing and **returns its first argument**, in every engine. In the browser, the CSE machine, py2js and PVML-in-browser draw it on the data visualizer first. Needs at least one argument. Not defined in §1.                                                                                                                                           | There is no canvas to draw on. Returning the first argument matches Source's `draw_data` and lets the call sit inside an expression.                                                                                    |
| `breakpoint()`                                  | No-op.                                                                                                                                                                                                                                                                                                                                                        | There is no debugger to stop in.                                                                                                                                                                                        |
| `set_timeout(f, t)`, `clear_all_timeout()`      | `py2js`: real timers. `pvml` and `pynter`: no-ops, so `f` is **never called** (they still check the arity, exactly 2 arguments for `set_timeout` and none for `clear_all_timeout`). `cse` and `wasm`: report "not available", because a callback needs a host that runs it; they run callbacks in the playground, where the Conductor evaluators provide one. | A callback needs an event loop. Where there is none, a no-op lets the rest of the program run; the CSE machine and WASM instead fail loudly, because silently skipping `f` would make a program's output quietly wrong. |
| `input()`                                       | Not supported. `cse` returns an empty string (stdin is closed); `py2js` and `pvml` raise an error; `pynter` faults; `wasm` raises an error.                                                                                                                                                                                                                   | It needs an interactive stdin and, in the browser engines, a frontend round trip.                                                                                                                                       |
| `from <module> import ...` (e.g. runes, sounds) | Not supported.                                                                                                                                                                                                                                                                                                                                                | Modules are loaded through Conductor's module loader and drawn by the frontend.                                                                                                                                         |

Where this lives in the code:

- `VARIANT_GROUPS` (`src/runner.ts`), which the CLI and the PVML runners default to, includes the `dataVisualizer` group from §2, mirroring `PyCseEvaluator2..4`. The `dataVisualizer` builtin only calls the visualizer when one is attached (`context.dataVisualizer`).
- The PVML primitives are numbered to match native Pynter's `sivmfn_primitives[]` table: `draw_data` is Pynter's own slot 6, and `breakpoint`, `set_timeout` and `clear_all_timeout` are slots 132-134 (`PRIMITIVE_FUNCTIONS` in `src/engines/pvml/builtins.ts`). Changing one side means changing the other.
- `src/tests/headless-draw-data.test.ts` and `src/tests/dataVisualizer.test.ts` pin these behaviors; the latter also runs on native Pynter when `PYNTER_RUNNER_PATH` is set.

## Proper tail calls

Both the CSE machine and the PVML compiler implement proper tail-calls: a call in tail position (the direct value of a `return`, including through both branches of a ternary) reuses the current call frame instead of growing the call stack, so tail-recursive SICPy programs run in constant stack space regardless of recursion depth. On the PVML side this is a compile-time decision (`PVMLCompiler.compileTail` emits `CALLT`/`CALLTP`/`CALLTA` instead of `CALL`/`CALLP`/`CALLA`), reused unchanged by all three PVML pathways (`PyPvmlEvaluator1..4`, `PyPvmlPynterEvaluator`, and both `--engine pvml`/`--engine pynter` CLI paths) — native Pynter's own VM (`vm.c`) has always correctly implemented the `CALLT`/`CALLTP` opcodes themselves, so this only needed a compiler-side fix, not a native Pynter change.

## Tests

Ensure that all tests pass before committing.

```shell
yarn test
```

`yarn test` always runs two engines' worth of tests, no extra setup required:

- The CSE machine's own test suite.
- The PVML-in-browser pathway's test suite (`pvml.test.ts`, `pvml-compiler.test.ts`,
  `pvml-interpreter.test.ts`, `pvml-assembler.test.ts`, `PyPvmlEvaluator.test.ts`, and others) —
  compiles to PVML bytecode and runs it on `PVMLInterpreter`, the pure-TypeScript VM (see
  [Command line](#command-line)), so it needs no native binary either.

A third, opt-in suite reruns test cases against a native Pynter binary instead — see below.

### Running the PVML/Pynter native parity suite

`generateNativePynterTestCases()` in `src/tests/utils.ts`, used by the `stdlib`, `global-keyword`,
`nonlocal`, `loops`, `linked-list`, `pairmutator`, `list`, `stream`, and `parser-stdlib` test files
— reruns the same test cases through the PVML compiler and a native
[Pynter](https://github.com/source-academy/pynter) `runner` binary instead of `PVMLInterpreter`
(see [Command line](#command-line) for background). It's skipped by default, since it
needs a locally built Pynter binary that CI doesn't have. `src/tests/pvml-tco-pynter.test.ts` (see
[Proper tail calls](#proper-tail-calls)) and `src/tests/operator-conformance-pynter.test.ts` are opt-in the
same way, for the same reason.

To run these, build `runner` from the Pynter repo (see its
[build instructions](https://github.com/source-academy/pynter#build-locally)) and point
`PYNTER_RUNNER_PATH` at the resulting binary:

```shell
PYNTER_RUNNER_PATH=../pynter/build/runner/runner yarn test
```

Failures here are expected and informative, not a sign of broken infra: they reflect real, current
gaps between the PVML/Pynter pathway and the CSE machine (a feature the compiler or native Pynter
doesn't support yet, not usually a wholesale missing stdlib group — the PVML compiler wires up the
same `VARIANT_GROUPS` as the CSE machine by default). Complex-number cases are cleanly skipped
rather than counted as failures or passes, since Pynter's VM has no complex number type at all. To
see just this suite's results, filter by its test-name tag:

```shell
PYNTER_RUNNER_PATH=../pynter/build/runner/runner yarn jest -t "\[pvml/pynter\]"
```

Alternatively, `yarn pynter:report` (`scripts/pynter-parity-report.ts`) runs the whole suite and prints
a Markdown table of pass/attempted counts and pass rate per test file — handy for seeing what to
work on at a glance, or pasting into a PR description:

```shell
PYNTER_RUNNER_PATH=../pynter/build/runner/runner yarn pynter:report
```

Pass `--failures` to also list the full name of every failing test, grouped by suite.

### Testing `sourceacademy-sicp` against the CSE machine's own test suite

`yarn test` also includes `generateCPythonTestCases()` (`src/tests/utils.ts`, used by the same test
files as the Pynter suite above), which reruns the same test cases through plain CPython instead,
using [`sourceacademy-sicp`](../python/README.md) (the
`python/` package in the repository) to provide the standard library. This is the most thorough test
`sourceacademy-sicp` gets: rather than a small hand-written smoke suite, it's exercised against
every CSE-machine test case in this repo that's valid plain Python, using CPython itself as ground
truth. Unlike the Pynter suite, **this runs in CI** (`node.js.yml` sets `CPYTHON_PATH: python3` for
the `test-coverage` step) — `ubuntu-latest` ships Python 3 and `sourceacademy-sicp` has no
third-party dependencies, so there's no extra setup cost. It also has a secondary benefit for
py-slang itself: since it checks the CSE machine's test cases are true statements about Python, not
just that py-slang agrees with itself, it catches cases where a test's _expected value_ is wrong.

To run it locally, point `CPYTHON_PATH` at a Python 3.10+ interpreter (any interpreter that can
`import` the `python/sicp` package works):

```shell
CPYTHON_PATH=python3 yarn test
```

Cases that test Source Academy Python's own pedagogical restrictions (chapter-gating, `bool`
excluded from arithmetic builtins) are cleanly skipped rather than counted as failures, since
CPython — unlike Pynter — is _more_ permissive than this dialect, not less, and has no equivalent
restriction to check against. Cases exercising `parse()`/`tokenize()` are skipped too, since those
are py-slang-only metacircular-evaluator features with no CPython equivalent. To see just this
suite's results, filter by its test-name tag:

```shell
CPYTHON_PATH=python3 yarn jest -t "\[cpython\]"
```

## How a program is evaluated

The evaluation of the program generally consists of several stages

- The Conductor runner plugin's (`Py...Evaluator`) entry point -- gets called via RPC and calls the rest of the steps
- Tokenization (refer to `src/parser/lexer.ts`) -- splits the program into tokens using Moo.
- Parsing (refer to `src/parser/parser-adapter.ts`) -- converts the tokens into an AST using Nearley.
- Resolution (refer to `src/resolver/resolver.ts`) -- visits every node and checks variable bindings. It also runs the validators on every node.
- Validation (refer to [`docs/parsing/validators.md`](parsing/validators.md)) -- restricts features based on the Python chapter (e.g., for loops banned in chapter 1).
- Execution -- the actual code execution, logically depends on the evaluator used.
- Output -- The outputs and errors are sent via the Conductor framework

_Note: the Wasm compiler uses a different resolver and validator, refer to `src/engines/wasm/builderGenerator.ts`_

## Building the language documentation

The [language documentation](https://docs.sourceacademy.org/python/) is built from this repository. It needs:

- `bash`: known working version: GNU bash, version 5.0.16
- `latexmk`: Version 4.52c
- `pdflatex`: known working versions
  - pdfTeX 3.14159265-2.6-1.40.18 (TeX Live 2017)

To build the documentation, run

```bash
$ git clone https://github.com/source-academy/py-slang.git
$ cd py-slang
$ yarn install
$ yarn jsdoc  # to make the web pages in py-slang/docs/python and the PDF documents
```

**Note:** The documentation may not build on Windows, depending on your bash setup, see the requirements above.

Documentation on the Python libraries are generated from inline documentation in the library sources, a copy of which are kept in `docs/lib/*.js`. The command `yarn jsdoc` generates the documentation and places it in the folder `docs/python`. You can test the documentation using a local server:

```bash
$ cd docs/python;  python -m http.server 8000
```
