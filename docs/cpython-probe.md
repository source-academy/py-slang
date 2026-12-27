# The CPython probe

Chapters 3 and 4 are meant to behave like CPython wherever the sublanguage allows a program. The probe
runs small programs on CPython and on every engine (`cse`, `pvml`, `py2js`, `wasm`, `estepper`) of
chapter 4 and says where an engine's output differs. The programs are in `src/tests/cpython-probe/programs/`,
one file per topic, each a list of `{ "name", "code" }`.

## Classes

For each program and engine:

- `same`: the output is CPython's, and the program fails exactly when CPython's fails (the message is not
  compared: it differs between engines and between versions of CPython);
- `rejected`: the engine refuses a program that CPython runs, with a message about names, types or the
  sublanguage. Probably the restriction of a chapter;
- `DIFF`: anything else. A bug, or a difference that has to be explained.

For the wasm engine, whose `print` takes one argument, a top-level `print(a, b)` is split into one print per
argument and the output is compared by words.

## Running it

`yarn build:repl` first (the probe runs `dist/repl.cjs`), and `python3` must be on the path (CI uses 3.12).

- `yarn probe` prints the table; `yarn probe floordiv` runs only the programs whose name contains the text;
  `yarn probe --json report.json` also writes CPython's answer and each engine's answer for every program.
- `yarn test src/tests/cpython-probe` compares the classes with `src/tests/cpython-probe/baseline.json` and
  fails for a program that is not in it, for a class that changed, and for a difference that is gone. It
  skips itself without `python3` or `dist/repl.cjs`. It runs in CI with the other tests.

## The baseline

`baseline.json` holds the class of every program on every engine, so that the test fails only for a *new*
difference. When a difference is fixed, or a program is added, run `yarn probe --update` and commit the
change. A class may be followed by the issue that explains it (`"DIFF #801"`): `--update` keeps it for as long
as the difference remains. The differences found so far are listed by cause in #801.

## Not yet

A random part (the arithmetic fuzzer of `src/tests/full-estepper/arithmetic-fuzz.test.ts` over all engines),
filtering of programs that a chapter below 4 cannot express, and a comparison of error kinds (the engines
name them differently, and `pvml` does not name them).
