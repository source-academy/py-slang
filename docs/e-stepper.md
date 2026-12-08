# The environment stepper ("e-stepper")

Status: design note, draft. Tracking project: **e-stepper** (source-academy GitHub organization).

For students: [the environment stepper, a guide](md/README_ESTEPPER.md), published at <https://docs.sourceacademy.org/python/e-stepper/>.

## Motivation

In CS1101S, the substitution model stops working at SICPy §3.1, where assignment and local state
appear. The course then switches to the environment model, visualized by the CSE machine. As a
mental model, the CSE machine is complete but tedious: the program disappears into a control stack
of instructions, and the stash holds intermediate values far from where they are used.

The e-stepper keeps the substitution stepper's picture of computation: the program itself is
rewritten, one subexpression or statement at a time, so the shape of a recursive or iterative
process stays visible. It adds just one thing, enough to handle state:

- **Every part of the program under evaluation has an environment** in which it looks up names.
- **Environments and data structures are drawn as in the CSE machine visualization**, and the
  program refers into that drawing: environment annotations on function bodies being evaluated, and
  references to heap objects (function objects, lists).

Calls no longer substitute arguments into bodies. A call `f(3)` creates a frame binding the
parameters and steps to the body *annotated with that frame*. Names are looked up, assignments
change frames, and lists are mutable objects that the program points to.

