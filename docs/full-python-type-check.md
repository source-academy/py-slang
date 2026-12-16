# The type check of Full Python

Issue #632. Full Python programs are checked with pyright (the checker of Python §4 Typed), as advice
only: a program that CPython runs runs here, so every finding is a warning ("Type warning: …") and
never stops or delays a run.

## What is checked, and against what

* **Pyright's `standard` mode**, with `reportMissingImports`, `reportMissingModuleSource` and
  `reportRedeclaration` off (`src/typecheck/full-config.ts`): Pyodide provides packages that typeshed has
  no stubs for, and a name can be defined twice. `# type: ignore` and `# pyright: ignore` work. Hints
  (an unused import, an unused parameter) are not shown.
* **The whole standard library of typeshed** and CPython's `builtins.pyi`, with one change: `[None] * n`
  has the type `list[Any]` (`patchFullBuiltins`), because `rows = [None] * n` followed by
  `rows[i] = [...]` is common, correct code that pyright would otherwise report on every line.
* **The library of Source Academy** is `src/typecheck/prelude.pyi`, as in Python §4 Typed, for a program
  that has a type annotation (`hasTypeAnnotations`). A program without annotations is checked against
  `loosenPrelude(prelude)`: the same names and arities, with every parameter and result `Any`. Pyright
  infers types from dynamic code (a pair used as a list, a tree made of `llist`s) that correct programs do
  not satisfy; with the loose library it still reports a name that is not defined, a call with the wrong
  number of arguments, and `1 + "x"`.

## Why these settings

Measured on 263 correct, unannotated solutions of CS1101S assessments, and on 8 annotated programs with
37 planted mistakes (see #632 and #760): with the defaults above, about 96 % of the course programs have no
warning once the EV3 builtins are declared (the rest are broken sources and one `table = None` idiom),
and all 37 planted mistakes in annotated programs are found. The strict library on unannotated programs
gave warnings on about 20 % of them.

## The pieces

* `src/typecheck/bundler/full.ts` builds two workers, `dist/FullPythonChecker.js` (the strict library) and
  `dist/FullPythonCheckerLax.js` (the loose one), about 1.1 MB each when compressed. `yarn build:typecheck`
  builds them with the worker of Python §4 Typed, and `build-deploy.yml` publishes `dist/`.
* `FullPythonChecker` starts the worker that a program needs, when it needs it. `LazyFullChecker` is what an
  evaluator uses: it gives no warnings if the worker cannot be started or fails, and starts it again next time.
* `PyodideEvaluatorFull` checks each chunk beside the run, together with the chunks before it, and
  publishes the warnings of the chunk.

## Showing the warnings

`TypeWarningsPlugin` (`src/conductor/plugins/TypeWarningsPlugin.ts`) is a runner plugin with one channel,
`__type_warnings_channel__`, as the plugins of the autocomplete and of EV3 are: the conductor needs no
change. After each chunk the evaluator sends `{ type: "warnings", warnings }` with the warnings of that
chunk (lines count from 1, columns from 0); an empty list clears the earlier ones. The editor shows them
as squiggles and gutter markers, not as output of the program, if a host plugin listens on the channel.
A host that does not attach to it never sees them, and the run is the same.

The check is always on. It is not done for the EV3 evaluator, and where there is no web worker (Node).

## Not done yet

* **The editor side.** A plugin of the frontend that attaches to the channel and shows the warnings. It
  checks a chunk when the program is run, not while the student types.
* **Stubs of the Source Academy modules** for annotated programs that call them (an unresolved import is
  no warning, and its names have no types).
* **Annotated course programs** and broken student attempts are not measured: the assessments have few
  annotations.
