#!/usr/bin/env tsx
/**
 * Builds the workers of the type checks: dist/TypedPy4Checker.js (Python §4 Typed) and
 * dist/FullPythonChecker.js and dist/FullPythonCheckerLax.js (Full Python); see src/typecheck/bundler/.
 * `--force` builds them even if they are up to date.
 */
import { buildFullPythonChecker } from "../src/typecheck/bundler/full";
import { buildTypedPython4Checker } from "../src/typecheck/bundler/typed4";

const report = buildTypedPython4Checker(undefined, { force: process.argv.includes("--force") });
const mb = (report.bytes / 1e6).toFixed(2);
console.log(
  report.built
    ? `Built ${report.file} (${mb} MB; ${report.kept} typeshed files kept, ${report.dropped} dropped)`
    : `${report.file} is up to date (${mb} MB)`,
);

for (const mode of ["strict", "lax"] as const) {
  const full = buildFullPythonChecker(mode, { force: process.argv.includes("--force") });
  const size = (full.bytes / 1e6).toFixed(2);
  console.log(
    full.built ? `Built ${full.file} (${size} MB)` : `${full.file} is up to date (${size} MB)`,
  );
}
