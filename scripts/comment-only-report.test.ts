import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeChanges, codeWithoutComments, preservedDirectives } from "./comment-only-report";

function withRepository(
  files: Record<string, string>,
  change: (root: string, base: string) => void,
): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "comment-only-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  try {
    git("init", "-q");
    git("config", "user.name", "Comment checker test");
    git("config", "user.email", "comment-checker@example.invalid");
    for (const [fileName, contents] of Object.entries(files)) {
      const filePath = path.join(root, fileName);
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, contents);
    }
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD").trim();
    change(root, base);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("comment-only reports", () => {
  test("removing ordinary comments leaves TypeScript unchanged", () => {
    const before = "const value = 1; // old explanation\n";
    const after = "const value = 1; // clearer explanation\n";
    expect(codeWithoutComments(before, "example.ts")).toBe(
      codeWithoutComments(after, "example.ts"),
    );
  });

  test("detects a code change after comments are removed", () => {
    const before = "const value = 1; // explanation\n";
    const after = "const value = 2; // explanation\n";
    expect(codeWithoutComments(before, "example.ts")).not.toBe(
      codeWithoutComments(after, "example.ts"),
    );
  });

  test("keeps compiler and linter directives with their code position", () => {
    const before =
      "// @ts-expect-error -- source is deliberately incomplete\nconst value: string = 1;\n";
    const kept = "// @ts-expect-error -- still intentional\nconst value: string = 1;\n";
    const moved = "const value: string = 1;\n// @ts-expect-error -- still intentional\n";
    expect(preservedDirectives(before, "example.ts")).not.toEqual(
      preservedDirectives(kept, "example.ts"),
    );
    expect(preservedDirectives(before, "example.ts")).not.toEqual(
      preservedDirectives(moved, "example.ts"),
    );
  });

  test("preserves bundler magic comments", () => {
    const before = 'import(/* webpackChunkName: "lesson" */ "./lesson");\n';
    const after = 'import(/* webpackChunkName: "chapter" */ "./lesson");\n';
    expect(preservedDirectives(before, "example.ts")).not.toEqual(
      preservedDirectives(after, "example.ts"),
    );
  });

  test("preserves JSDoc and license comments", () => {
    const before = "/** @deprecated Use the new interface. */\nconst value = 1;\n";
    const after = "/** Use the new interface. */\nconst value = 1;\n";
    const license = "/*! Copyright 2026 Source Academy. */\nconst value = 1;\n";
    expect(preservedDirectives(before, "example.ts")).not.toEqual(
      preservedDirectives(after, "example.ts"),
    );
    expect(preservedDirectives(license, "example.ts")).toHaveLength(1);
  });

  test("finds a directive after a template literal and regular expression", () => {
    const before =
      'const text = `value: ${/a/.test("a")}`;\n// eslint-disable-next-line no-console\nconsole.log(text);\n';
    const after = 'const text = `value: ${/a/.test("a")}`;\nconsole.log(text);\n';
    expect(preservedDirectives(before, "example.ts")).not.toEqual(
      preservedDirectives(after, "example.ts"),
    );
  });

  test("reports an ordinary comment-only change", () => {
    withRepository({ "src/example.ts": "const value = 1; // old\n" }, (root, base) => {
      writeFileSync(path.join(root, "src/example.ts"), "const value = 1; // new\n");
      execFileSync("git", ["-C", root, "add", "."]);
      execFileSync("git", ["-C", root, "commit", "-qm", "comment"]);
      expect(analyzeChanges(root, base)).toEqual({
        commentOnly: true,
        changedFiles: ["src/example.ts"],
        reasons: [],
      });
    });
  });

  test("rejects formatting mixed with a comment edit", () => {
    withRepository({ "src/example.ts": "const value = 1; // old\n" }, (root, base) => {
      writeFileSync(path.join(root, "src/example.ts"), "const value=1; // new\n");
      execFileSync("git", ["-C", root, "add", "."]);
      execFileSync("git", ["-C", root, "commit", "-qm", "format"]);
      const report = analyzeChanges(root, base);
      expect(report.commentOnly).toBe(false);
      expect(report.reasons).toContain("src/example.ts changes text outside ordinary comments");
    });
  });

  test("reports a code change and a new file as not comment-only", () => {
    withRepository({ "src/example.ts": "const value = 1;\n" }, (root, base) => {
      writeFileSync(path.join(root, "src/example.ts"), "const value = 2;\n");
      writeFileSync(path.join(root, "src/extra.ts"), "const extra = true;\n");
      execFileSync("git", ["-C", root, "add", "."]);
      execFileSync("git", ["-C", root, "commit", "-qm", "code"]);
      const report = analyzeChanges(root, base);
      expect(report.commentOnly).toBe(false);
      expect(report.reasons.join("\n")).toContain("has a code or type change");
      expect(report.reasons.join("\n")).toContain("A src/extra.ts changes file structure");
    });
  });
});