This is reduction semantics with environments (cf. Curien's λρ-calculus). Biernacka and Danvy showed
that such calculi correspond mechanically to environment machines like CEK. The CSE machine is
essentially this model with the program pulled apart into control and stash. So the e-stepper and
the CSE machine describe the same computations and should agree on every result.

Scope: Python §3 first, then §4. It is offered alongside the CSE machine visualization, as a separate
tool (its own side-content tab), selected like the Stepper and the CSE machine.

## Configurations

A step shows a configuration ⟨P, Σ⟩:

- **P**, the program term: the remaining program, in which
  - values are primitives (int, float, complex, bool, str, `None`), shown inline as in the stepper,
    or **references** `Ref(#k)` to heap objects,
  - a function body (or lambda body) under evaluation is wrapped as **`EnvBlock(E, body)`**: the
    body is evaluated in environment `E`.
- **Σ**, the store:
  - **frames** `E = { name ↦ value | unassigned }` with a parent frame (the parent of the global frame `G` is the built-ins
    environment `B`, which has none),
  - **heap objects**:
    - function objects `Fn(name?, params, body, E)`, where E is the defining environment,
    - lists `List[v₀, …, vₙ₋₁]`. Pairs are 2-element lists, as in py-slang's CSE machine.

The **current environment** of a redex is the environment of its nearest enclosing `EnvBlock`, or `G`
outside every `EnvBlock`. This is the only place environments appear in the program: annotating
every subexpression would make the display unreadable, and subterms inherit their block's
environment.

Builtins (`print`, `pair`, `math_sqrt`, …) and the library functions written in Python (`map`, …) live
in the built-ins environment `B`, the parent of `G` and the root of every chain of frames. As in the
CSE machine visualization, it is not drawn, and a built-in value is shown by its name. Names resolve
by Python's LEGB rule: local, enclosing, global, built-in (see `docs/specs/python_4_estepper.tex`).

## Initial configuration

`G` starts empty and grows: a global binding appears when its first assignment (or `def`, `for`
target, import) executes. This matches the CSE machine, which never pre-allocates module bindings
(`pyGetGlobalVariable` in `src/engines/cse/utils.ts`), and it matters for a program that shadows a
built-in later, such as `print(1); print = 0`: the first `print` must still find the built-in in `B`.
The assignment does not change `B`: as in Python, it creates a binding in `G` that shadows the
built-in from then on, so `p = print; print = 0; p(print)` prints `0`, and `print(3)` is then a
`TypeError`.
Function frames, by contrast, are created with all their locals present but unassigned (see the
call rule). P is the program's statement list, evaluated in `G`.

## Reduction rules

Evaluation order, short-circuiting (`and`, `or`, conditional expressions), `if`/`while`/`for`
unrolling, `break`/`continue`, primitive operators and built-in calls are as in the current stepper
(`src/conductor/stepper/reduce.ts`). The stepper rejects the identity operators (`src/conductor/stepper/preprocess.ts`), so
the e-stepper defines `is` and `is not` itself (see the table). The membership operators `in` and
`not in` are not part of Python §3 or §4. Only the rules involving names, functions and data change. E
always denotes the current environment of the redex.

A `while` loop unfolds by the textbook rule before its test is evaluated:
`while test: body` becomes `if test: (body; while test: body)`. The loop stays in the program, in
full, while the test is evaluated, so the program and the environment always hold all that is
needed to continue by hand.

| Redex (in E) | Contractum | Store effect |
|---|---|---|
| name `x` | the value bound to `x`, found by walking from E toward `G`, then builtins. Respects `global`/`nonlocal` (see below) | none. The first frame that has `x` decides; if `x` is unassigned there, the error is `UnassignedLocalError` when that frame is E's own, and `NameError` ("cannot access free variable") when it is an enclosing function's frame, as in the CSE machine (`pyGetVariable`). No frame and no builtin: `NameError` |
| `lambda ps: e` | `Ref(#k)` | allocate `#k = Fn(ε, ps, e, E)` |
| `def f(ps): body` (statement) | statement removed | allocate `#k = Fn(f, ps, body, E)`; bind `f ↦ Ref(#k)` in the frame `f` belongs to |
| `Ref(#k)(v₁, …, vₙ)` with `#k = Fn(_, ps, body, E')` (the body of a lambda `e` is the statement `return e`) | `EnvBlock(E'', body)` | new frame `E''`, parent `E'`, binding `psᵢ ↦ vᵢ` (rest parameters: a new list), plus every name the body assigns, unassigned |
| `EnvBlock(E'', return v; …)` | `v` | none (the frame stays in Σ) |
| `EnvBlock(E'', return Ref(#k)(v₁, …, vₙ); …)` (a tail call, also in a lambda body, and a `return` inside a loop) | `EnvBlock(E₃, body)`, replacing the caller's block | as for a function application; `E''` is left in Σ, garbage unless referenced |
| `EnvBlock(E'', ε)` (body finished) | `None` | none |
| `x = v` (statement) | statement removed | rebind `x` in its frame (see scoping) |
| `[v₁, …, vₙ]` | `Ref(#k)` | allocate `#k = List[v₁, …, vₙ]` |
| `Ref(#k)[i]` | element `i` of `#k` | none. Bad index or type: `IndexError`/`TypeError` as in CSE |
| `Ref(#k)[i] = v` (statement) | statement removed | `#k[i] := v` |
| `pair(a, b)`, `llist(…)`, `stream(…)` | `Ref(#k)` (outermost cell) | allocate the cells |
| `set_head(Ref(#k), v)`, `set_tail(…)` | `None` | `#k[0] := v` / `#k[1] := v` |
| `v is w`, `v is not w` | `True` iff same primitive value or same reference (negated for `is not`), as in the CSE machine (`pyIdentical`) | none |

**Frames without bindings are not drawn.** A call of a function with no parameters and no locals
creates a frame with no bindings. As in the course's environment diagrams, such a frame is not drawn
(the global frame, empty at the start, is the exception), so it has no name of its own: wherever it
is shown, in the program's `EnvBlock`, in the explanations and as the parent of a drawn frame or of a
function object, it is replaced by the nearest enclosing frame that is drawn, `Global` for
`z = 1; def f(): return z; f()`. Looking a name up from such a frame is the same as from the frame it
extends, so the label says where the name is found. A frame's bindings exist from its creation (the
locals are unassigned), so this never changes during the call. Frames are numbered `E1`, `E2`, … in the
order in which a drawn frame is created, with no gaps.

