/**
 * Where an engine differs from CPython, for small programs of every topic (programs/*.json). The
 * known differences are in baseline.json: this fails for a difference that is not in it, and for a
 * known one that is gone, so that the baseline is always the truth. `yarn probe --update` rewrites it.
 *
 * Runs `dist/repl.cjs` (`yarn build:repl`), and skips itself without it or without `python3`.
 */

import { existsSync } from "fs";
import {
  BASELINE,
  classOf,
  cpythonAvailable,
  ENGINES,
  loadBaseline,
  loadPrograms,
  probe,
  REPL,
} from "./probe";

const ready = cpythonAvailable && existsSync(REPL) && existsSync(BASELINE);
const describeIfReady = ready ? describe : describe.skip;

describeIfReady("the engines against CPython", () => {
  jest.setTimeout(15 * 60_000);

  test("every class is the one in the baseline", async () => {
    const baseline = loadBaseline();
    const programs = loadPrograms();
    const rows = await probe(programs);
    const changes: string[] = [];
    for (const { name } of programs) {
      for (const engine of ENGINES) {
        const got = rows.get(name)!.engines[engine];
        const expected = classOf(baseline[name]?.[engine]);
        if (got.class !== expected) {
          const cpython = rows.get(name)!.cpython;
          changes.push(
            `${name} [${engine}]: ${expected || "not in the baseline"} -> ${got.class}\n` +
              `    CPython: ${JSON.stringify(cpython)}\n    engine:  ${JSON.stringify(got.result)}`,
          );
        }
      }
    }
    expect(changes.join("\n")).toBe("");
  });
});
