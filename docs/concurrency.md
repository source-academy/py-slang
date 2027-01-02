# Python §3 Concurrent

Python §3 with threads, for section 3.4 of SICPy. It follows
[Scheme §3 Concurrent](https://github.com/source-academy/scm-slang/blob/main/docs/concurrency.md).
The language is specified in `docs/specs/python_concurrency.tex`; this page is about the
implementation.

## Names

The names `concurrent_execute` and `test_and_set` are those of the book. `concurrent_execute`
returns `'all threads terminated'`, which the book's programs print. The others are the Scheme names
in Python spelling: `without_interrupts`, `yield_current_thread`, `schedule_seed` and
`set_schedule_seed`.

## Machine

A thread has its own control, stash and environment stack. The frames on the environment stacks are
shared, so threads see each other's assignments.

`Scheduler` (`src/engines/cse/scheduler.ts`) owns the threads. A `Context` that has one runs Python
§3 Concurrent. After each step, the loop of the interpreter calls `Scheduler.advance`, which puts the
registers of the thread that steps next into the context. The queue is round-robin, and a turn is a
random number of steps from 1 to 20. Without a scheduler, the loop is as before.

Reading a variable, applying an operator and assigning are separate steps, so `x = x * x` can be
interrupted between them.

- `concurrent_execute` adds the threads and blocks its own until they have finished.
- `without_interrupts` pushes the call, and below it an `EndAtomic` instruction. The scheduler does
  not switch in between.
- `test_and_set` is atomic because a predeclared function runs in one step.

The library functions that call functions (`map`, `for_each`, the stream functions) are written in
Python and run on the machine, so a thread can be interrupted in them. A function that a module calls
runs on the control of the thread that called the module, and can be interrupted too. All threads
wait while a module or the input is awaited.

## Schedules

The seed of a run is random unless `set_schedule_seed` sets it. Numbers are drawn only while there is
more than one thread, so the same seed gives the same schedule wherever the threads start.

The book's mutex waits by trying again, so a deadlock is a loop. While there are threads, the run
stops after 10 million steps with an error that says that a deadlock is possible.

## CSE machine tab

`PyConcurrentEvaluator3` does not open it: a snapshot shows one control, stash and environment, and
here each thread has its own.

## Tests

`src/tests/concurrency.test.ts` runs the programs of section 3.4.2 over many seeds and checks that
they give exactly the outcomes that the book lists.
