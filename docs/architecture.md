# Architecture and program boundaries

This index is for developers who integrate or maintain py-slang. Each link gives the detailed contract or its implementation.

## Execution paths

```mermaid
flowchart LR
  Directory[Language and plugin directories] --> Frontend[Source Academy frontend]
  Frontend -->|Conductor messages| Evaluator[Evaluator worker]
  Evaluator --> Engine[Python engine]
  Evaluator -->|Module values| Modules[Module plugins in the evaluator worker]
  Evaluator -->|Source and diagnostics| Checker[Typed checker workers]
  Engine -->|Serialized steps or snapshots| Tools[Host visualization plugins]
  CLI[CLI and standalone runners] --> Engine
```

The diagram shows logical boundaries. Module plugins and the evaluator share a JavaScript realm; their calls do not necessarily cross a worker boundary.

## Ownership and contracts

| Boundary | Producer and consumer | Contract and owner |
| --- | --- | --- |
| Language selection | The directories describe languages and tools; the frontend selects bundles. | [Language directory](https://github.com/source-academy/language-directory). A tool capability does not specify an engine lifecycle. |
| Host execution | The frontend drives an evaluator through Conductor. | [Evaluator adapters](../src/conductor) own Python setup, output, errors, input, and pending work. [Conductor](https://github.com/source-academy/conductor) owns the shared protocol. |
| Python execution | An adapter supplies a program to an engine. | [Engines](../src/engines) own language semantics and execution state. The [runner](../src/runner.ts) and [CLI](../src/repl.ts) provide standalone paths. |
| Module loading | An evaluator requests a module plugin. | [Module-loader plugin](https://github.com/source-academy/plugins/tree/main/src/runner/module-loader) owns loading. The requesting evaluator supplies its data handler. |
| Module values | A module and Python exchange protocol values. | [Data handler](../src/modules/dataHandler.ts) owns identifiers and stored values. Engine converters own Python representations. The [py2js contract](../src/engines/py2js/README.md) gives its conversion rules. |
| Static types | A typed evaluator submits source to the checker. | [Checker](../src/typecheck/checker.ts), [client](../src/typecheck/client.ts), and [loader](../src/typecheck/loader.ts) own checking, worker messages, and browser startup. |
| Module descriptions | A description supplies export types to the checker. | [Description mapper](../src/typecheck/module-description.ts) owns Python stubs. [Temporary descriptions](../src/typecheck/modules/index.ts) cover seven modules. |
| Stepper display | A language runner sends steps and a syntax profile to the host. | [Python stepper](../src/conductor/stepper) owns reductions and Python syntax. [Shared plugins](https://github.com/source-academy/plugins/tree/main/src/common/stepper) own the display protocol. |
| CSE display | The Python machine supplies serialized snapshots to the host. | [Python serializer](../src/conductor/plugins/PyCseMachinePlugin.ts) owns Python state conversion. [Shared protocol](https://github.com/source-academy/plugins/tree/main/src/common/cse-machine) describes control, stash, and environments. |
| Native execution | The PVML compiler supplies bytecode to an interpreter. | [PVML runner](../src/pvml-runner.ts) and [Pynter adapter](../src/conductor/PyPvmlPynterEvaluator.ts) connect to their runtime. Compiler and runtime instruction sets must agree. |
| Raw CSE embedding | An external consumer drives machine exports. | [Package exports](../src/index.ts) expose engine-specific state. [Robot simulation work](https://github.com/source-academy/modules/issues/1003) tracks that consumer boundary. |

Module identifiers belong to the data handler that allocated them. Keep a closure, array, pair, or opaque handle with that handler.
The adapter combines its evaluator and handler for the module loader; [the composition](../src/conductor/GenericDataHandler.ts) is an implementation detail.

Shared viewers do not execute Python. Another language needs its own step producer or state serializer for the shared display contract.
Raw CSE stepping is a Python engine API; the directory's CSE capability does not provide a language-neutral scheduler.

Each [stepper node](../src/conductor/stepper/ast.ts) has a fixed tag and typed child fields.
Host metadata can accompany the node without replacing those fields.

## Sessions and failure handling

- The [py2js session](../src/engines/py2js/index.ts) keeps globals across chunks and uses dual compilation. Its synchronous one-shot API remains separate.
- The [WASM session](../src/engines/wasm/session.ts) owns persistent globals and module handles. The browser adapter creates a new session for file execution.
- The [lazy checker](../src/typecheck/loader.ts) keeps accepted chunks for recovery. A failed checker must not cause unchecked program execution.
- Checker download and initialization each have a 30-second deadline. Failed startup terminates its workers. Each worker adapter releases its blob URL after its first event or termination.
- Standalone runners have no Conductor module loader. See [headless behavior](../README.md#running-the-standalone-cli-repl) for the documented host-service limits.

## Known integration limits

Local-file imports use a [source transform](../src/modules/localImports.ts). Each imported file becomes a function, and exports pass through linked lists.
This needs chapter 2 or later. External imports share the flattened outer scope, and conflicting aliases from different modules are rejected.
An unassigned conditional export can fail while the export list is built. Diagnostics for local files use positions in the flattened text.
These are limits of the implemented folder model; a different namespace or export policy needs a language-contract decision.

The browser checker uses a fixed publication URL. It does not yet bind the checker artifact to an evaluator release.
Module descriptions also do not yet follow the selected executable module release. The [typed Python status](typed-python-4.md) records implemented work and remaining limits.

The package still depends on Conductor 0.x. [Conductor 1.0 migration](https://github.com/source-academy/py-slang/issues/687) remains separate work.
Do not assume the newer protocol is active from its design documents alone.

## Architectural decisions

Feature documents contain plans, implementation details, and accepted decisions. Use their status statements and linked tracking issues to distinguish those states.
The [typed module description design](https://github.com/source-academy/modules/issues/996) is one shared decision with its own owner and tracking issue.

A general maintainer decision process still needs an authoritative location and owner.
