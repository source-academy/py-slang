import { readFileSync, readdirSync } from "node:fs";
import { createChecker } from "../client.mjs";
const SI = process.env.SICP_DIR ?? new URL("../../../python/sicp", import.meta.url).pathname;
const files = {};
const PRELUDE = !!process.env.PRELUDE; // "1": strict prelude, "lax": prelude.lax.pyi
if (PRELUDE) files["__builtins__.pyi"] = readFileSync(new URL(process.env.PRELUDE === "lax" ? "./prelude.lax.pyi" : "./prelude.pyi", import.meta.url), "utf8");
else for (const f of readdirSync(SI).filter(f => f.endsWith(".py"))) files[`sicp/${f}`] = readFileSync(`${SI}/${f}`, "utf8");
const overrides = JSON.parse(process.env.RULES ?? "{}");
if (process.env.NONE_LIST) {
  // [None] * n would be list[None], and every later x[i] = v is then an error; make it list[Any].
  const orig = readFileSync(new URL("../build/builtins.orig.pyi", import.meta.url), "utf8");
  const mul = "    def __mul__(self, value: SupportsIndex, /) -> list[_T]:";
  if (orig.split(mul).length !== 2) throw new Error("list.__mul__ not found in builtins.orig.pyi");
  files["/typeshed-fallback/stdlib/builtins.pyi"] = orig.replace(
    mul,
    "    @overload\n    def __mul__(self: list[None], value: SupportsIndex, /) -> list[Any]: ...\n    @overload\n" + mul,
  );
}
const checker = await createChecker({ files, config: { typeCheckingMode: "standard", pythonVersion: "3.13", ...overrides } });
const dir = process.argv[2];
const byRule = {}, ex = {}, undef = {}; let clean = 0, n = 0, other = 0;
for (const f of readdirSync(dir).sort()) {
  const text = readFileSync(`${dir}/${f}`, "utf8");
  const hasMod = /^from (?!sicp)\w+ import/m.test(text);
  const { diagnostics } = await checker.check(f, (PRELUDE ? "" : "from sicp import *\n") + text);
  n++;
  const w = diagnostics.filter(d => d.severity <= 2 && !(hasMod && d.code === "reportUndefinedVariable"));
  if (!w.length) clean++;
  if (w.some(d => d.code !== "reportMissingImports")) other++;
  for (const d of w) {
    const r = `${d.code ?? "syntax"}`; byRule[r] = (byRule[r] ?? 0) + 1;
    (ex[r] ??= []).length < 4 && ex[r].push(`${f} L${d.range.start.line}: ${d.message.split("\n")[0].slice(0,130)}`);
  }
}
console.log(JSON.stringify({ n, clean, filesWithWarningBeyondMissingImports: other }));
for (const [r,c] of Object.entries(byRule).sort((a,b)=>b[1]-a[1])) { console.log(`${c}\t${r}`); if (process.env.V) ex[r].forEach(e=>console.log("     "+e)); }
process.exit(0);
