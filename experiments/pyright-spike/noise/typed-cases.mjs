// Checks noise/typed-cases/*.py: `# E` marks a line that must get an error, `# E?` one that may.
// Any other error is a false positive. The library is Typed §4's prelude (noise/prelude.pyi), or,
// with SICP_DIR set, the unannotated `sicp` package as source.
import { readFileSync, readdirSync } from "node:fs";
import { createChecker } from "../client.mjs";

const orig = readFileSync(new URL("../build/builtins.orig.pyi", import.meta.url), "utf8");
const mul = "    def __mul__(self, value: SupportsIndex, /) -> list[_T]:";
if (orig.split(mul).length !== 2) throw new Error("list.__mul__ not found in builtins.orig.pyi");
const builtins = orig.replace(
  mul,
  "    @overload\n    def __mul__(self: list[None], value: SupportsIndex, /) -> list[Any]: ...\n    @overload\n" + mul,
);
const rules = {
  reportMissingImports: "none",
  reportMissingModuleSource: "none",
  reportRedeclaration: "none",
  ...JSON.parse(process.env.RULES ?? "{}"),
};
const files = { "/typeshed-fallback/stdlib/builtins.pyi": builtins };
const SICP = process.env.SICP_DIR;
if (SICP) for (const f of readdirSync(SICP).filter(f => f.endsWith(".py"))) files[`sicp/${f}`] = readFileSync(`${SICP}/${f}`, "utf8");
else files["__builtins__.pyi"] = readFileSync(new URL("./prelude.pyi", import.meta.url), "utf8");
const cfg = { typeCheckingMode: "standard", pythonVersion: "3.13", ...rules };
const make = prelude => createChecker({ files: { ...files, "__builtins__.pyi": readFileSync(new URL(prelude, import.meta.url), "utf8") }, config: cfg });
const strict = SICP ? await createChecker({ files, config: cfg }) : await make("./prelude.pyi");
// MODE=strict (default) | lax | auto: auto uses the lax prelude for programs without annotations.
const mode = process.env.MODE ?? "strict";
const lax = mode === "strict" || SICP ? null : await make("./prelude.lax.pyi");
const annotated = text => /^\s*def\s.*\)\s*->|^\s*def\s+\w+\([^)]*\w\s*:\s*[\w\[]|^[A-Za-z_]\w*\s*:\s*[A-Za-z_]/m.test(text);

const dir = new URL("./typed-cases/", import.meta.url);
let hit = 0, missed = 0, optHit = 0, optMiss = 0, fp = 0;
for (const name of readdirSync(dir).filter(f => f.endsWith(".py")).sort()) {
  const lines = readFileSync(new URL(name, dir), "utf8").split("\n");
  const must = new Set(), may = new Set();
  lines.forEach((l, i) => {
    const m = l.match(/#\s*(E\?|E)(\s|$)/);
    if (m) (m[1] === "E" ? must : may).add(i + 1);
  });
  const text = lines.join("\n");
  const checker = mode === "lax" || (mode === "auto" && !annotated(text)) ? lax : strict;
  const { diagnostics } = await checker.check(name, (SICP ? "from sicp import *\n" : "") + text);
  const got = new Map();
  for (const d of diagnostics.filter(d => d.severity <= 2)) {
    const ln = d.range.start.line + (SICP ? 0 : 1);
    got.set(ln, [...(got.get(ln) ?? []), `${d.code ?? "syntax"}: ${d.message.split("\n")[0].slice(0, 110)}`]);
  }
  console.log(`\n── ${name}`);
  for (const ln of [...must].sort((a, b) => a - b))
    if (got.has(ln)) { hit++; console.log(`  hit    L${ln}: ${got.get(ln)[0]}`); }
    else { missed++; console.log(`  MISSED L${ln}: ${lines[ln - 1].trim().slice(0, 90)}`); }
  for (const ln of [...may].sort((a, b) => a - b))
    if (got.has(ln)) { optHit++; console.log(`  hit?   L${ln}: ${got.get(ln)[0]}`); }
    else { optMiss++; console.log(`  miss?  L${ln}: ${lines[ln - 1].trim().slice(0, 90)}`); }
  for (const [ln, msgs] of got)
    if (!must.has(ln) && !may.has(ln)) { fp += msgs.length; console.log(`  UNEXPECTED L${ln}: ${msgs.join(" | ")}`); }
}
console.log(`\nplanted errors found ${hit}/${hit + missed}; optional ${optHit}/${optHit + optMiss}; unexpected errors ${fp}`);
process.exit(0);