A statement sequence inside an `EnvBlock` reduces statement by statement, exactly like the current
stepper's block expression for a multi-statement `def`. When a statement is consumed, it disappears.

**Scoping**: the frame a name `x` belongs to (for both lookup and assignment) is decided statically,
by Python's rule, as the CSE machine and the current stepper already do (py-slang#447):

- if the function declares `global x`, it is `G`,
- if it declares `nonlocal x`, it is the nearest enclosing function frame that binds `x`,
- otherwise, if the function assigns `x` anywhere (or it is a parameter), it is the function's own
  frame,
- otherwise, lookup walks the parent chain.

**Builtin calls** reuse the stepper's `applyBuiltin`, except that list-producing and list-consuming
built-ins operate on heap objects instead of list literal nodes.

## Display conventions

- **Environment blocks**: an `EnvBlock` renders as its body, surrounded by a thin coloured bracket
  carrying the frame's label (`E3`). The frame in the environment diagram carries the same label and
  colour. Nested blocks show the call stack as nesting; the innermost block is the active frame,
  highlighted in the diagram.
- **References**: in the first version, a reference is a small labelled badge in the program (`#7`).
  The heap object in the diagram carries the same badge. A reference to a function object is its
  badge too, not the name it was defined with: after `W1 = make_withdraw(100)` the name `withdraw`
  says nothing about what `W1` holds, and two calls give two objects of the same name. The name and
  parameters are in the badge's tooltip. Arrows from the program into the diagram, under the host's
  "Filter Arrows" menu as "From program", start at the badge.
- **Lookups are explicit**: every name in the program is replaced by its value in a step of its own
  ("Looked up balance in frame E1: 100"), left to right, and the diagram highlights the binding that
  was read. Only names of built-ins and library functions, which no drawn frame binds, are looked up
  as part of the step that uses them.
