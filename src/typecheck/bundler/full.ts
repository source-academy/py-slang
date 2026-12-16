/**
 * Builds the two workers of the Full Python type check (dist/FullPythonChecker.js and
 * dist/FullPythonCheckerLax.js): pyright with the whole standard library of typeshed (not the stubs of
 * third-party packages), CPython's `builtins.pyi` unchanged except that `[None] * n` has the type
 * `list[Any]`, the configuration, and the prelude (the lax worker has the prelude with every
 * signature loosened). See bundle.ts, and typed4.ts, which this follows.
 */
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { createRequire } from "module";
import { dirname, resolve } from "path";
import { parse } from "acorn";
import type { FullCheckMode } from "../full-checker";
import { FULL_PYTHON_CONFIG } from "../full-config";
import { loosenPrelude } from "../full-prelude";
import { WORKSPACE_ROOT } from "../constants";
import { buildWorkerBundle, readWorkerBundle } from "./bundle";

export const FULL_PY_CHECKER_FILES: Record<FullCheckMode, string> = {
  strict: "dist/FullPythonChecker.js",
  lax: "dist/FullPythonCheckerLax.js",
};

const SOURCES = [
  "src/typecheck/prelude.pyi",
  "src/typecheck/full-config.ts",
  "src/typecheck/full-prelude.ts",
  "src/typecheck/constants.ts",
  "src/typecheck/bundler/bundle.ts",
  "src/typecheck/bundler/full.ts",
];

const STAMP = "/* full-python-checker:";

/** `[None] * n` is a list of anything: a table that a program fills in later (`rows = [None] * n`). */
const LIST_MUL = "    def __mul__(self, value: SupportsIndex, /) -> list[_T]:";
const LIST_OF_NONE_MUL =
  "    @overload\n    def __mul__(self: list[None], value: SupportsIndex, /) -> list[Any]: ...\n    @overload\n";

export function patchFullBuiltins(builtins: string): string {
  if (builtins.split(LIST_MUL).length !== 2)
    throw new Error(
      "typeshed has changed: list.__mul__ not found once in builtins.pyi. Update patchFullBuiltins.",
    );
  return builtins.replace(LIST_MUL, LIST_OF_NONE_MUL + LIST_MUL);
}

function pyrightWorkerFile(): string {
  return createRequire(resolve("package.json")).resolve(
    "browser-basedpyright/dist/pyright.worker.js",
  );
}

function stampOf(): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(pyrightWorkerFile()));
  for (const file of SOURCES) hash.update(readFileSync(resolve(file)));
  return hash.digest("hex").slice(0, 16);
}

export function isFullPythonCheckerFresh(mode: FullCheckMode): boolean {
  const out = resolve(FULL_PY_CHECKER_FILES[mode]);
  return existsSync(out) && readFileSync(out, "utf8").trimEnd().endsWith(`${STAMP}${stampOf()} */`);
}

/** Builds the worker if it is missing or out of date (or if `force`); writes it atomically. */
export function buildFullPythonChecker(
  mode: FullCheckMode,
  { force = false }: { force?: boolean } = {},
): { built: boolean; file: string; bytes: number } {
  const out = resolve(FULL_PY_CHECKER_FILES[mode]);
  if (!force && isFullPythonCheckerFresh(mode))
    return { built: false, file: out, bytes: readFileSync(out).length };

  const bundle = readWorkerBundle(readFileSync(pyrightWorkerFile(), "utf8"));
  const builtins = bundle.files.get("stdlib/builtins.pyi");
  if (!builtins) throw new Error("typeshed has no stdlib/builtins.pyi");
  const prelude = readFileSync(resolve("src/typecheck/prelude.pyi"), "utf8");
  const result = buildWorkerBundle(bundle, {
    stdlibRoots: [],
    keepAllStdlib: true,
    replace: { "stdlib/builtins.pyi": patchFullBuiltins(builtins.text) },
    add: {
      [`${WORKSPACE_ROOT}/__builtins__.pyi`]: mode === "lax" ? loosenPrelude(prelude) : prelude,
      [`${WORKSPACE_ROOT}/pyrightconfig.json`]: JSON.stringify(FULL_PYTHON_CONFIG),
    },
  });
  parse(result.source, { ecmaVersion: "latest", sourceType: "script" });
  const source = result.source.replace(/\n\/\/# sourceMappingURL=\S*\s*$/, "\n");
  const text = `${source}\n${STAMP}${stampOf()} */\n`;
  mkdirSync(dirname(out), { recursive: true });
  const temporary = `${out}.${process.pid}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, out);
  return { built: true, file: out, bytes: text.length };
}

/** The worker, built if needed, for callers that may run at the same time (the test files): one builds, the others wait. */
export async function ensureFullPythonChecker(
  mode: FullCheckMode,
  { timeoutMs = 300_000 }: { timeoutMs?: number } = {},
): Promise<string> {
  const out = resolve(FULL_PY_CHECKER_FILES[mode]);
  if (isFullPythonCheckerFresh(mode)) return out;
  const lock = `${out}.lock`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    mkdirSync(dirname(out), { recursive: true });
    try {
      mkdirSync(lock);
    } catch {
      if (isFullPythonCheckerFresh(mode)) return out;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lock}`);
      await new Promise(done => setTimeout(done, 200));
      continue;
    }
    try {
      buildFullPythonChecker(mode);
      return out;
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
}
