# py-slang

`py-slang` is a Python implementation developed specifically for the Source Academy online learning environment. Unlike previous versions where Python was treated as a subset within [js-slang](https://github.com/source-academy/js-slang), py-slang now stands as an independent language implementation. It features its own parser, csemachine, and runtime, designed to process a tailored subset of Python for educational purposes.

It contains multiple [engines](https://github.com/source-academy/py-slang/tree/main/src/engines) including the CSE machine, a WASM compiler and a PVML compiler.

## Build and test

Building needs Node 24 (the version in `.node-version`; see the [Node.js version](https://docs.sourceacademy.org/developer/node-version) page).

```shell
yarn install
yarn build        # asks which evaluator to build; --all builds every one
yarn dev          # the same, then rebuilds on every change
yarn test
```

After changing the AST definitions in `generate-ast.ts`, run `yarn regen`; after changing the grammar in `python.ne`, run `yarn compile-grammar`.

## Documentation

- [Working on py-slang](docs/development.md): the evaluators, the command line, the test suites and how a program is evaluated.
- [Architecture and boundary index](docs/architecture.md): runtime ownership, shared contracts, and known integration limits.
- [The Python languages](https://docs.sourceacademy.org/python/).
- [`sourceacademy-sicp`](python/README.md): the standard library for plain CPython, in [`python/`](python/).

## Acknowledgements

This project adapts the `Conductor Interface` from [source-academy/conductor](https://github.com/source-academy/conductor), which is part of the Source Academy ecosystem.

Specifically, all files under the following folders are derived from the conductor repository:

- `src/conductor/`
- `src/common/`
- `src/conduit/`

All credits go to the original authors of the Source Academy Conductor Interface.
