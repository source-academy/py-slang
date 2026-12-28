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
change. The ids and the messages are defined once, in `@sourceacademy/common-type-warnings` (the `plugins`
repository), which the frontend uses too. After each chunk the evaluator sends `{ type: "warnings", warnings }` with the warnings of that
chunk and the text of the chunk (lines count from 1, columns from 0); an empty list clears the earlier
ones. The evaluator asks the host to load the web plugin `__type_warnings_plugin_web`, which the frontend has
built in; it shows them in the editor, not as output of the program. A host that does not attach to the
channel never sees them, and the run is the same.

The editor can also ask for a check of its text without a run, while the student types: it sends
`{ type: "check", source }` on the same channel, and the evaluator answers with a `warnings` message whose
text is `source`. Only the latest text is checked: one that arrives while a check runs replaces the one that
was waiting. A text that py-slang cannot parse (half typed) is not checked and leaves the earlier warnings in
place, and the warnings of a chunk that started before such a request do not replace its answer. A check
takes about 30 ms for a short program, 70 ms for 170 lines and 300 ms for 1700 lines, after the worker has
started (about 0.7 s once); the frontend waits for a pause in the typing before it asks.

A program with annotations is also checked against the types of the Source Academy modules that it imports
(`import rune`, `from rune import show`): the checker is given a stub (`rune.pyi`) made from the module's
description by the mapper of Typed Python §4 (`src/typecheck/module-description.ts`; the descriptions are the
temporary ones in `src/typecheck/modules/` until the modules publish their own). A module without a
description, or with one whose stub does not check, stays unresolved: its names have no type and nothing is
reported. A program without annotations is not given stubs, because the loose library gives no types either.

The check is always on. It is not done for the EV3 evaluator, and where there is no web worker (Node).

## Not done yet

* **Warnings that stay while the student types.** The editor shows the warnings of a program while it
  holds the program that was checked, so an edit takes them away until the next check arrives.
* **Annotated course programs** and broken student attempts are not measured: the assessments have few
  annotations.
