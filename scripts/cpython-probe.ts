/**
 * Prints the table of where each engine differs from CPython (see src/tests/cpython-probe/probe.ts).
 *
 *   yarn probe                  the table
 *   yarn probe --update         also rewrites the baseline (src/tests/cpython-probe/baseline.json)
 *   yarn probe --json file      also writes every answer to file
 *   yarn probe <text>           only the programs whose name contains the text
 */

import { writeFileSync } from "fs";
import {
  classOf,
  ENGINES,
  loadBaseline,
  loadPrograms,
  probe,
  saveBaseline,
  type Baseline,
} from "../src/tests/cpython-probe/probe";
import { existsSync } from "fs";

async function main() {
  const args = process.argv.slice(2);
  const update = args.includes("--update");
  const jsonAt = args.includes("--json") ? args[args.indexOf("--json") + 1] : undefined;
  const filter = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--json");
  const programs = loadPrograms().filter(p => !filter || p.name.includes(filter));
  const rows = await probe(programs);

  console.log("program".padEnd(34) + ENGINES.map(e => e.padEnd(10)).join(""));
  const totals = Object.fromEntries(ENGINES.map(e => [e, { same: 0, rejected: 0, DIFF: 0 }]));
  for (const { name } of programs) {
    const row = rows.get(name)!;
    console.log(name.padEnd(34) + ENGINES.map(e => row.engines[e].class.padEnd(10)).join(""));
    for (const e of ENGINES) totals[e][row.engines[e].class]++;
  }
  console.log(totals);

  if (jsonAt) {
    writeFileSync(
      jsonAt,
      JSON.stringify(
        Object.fromEntries(programs.map(p => [p.name, { code: p.code, ...rows.get(p.name)! }])),
        null,
        1,
      ),
    );
  }
  if (update) {
    const old: Baseline = existsSync("src/tests/cpython-probe/baseline.json") ? loadBaseline() : {};
    const baseline: Baseline = filter ? { ...old } : {};
    for (const { name } of programs) {
      baseline[name] = Object.fromEntries(
        ENGINES.map(e => {
          const got = rows.get(name)!.engines[e].class;
          const before = old[name]?.[e];
          // keeps the issue of a difference that is still one
          return [e, before && classOf(before) === got ? before : got];
        }),
      );
    }
    saveBaseline(baseline);
    console.log("baseline written");
  }
}

void main();