- **Garbage**: frames and objects no longer reachable from P (through `EnvBlock`s and `Ref`s) or `G`
  are greyed out, not removed. This makes the result of a returning call visible: its frame stays
  alive if a returned function object still points to it, and becomes garbage otherwise.
  What is garbage stays garbage, so a frame or an object is in the `frames` and `heap` of the step in
  which it becomes garbage, and in none of the steps after it: a host works out the whole store at
  a step from that step and the ones before it (the web plugin's `storeAt`: the latest version of
  each frame and object, those not in the step itself being garbage). Repeating them in every step
  would make the steps of a loop that makes a frame in each iteration grow with the square of their
  number, and a run of 100000 steps crashed the browser tab (py-slang#611). The CSE snapshot of a
  step leaves garbage frames out as well (the host takes them from the earlier snapshots), but it
  holds the garbage objects that no frame holds itself, in the heap of the frame they were made in;
  it keeps the newest `200000 / stepLimit` of them (at least 10; `unreachableLimit`), so a run of the
  default 1000 steps loses none. A browser kills a tab whose JavaScript heap reaches its limit (a
  fatal error that cannot be caught; the limit depends on the device, the browser and what else
  runs), so a run ends before that: every 64 contractions it reads the heap use and limit that the
  host reports (`HeapProbe`; Chrome's `performance.memory`, in a page or a worker), and it ends
  with the step "Maximum size of the steps exceeded: they use too much memory", as it ends at the
  step limit, once the heap passes 60% of the limit (`HEAP_FRACTION`; the page holds a second copy
  of the steps). Where the host reports nothing (Firefox, Safari, Node), it ends when the JSON of
  the steps passes `FALLBACK_STEPS_SIZE` characters (64 million; about 650 MB of heap).
  The steps also have to go to the page: `postMessage` copies a program nested deeper than the stack
  can take (the program of a step is as deep as the calls waiting for their result) only up to a
  depth, and fails with "Maximum call stack size exceeded" (py-slang#610). `getEStepperSteps` therefore
  tries the deepest step as the message it is sent in (`sendableSteps`; a `MessageChannel` that
  never reads, which serializes as the send does), and, if it cannot be sent, cuts the run at the
  last step that can, with the `RecursionError` steps, as when the stack runs out in the run itself.
- **Frame layout and heap drawing** follow the CSE machine visualization: frames as labelled boxes
  with bindings and a parent arrow, function objects as double circles pointing to their environment,
  lists as box-and-pointer diagrams.

## Worked example: `make_withdraw` (SICPy 3.1.1)

```python
def make_withdraw(balance):
    def withdraw(amount):
        nonlocal balance
        if balance >= amount:
            balance = balance - amount
            return balance
        else:
            return 'Insufficient funds'
    return withdraw

W1 = make_withdraw(100)
W1(50)
```

Initially, `G` is empty.

1. The `def make_withdraw` statement is consumed: `#1 = Fn(make_withdraw, [balance], …, G)`, and
   `G` gains the binding `make_withdraw ↦ #1`.
2. `W1 = make_withdraw(100)`: `make_withdraw` is looked up in G (`#1`), then the call is a step.
   New frame `E1 = { balance: 100, withdraw: unassigned }`, parent G. The program becomes
   `W1 = EnvBlock(E1, def withdraw…; return withdraw)`.
3. Inside E1, `def withdraw` is consumed: `#2 = Fn(withdraw, [amount], …, E1)`, `withdraw ↦ #2` in E1.
4. `return withdraw` looks up `withdraw` in E1 and returns: `W1 = #2` (`Ref(#2)`, shown as the badge
   `#2`).
5. `W1 = Ref(#2)` is consumed: `G` gains `W1 ↦ #2`. E1 stays alive, since #2 points to it.
6. `W1(50)`: new frame `E2 = { amount: 50 }`, parent **E1** (the defining environment of #2, not the
   caller's). The program becomes `EnvBlock(E2, if balance >= amount: …)`. E2 has no binding for
   `balance`: `nonlocal balance` decided that when `withdraw` was defined, and the enclosing frame
   that has it, E1, is in the environment already, so the declaration is not in the body. (A
   `global` declaration, which holds for the whole body wherever it stands, is taken out of the
   body at each call and put at its front, once, and stays in view; neither kind is a statement that
   runs.)
7. `balance >= amount` evaluates in E2: `balance` is looked up and found in E1 (100), then `amount`
   in E2 (50), each in a step of its own; `100 >= 50` gives `True`; the `if` takes its first branch.
8. `balance = balance - amount`: the right-hand side reduces to `50`. Because of `nonlocal balance`,
   the assignment rebinds `balance` **in E1**: this is the step the substitution model cannot
   express.
9. `return balance` gives `50`; the `EnvBlock` disappears. E2 becomes garbage; E1 does not.

A second call `W1(50)` would create `E3` with parent E1 and find `balance` = 50 there. That is the
point of §3.1, now visible on one screen.

## Architecture

| Repo | Work |
|---|---|
| plugins | `common-e-stepper` (protocol), `runner-e-stepper` (runner base class), `web-e-stepper` (a self-contained host plugin that renders its own tab: the program pane reuses the stepper's profile-driven renderer, and the environment pane draws frames and heap with Konva) |
| plugin-directory (since December 2026 part of language-directory) | register `e-stepper` so `hostLoadPlugin("e-stepper")` resolves to the web bundle |
| py-slang | the e-stepper engine (`src/conductor/estepper/`), `PyEStepperEvaluator3`/`4`, a `--engine estepper` CLI text mode, tests |
| language-directory | `EvaluatorCapability.E_STEPPER`, evaluators `python3EStepper`/`python4EStepper` |
| frontend | treat the `e-stepper` capability as a tool evaluator (hidden from the dropdown, selected by its tab) |

The engine is separate from both the substitution stepper (`src/conductor/stepper/`) and the CSE
machine (`src/engines/cse/`). It reuses the stepper's `translate.ts`, `syntaxProfile.ts` (extended),
built-ins and module interop, and its step-driver shape.

The web plugin is self-contained, like the Stepper and the Data Visualizer, rather than abstract like
the CSE machine plugin: the frontend's CSE `Layout` is tied to js-slang's types and to control and
stash, and a self-contained plugin keeps the frontend language-agnostic.

### Protocol (`@sourceacademy/common-e-stepper`)

Extends the stepper protocol (`@sourceacademy/common-stepper`) and reuses the CSE machine's frame
types (`@sourceacademy/common-cse-machine`), so frames look the same in both tools:

```ts
export const E_STEPPER_CHANNEL_ID = "__e_stepper";
export const RUNNER_ID = "__runner_e_stepper";
export const WEB_ID = "__web_e_stepper";
export const E_STEPPER_DIRECTORY_ID = "e-stepper";

/** A heap object the program or a frame refers to. */
export type HeapObject =
  | { kind: "function"; id: string; name?: string; params: string[]; envId: string; source: string }
  | { kind: "list"; id: string; elements: EStepperValue[] };

/** A value in a frame binding or a list element. */
export type EStepperValue =
  | { kind: "primitive"; display: string; label: string }
  | { kind: "ref"; id: string }
  | { kind: "builtin"; name: string }
  | { kind: "unassigned" };

export interface EStepperFrame {
  id: string;                 // e.g. "E3", stable for the run
  name: string;               // "global", or the function name
  parentId: string | null;
  bindings: { name: string; value: EStepperValue }[];
  isActive: boolean;          // frame of the current redex
  isGarbage: boolean;
}

export interface EStepperStep extends SerializedStepperStep {
  // `ast` may contain the node types EnvBlock { envId, body } and Ref { objectId }
  frames: EStepperFrame[];
  heap: HeapObject[];
  /** Bindings read by this step's lookup, for highlighting. */
  lookups?: { frameId: string; name: string }[];
}
```

The `SyntaxProfile` gains two template parts: `{ envBlock: "body", envProp: "envId" }` renders a
bracketed, labelled block, and `{ ref: "objectId" }` renders a reference badge.

Whether frames reuse `CseSerializedEnvFrame` directly or the simpler `EStepperFrame` above is decided
in the protocol issue. Reuse is better if the CSE machine's frame drawing could ever be shared;
otherwise the simpler shape wins.

## Testing

- Unit tests per reduction rule, on small programs.
- **Differential tests against the CSE machine**: the e-stepper's final output (and error kind) must
  equal the CSE machine's for every program in the existing §3/§4 test corpus.
- Golden step sequences (via the CLI text mode) for the teaching examples: `make_withdraw`, the
  counter, the bank account, mutable lists with `set_head`/`set_tail`, and a stream.

## Plan

1. This design note.
2. plugins: `common-e-stepper` and `runner-e-stepper`, published.
3. py-slang: the engine for §3, CLI text mode, tests.
4. plugins: `web-e-stepper`; plugin-directory registration (the plugin directory has since been merged into language-directory).
5. language-directory, then frontend (reviewed version bumps).
6. §4 (`parse`, `tokenize`, `apply_in_underlying_python`).
7. Polish: arrows from the program into the diagram, collapsing finished frames.

Steps 2–4 are the critical path to a first classroom-usable version. The course is already in
chapter 3, so this is run as a live experiment: release early, observe, adjust.

## Open questions

- How big do programs get before the program pane or the diagram becomes unreadable? Collapsing
  finished `EnvBlock`s (and old frames) is likely needed early.
- `while` and `for` loops in a frame-based world: does unrolling still read well when the loop body
  assigns to the frame instead of substituting?
- Do students need to see the built-ins frame at all? (Proposed: no.)
- Step limit: reuse the frontend's Step Limit control, as the stepper and CSE machine do.
