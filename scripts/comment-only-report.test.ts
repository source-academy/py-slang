import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  analyzeChanges,
  codeWithoutComments,
  formatReport,
  preservedDirectives,
  runCliIfInvoked,
} from "./comment-only-report";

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

function runReportCli(repo: string, args: string[], summaryFile?: string): string {
  const cli = require.resolve("tsx/cli");
  const script = path.join(__dirname, "comment-only-report.ts");
  return execFileSync(process.execPath, [cli, script, ...args], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      ...(summaryFile ? { GITHUB_STEP_SUMMARY: summaryFile } : {}),
    },
  });
}

function runReportMain(
  repo: string,
  args: string[],
  summaryFile?: string,
  directInvocation = false,
): { stdout: string; stderr: string; exitCode: number | string | null | undefined } {
  const previousCwd = process.cwd();
  const previousArgv = process.argv;
  const previousExitCode = process.exitCode;
  const previousSummaryFile = process.env.GITHUB_STEP_SUMMARY;
  const stdout = jest.spyOn(console, "log").mockImplementation(() => undefined);
  const stderr = jest.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    process.chdir(repo);
    process.argv = ["node", "comment-only-report.ts", ...args];
    process.exitCode = undefined;
    if (summaryFile) process.env.GITHUB_STEP_SUMMARY = summaryFile;
    else delete process.env.GITHUB_STEP_SUMMARY;
    runCliIfInvoked(directInvocation ? "comment-only-report.ts" : "another-script.ts");
    return {
      stdout: stdout.mock.calls.map(call => call.join(" ")).join("\n"),
      stderr: stderr.mock.calls.map(call => call.join(" ")).join("\n"),
      exitCode: process.exitCode,
    };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    process.chdir(previousCwd);
    process.argv = previousArgv;
    process.exitCode = previousExitCode;
    if (previousSummaryFile === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = previousSummaryFile;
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

  test("rejects TypeScript that cannot be parsed", () => {
    withRepository({ "src/example.ts": "const value = 1;\n" }, (root, base) => {
      writeFileSync(path.join(root, "src/example.ts"), "const = ;\n");
      execFileSync("git", ["-C", root, "add", "."]);
      execFileSync("git", ["-C", root, "commit", "-qm", "invalid syntax"]);
      const report = analyzeChanges(root, base);
      expect(report.commentOnly).toBe(false);
      expect(report.reasons[0]).toMatch(/^src\/example\.ts:/);
    });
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

  test("a directive keeps its position when an earlier JSDoc is deleted", () => {
    const before =
      "/**\n * Doc.\n *\n * @param a an argument\n */\nconst f = (a: number) => a;\n// @ts-expect-error -- intentional\nconst value: string = 1;\n";
    const after =
      "const f = (a: number) => a;\n// @ts-expect-error -- intentional\nconst value: string = 1;\n";
    expect(preservedDirectives(before, "example.ts")).toEqual(
      preservedDirectives(after, "example.ts"),
    );
  });

  test("preserves bundler magic comments", () => {
    const before = 'import(/* webpackChunkName: "lesson" */ "./lesson");\n';
    const after = 'import(/* webpackChunkName: "chapter" */ "./lesson");\n';
    expect(preservedDirectives(before, "example.ts")).not.toEqual(
      preservedDirectives(after, "example.ts"),
    );
  });

  test.each([
    ["amd-module", 'name="one"', 'name="two"'],
    ["amd-dependency", 'path="one.js"', 'path="two.js"'],
  ])(
    "rejects a changed TypeScript triple-slash <%s> directive",
    (directive, beforeValue, afterValue) => {
      withRepository(
        { "src/example.ts": `/// <${directive} ${beforeValue} />\nexport {};\n` },
        (root, base) => {
          writeFileSync(
            path.join(root, "src/example.ts"),
            `/// <${directive} ${afterValue} />\nexport {};\n`,
          );
          execFileSync("git", ["-C", root, "add", "."]);
          execFileSync("git", ["-C", root, "commit", "-qm", "directive"]);
          const report = analyzeChanges(root, base);
          expect(report.commentOnly).toBe(false);
          expect(report.reasons).toContain(
            "src/example.ts changes a compiler, linter, bundler or test directive",
          );
        },
      );
    },
  );

  test.each([
    ['// Example: "/// <amd-module name="one" />"\n', "export {};\n"],
    ["export {};\n", '/// <amd-dependency path="one.js" />\n'],
  ])("treats AMD text outside a triple-slash header as an ordinary comment", (prefix, suffix) => {
    const before = prefix + suffix;
    withRepository({ "src/example.ts": before }, (root, base) => {
      writeFileSync(path.join(root, "src/example.ts"), before.replace("one", "two"));
      execFileSync("git", ["-C", root, "commit", "-qam", "edit ordinary comment"]);
      expect(analyzeChanges(root, base)).toEqual({
        commentOnly: true,
        changedFiles: ["src/example.ts"],
        reasons: [],
      });
    });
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

  test("accepts an edited TypeScript JSDoc comment, but not one in JavaScript or with a tool tag", () => {
    const edit = (fileName: string, before: string, after: string) =>
      withRepository({ [fileName]: `${before}\nexport const value = 1;\n` }, (root, base) => {
        writeFileSync(path.join(root, fileName), `${after}\nexport const value = 1;\n`);
        execFileSync("git", ["-C", root, "add", "."]);
        execFileSync("git", ["-C", root, "commit", "-qm", "jsdoc"]);
        results.push(analyzeChanges(root, base).commentOnly);
      });
    const results: (boolean | null)[] = [];
    edit("src/a.ts", "/** The old text. */", "/** The new text. */");
    edit("src/b.js", "/** @type {number} */", "/** @type {string} */");
    edit("src/c.ts", "/** @internal Old. */", "/** New. */");
    edit("src/d.jsx", "/** @type {number} */", "/** @type {string} */");
    edit("src/e.tsx", "/** The old text. */", "/** The new text. */");
    expect(results).toEqual([true, false, false, false, true]);
  });

  test("rejects a changed JavaScript shebang", () => {
    withRepository(
      { "scripts/task.js": "#!/usr/bin/env node\nconsole.log('ok');\n" },
      (root, base) => {
        writeFileSync(
          path.join(root, "scripts/task.js"),
          "#!/usr/bin/env bun\nconsole.log('ok');\n",
        );
        execFileSync("git", ["-C", root, "add", "."]);
        execFileSync("git", ["-C", root, "commit", "-qm", "shebang"]);
        const report = analyzeChanges(root, base);
        expect(report.commentOnly).toBe(false);
        expect(report.reasons).toContain(
          "scripts/task.js changes a compiler, linter, bundler or test directive",
        );
      },
    );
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

  test("accepts the blank lines a deleted comment leaves behind", () => {
    withRepository(
      {
        "src/example.ts":
          "if (ok) {\n  // first\n\n  // second\n  run();\n\n  // third\n}\n\n// fourth\n\nconst value = 1;\n",
      },
      (root, base) => {
        writeFileSync(
          path.join(root, "src/example.ts"),
          "if (ok) {\n  run();\n}\n\nconst value = 1;\n",
        );
        execFileSync("git", ["-C", root, "add", "."]);
        execFileSync("git", ["-C", root, "commit", "-qm", "delete comments"]);
        expect(analyzeChanges(root, base).commentOnly).toBe(true);
      },
    );
  });

  test("still rejects a deleted blank line between statements", () => {
    withRepository({ "src/example.ts": "run();\n\nrunAgain(); // old\n" }, (root, base) => {
      writeFileSync(path.join(root, "src/example.ts"), "run();\nrunAgain(); // new\n");
      execFileSync("git", ["-C", root, "add", "."]);
      execFileSync("git", ["-C", root, "commit", "-qm", "blank"]);
      expect(analyzeChanges(root, base).commentOnly).toBe(false);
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

  test("reports no change as not applicable", () => {
    withRepository({ "src/example.ts": "const value = 1;\n" }, (root, base) => {
      expect(analyzeChanges(root, base)).toEqual({
        commentOnly: null,
        changedFiles: [],
        reasons: ["No files changed."],
      });
    });
  });

  test("rejects deleting a source file", () => {
    withRepository({ "src/example.ts": "const value = 1;\n" }, (root, base) => {
      rmSync(path.join(root, "src/example.ts"));
      execFileSync("git", ["-C", root, "add", "-A"]);
      execFileSync("git", ["-C", root, "commit", "-qm", "delete source"]);
      const report = analyzeChanges(root, base);
      expect(report.commentOnly).toBe(false);
      expect(report.reasons).toContain("D src/example.ts changes file structure");
    });
  });

  test("rejects renaming a source file", () => {
    withRepository({ "src/example.ts": "const value = 1;\n" }, (root, base) => {
      renameSync(path.join(root, "src/example.ts"), path.join(root, "src/renamed.ts"));
      execFileSync("git", ["-C", root, "add", "-A"]);
      execFileSync("git", ["-C", root, "commit", "-qm", "rename source"]);
      const report = analyzeChanges(root, base);
      expect(report.commentOnly).toBe(false);
      expect(report.reasons).toContain(
        "R100 src/example.ts → src/renamed.ts changes file structure",
      );
    });
  });

  test("rejects changes to unsupported files", () => {
    withRepository({ "README.md": "old\n" }, (root, base) => {
      writeFileSync(path.join(root, "README.md"), "new\n");
      execFileSync("git", ["-C", root, "add", "."]);
      execFileSync("git", ["-C", root, "commit", "-qm", "edit documentation"]);
      const report = analyzeChanges(root, base);
      expect(report.commentOnly).toBe(false);
      expect(report.reasons).toContain(
        "README.md is not a supported TypeScript, JavaScript or Elixir source file",
      );
    });
  });

  test("rejects source file mode changes", () => {
    withRepository({ "scripts/task.js": "console.log('ok');\n" }, (root, base) => {
      execFileSync("git", ["-C", root, "config", "core.filemode", "false"]);
      execFileSync("git", ["-C", root, "update-index", "--chmod=+x", "--", "scripts/task.js"]);
      execFileSync("git", ["-C", root, "commit", "-qm", "make executable"]);
      const report = analyzeChanges(root, base);
      expect(report.commentOnly).toBe(false);
      expect(report.reasons).toContain("scripts/task.js changes file mode");
    });
  });

  test("formats each report result and optional section", () => {
    expect(formatReport({ commentOnly: null, changedFiles: [], reasons: [] })).toContain(
      "Result: **Not applicable**",
    );
    const candidate = formatReport({
      commentOnly: true,
      changedFiles: ["src/example.ts"],
      reasons: [],
    });
    expect(candidate).toContain("Candidate comment-only changes; manual review required");
    expect(candidate).toContain("Source files checked: 1");
    expect(candidate).toContain("- `src/example.ts`");
    const rejected = formatReport({
      commentOnly: false,
      changedFiles: [],
      reasons: ["src/example.ts has a code or type change"],
    });
    expect(rejected).toContain("Result: **Not comment-only**");
    expect(rejected).toContain("Notes:");
  });

  test("rejects an Elixir shebang change", () => {
    withRepository(
      { "scripts/task.exs": "#!/usr/bin/env elixir\nIO.puts(:ok)\n" },
      (root, base) => {
        writeFileSync(path.join(root, "scripts/task.exs"), "#!/usr/bin/env ruby\nIO.puts(:ok)\n");
        execFileSync("git", ["-C", root, "add", "."]);
        execFileSync("git", ["-C", root, "commit", "-qm", "shebang"]);
        const report = analyzeChanges(root, base);
        expect(report.commentOnly).toBe(false);
        expect(report.reasons).toContain("scripts/task.exs changes or moves a protected directive");
      },
    );
  });

  test("rejects moving a same-line ESLint directive off its code line", () => {
    withRepository(
      {
        "src/example.ts":
          "const value = 1; /* old explanation */ // eslint-disable-line no-unused-vars\n",
      },
      (root, base) => {
        writeFileSync(
          path.join(root, "src/example.ts"),
          "const value = 1; /* new explanation\ncontinued */ // eslint-disable-line no-unused-vars\n",
        );
        execFileSync("git", ["-C", root, "add", "."]);
        execFileSync("git", ["-C", root, "commit", "-qm", "line attachment"]);
        const report = analyzeChanges(root, base);
        expect(report.commentOnly).toBe(false);
        expect(report.reasons).toContain(
          "src/example.ts changes a compiler, linter, bundler or test directive",
        );
      },
    );
  });

  test.each([
    ["const value =", "1;"],
    ["", "const value = 1;"],
  ])(
    "rejects changing the tokens covered by a block-form ESLint directive (%s)",
    (before, after) => {
      const directive = "/* eslint-disable-line no-unused-vars */";
      const firstLine = before ? before + " " : "";
      withRepository({ "src/example.ts": `${firstLine}${directive} ${after}\n` }, (root, base) => {
        writeFileSync(path.join(root, "src/example.ts"), `${firstLine}${directive}\n${after}\n`);
        execFileSync("git", ["-C", root, "commit", "-qam", "move code to the next line"]);
        expect(analyzeChanges(root, base).reasons).toContain(
          "src/example.ts changes a compiler, linter, bundler or test directive",
        );
      });
    },
  );

  test.each([
    "// Example: use eslint-disable-line here.",
    "/* Example: use eslint-disable-line here. */",
  ])("accepts editing prose that mentions an ESLint directive (%s)", comment => {
    const code = "const value = 1;";
    withRepository({ "src/example.ts": `${code} ${comment}\n` }, (root, base) => {
      writeFileSync(
        path.join(root, "src/example.ts"),
        `${code} ${comment.replace("here", "there")}\n`,
      );
      execFileSync("git", ["-C", root, "commit", "-qam", "edit ordinary comment"]);
      expect(analyzeChanges(root, base)).toEqual({
        commentOnly: true,
        changedFiles: ["src/example.ts"],
        reasons: [],
      });
    });
  });

  test("accepts shifting an ESLint directive and all its code down together", () => {
    const code = "/* eslint-disable-line no-unused-vars */ const value = 1;\n";
    withRepository({ "src/example.ts": code }, (root, base) => {
      writeFileSync(path.join(root, "src/example.ts"), "// Ordinary explanation\n" + code);
      execFileSync("git", ["-C", root, "commit", "-qam", "add ordinary comment"]);
      expect(analyzeChanges(root, base)).toEqual({
        commentOnly: true,
        changedFiles: ["src/example.ts"],
        reasons: [],
      });
    });
  });

  test("counts tokens that continue onto a directive's line", () => {
    const before = "const value = `one\ntwo` /* eslint-disable-line no-unused-vars */\n;";
    const after = before.replace("` /*", "`\n/*");
    expect(preservedDirectives(before, "example.ts")).not.toEqual(
      preservedDirectives(after, "example.ts"),
    );
  });

  test("reports an ordinary Elixir comment change below an unchanged shebang", () => {
    const before = "#!/usr/bin/env elixir\nvalue = 1 # old explanation\n";
    withRepository({ "scripts/task.exs": before }, (root, base) => {
      writeFileSync(path.join(root, "scripts/task.exs"), before.replace("old", "new"));
      execFileSync("git", ["-C", root, "commit", "-qam", "comment"]);
      expect(analyzeChanges(root, base)).toEqual({
        commentOnly: true,
        changedFiles: ["scripts/task.exs"],
        reasons: [],
      });
    });
  });

  test("accepts the blank lines that deleting Elixir comments leaves behind", () => {
    const before =
      "defmodule A do\n  # first\n\n  # second\n  def run, do: :ok\n\n  # third\nend\n";
    withRepository({ "lib/a.ex": before }, (root, base) => {
      writeFileSync(path.join(root, "lib/a.ex"), "defmodule A do\n  def run, do: :ok\nend\n");
      execFileSync("git", ["-C", root, "commit", "-qam", "delete comments"]);
      expect(analyzeChanges(root, base).commentOnly).toBe(true);
    });
  });

  test("writes a successful CLI report to stdout and the job summary", () => {
    withRepository({ "src/example.ts": "const value = 1;\n" }, (root, base) => {
      const summaryFile = path.join(root, "summary.md");
      const output = runReportCli(root, [base], summaryFile);
      expect(output).toContain("Result: **Not applicable**");
      expect(readFileSync(summaryFile, "utf8")).toBe(output);
    });
  });

  test("reports usage and invalid-base errors from the CLI", () => {
    withRepository({ "src/example.ts": "const value = 1;\n" }, root => {
      expect(() => runReportCli(root, [])).toThrow(/Usage: yarn tsx/);
      expect(() => runReportCli(root, ["missing-base"])).toThrow();
    });
  });

  test("runs the CLI entry point and covers its report, summary, and error paths", () => {
    withRepository({ "src/example.ts": "const value = 1;\n" }, (root, base) => {
      const summaryFile = path.join(root, "summary.md");
      const successful = runReportMain(root, [base], summaryFile, true);
      expect(successful.exitCode).toBeUndefined();
      expect(successful.stdout).toContain("Result: **Not applicable**");
      expect(readFileSync(summaryFile, "utf8")).toBe(`${successful.stdout}\n`);

      const withoutSummary = runReportMain(root, [base], undefined, true);
      expect(withoutSummary.stdout).toContain("Result: **Not applicable**");

      const usage = runReportMain(root, [], undefined, true);
      expect(usage.stderr).toContain("Usage: yarn tsx");
      expect(usage.exitCode).toBe(2);

      const invalidBase = runReportMain(root, ["missing-base"], undefined, true);
      expect(invalidBase.stderr.trim()).not.toBe("");
      expect(invalidBase.exitCode).toBe(2);

      runCliIfInvoked("another-script.ts");
    });
  });
});
