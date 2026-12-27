import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const DIRECTIVE =
  /(?:@(?:ts-(?:ignore|expect-error|nocheck|check)|jsx(?:ImportSource|Runtime)?|jest-environment)\b|prettier-ignore\b|(?:istanbul|c8|v8)\s+ignore\b|webpack(?:ChunkName|Mode|Prefetch|Preload|Ignore|Include|Exclude)\b|vite-ignore\b|(?:#|@)__PURE__\b|__NO_SIDE_EFFECTS__\b|@(?:license|preserve)\b|SPDX-License-Identifier|copyright\b|source(?:URL|MappingURL)=)/i;
const ESLINT_DIRECTIVE =
  /^\/[/\*]\s*(eslint(?:-env|-disable(?:-next-line|-line)?|-enable(?:-line)?)?)(?=\s|\*\/|$)/;
const TRIPLE_SLASH_DIRECTIVE = /^\/\/\/\s*<(?:reference|amd-module|amd-dependency)\s+.*?\/>/i;

export interface ChangeReport {
  commentOnly: boolean | null;
  changedFiles: string[];
  reasons: string[];
}

interface CommentRecord {
  tokenIndex: number;
  lineTokens: [first: number, last: number] | null;
  protected: boolean;
  text: string;
  start: number;
  end: number;
}

function scriptKind(fileName: string): ts.ScriptKind {
  const extension = path.extname(fileName).toLowerCase();
  if (extension === ".tsx" || extension === ".jsx") return ts.ScriptKind.TSX;
  if (extension === ".js" || extension === ".mjs" || extension === ".cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export function codeWithoutComments(source: string, fileName: string): string {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(fileName),
  );
  const parseDiagnostics = (
    sourceFile as ts.SourceFile & {
      parseDiagnostics: readonly ts.Diagnostic[];
    }
  ).parseDiagnostics;
  if (parseDiagnostics.length > 0) {
    const first = parseDiagnostics[0];
    const message = ts.flattenDiagnosticMessageText(first.messageText, "\n");
    throw new Error(`${fileName}: ${message}`);
  }
  return ts
    .createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed })
    .printFile(sourceFile);
}

// A JSDoc comment is prose in TypeScript, except for the tags that change the emitted declarations
// or editor diagnostics. In JavaScript it carries the types, so every one of them is protected.
const TS_JSDOC_TOOL_TAG = /@(?:internal|deprecated)\b/;

function isToolReadJsDoc(text: string, fileName: string): boolean {
  if (!text.startsWith("/**")) return false;
  return /\.[cm]?jsx?$/i.test(fileName) || TS_JSDOC_TOOL_TAG.test(text);
}

function commentRecords(source: string, fileName: string): CommentRecord[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(fileName),
  );
  const ranges = new Map<number, ts.CommentRange>();
  const tokens: { start: number; end: number }[] = [];
  const collect = (pos: number, end: number, kind: ts.CommentKind, hasTrailingNewLine: boolean) => {
    ranges.set(pos, { pos, end, kind, hasTrailingNewLine });
  };
  const visit = (node: ts.Node): void => {
    // JSDoc nodes are comments, not code: counting their tokens would shift the position of every later directive.
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
      return;
    ts.forEachLeadingCommentRange(source, node.getFullStart(), collect);
    ts.forEachTrailingCommentRange(source, node.end, collect);
    const children = node.getChildren(file);
    if (
      children.length === 0 &&
      node.kind >= ts.SyntaxKind.FirstToken &&
      node.kind <= ts.SyntaxKind.LastToken &&
      node.kind !== ts.SyntaxKind.EndOfFileToken
    ) {
      const start = node.getStart(file);
      if (start < node.end) tokens.push({ start, end: node.end });
    }
    for (const child of children) visit(child);
  };
  visit(file);
  tokens.sort((a, b) => a.start - b.start);
  const lineAt = (offset: number) => file.getLineAndCharacterOfPosition(offset).line;
  const tokensByLine = new Map<number, [number, number]>();
  for (const [index, { start, end }] of tokens.entries()) {
    const lastLine = lineAt(end - 1);
    for (let line = lineAt(start); line <= lastLine; line++) {
      const range = tokensByLine.get(line);
      if (range) range[1] = index;
      else tokensByLine.set(line, [index, index]);
    }
  }
  const headerEnd = file.statements[0]?.getStart(file) ?? source.length;
  let tokenIndex = 0;
  const comments = [...ranges.values()]
    .sort((a, b) => a.pos - b.pos)
    .map(({ pos, end, kind }) => {
      while (tokenIndex < tokens.length && tokens[tokenIndex].start < pos) tokenIndex++;
      const text = source.slice(pos, end);
      const eslintDirective = ESLINT_DIRECTIVE.exec(text)?.[1];
      const headerDirective =
        kind === ts.SyntaxKind.SingleLineCommentTrivia &&
        end <= headerEnd &&
        TRIPLE_SLASH_DIRECTIVE.test(text);
      return {
        tokenIndex,
        lineTokens: /^eslint-(?:disable|enable)-line$/.test(eslintDirective ?? "")
          ? (tokensByLine.get(lineAt(pos)) ?? null)
          : null,
        protected:
          headerDirective ||
          eslintDirective !== undefined ||
          isToolReadJsDoc(text, fileName) ||
          text.startsWith("/*!") ||
          DIRECTIVE.test(text),
        start: pos,
        end,
        text,
      };
    });
  if (source.startsWith("#!")) {
    const text = source.split(/\r?\n/, 1)[0];
    comments.unshift({
      tokenIndex: 0,
      lineTokens: null,
      protected: true,
      text,
      start: 0,
      end: text.length,
    });
  }
  return comments;
}

export function preservedDirectives(source: string, fileName: string): string[] {
  return commentRecords(source, fileName)
    .filter(comment => comment.protected)
    .map(comment => {
      const nextLine = /next-line|@ts-(?:ignore|expect-error)/i.test(comment.text)
        ? source.slice(comment.end).split(/\r?\n/, 3).slice(0, 2).join("\n")
        : "";
      return JSON.stringify([comment.tokenIndex, comment.text, nextLine, comment.lineTokens]);
    });
}

function withoutOrdinaryComments(source: string, comments: CommentRecord[]): string {
  let result = "";
  let cursor = 0;
  for (const comment of comments) {
    const { start, end } = comment;
    if (comment.protected || start < cursor) continue;
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    const newline = source.indexOf("\n", end);
    const lineEnd = newline < 0 ? source.length : newline;
    const endsLine = /^[ \t\r]*$/.test(source.slice(end, lineEnd));
    const wholeLine = endsLine && /^[ \t]*$/.test(source.slice(lineStart, start));
    const prefix = source.slice(cursor, wholeLine ? lineStart : start);
    result += endsLine ? prefix.replace(/[ \t]+$/, "") : prefix;
    cursor = wholeLine && newline >= 0 ? newline + 1 : endsLine ? lineEnd : end;
    if (endsLine && !wholeLine && source[lineEnd - 1] === "\r") result += "\r";
  }
  return result + source.slice(cursor);
}

// Deleting a comment can leave a blank line that Prettier removes: at the start or end of a block, at the start of a
// file, or as a second one in a row. Those carry no meaning, so they are not a change outside comments. Template
// literals are covered by the code comparison, which prints their text as it is.
export function withoutRedundantBlankLines(source: string): string {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") {
      const previous = kept.length > 0 ? kept[kept.length - 1] : undefined;
      const next = lines.slice(index + 1).find(each => each.trim() !== "");
      if (previous === undefined || previous.trim() === "") continue;
      if (/[{([]\s*$/.test(previous)) continue;
      if (next !== undefined && /^\s*[})\]]/.test(next)) continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

const isElixir = (fileName: string) => /\.exs?$/i.test(fileName);

function compareElixir(before: string, after: string): string[] {
  const script = path.join(__dirname, "comment-only-elixir.exs");
  const result = execFileSync("elixir", [script], {
    input: [before, after].map(source => Buffer.from(source).toString("base64")).join("\n"),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  return result.trim().split("\n").filter(Boolean);
}

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function changedPaths(repo: string, base: string): { paths: string[]; reasons: string[] } {
  const raw = execFileSync(
    "git",
    ["-C", repo, "diff", "--name-status", "-z", "--find-renames", base, "HEAD"],
    {
      encoding: "utf8",
    },
  );
  const fields = raw.split("\0").filter(Boolean);
  const paths: string[] = [];
  const reasons: string[] = [];
  for (let index = 0; index < fields.length; ) {
    const status = fields[index++];
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = fields[index++];
      const newPath = fields[index++];
      reasons.push(`${status} ${oldPath} → ${newPath} changes file structure`);
      continue;
    }
    const fileName = fields[index++];
    if (status !== "M") {
      reasons.push(`${status} ${fileName} changes file structure`);
    } else if (
      !SOURCE_EXTENSIONS.has(path.extname(fileName).toLowerCase()) &&
      !isElixir(fileName)
    ) {
      reasons.push(`${fileName} is not a supported TypeScript, JavaScript or Elixir source file`);
    } else {
      paths.push(fileName);
    }
  }
  return { paths, reasons };
}

export function analyzeChanges(repo: string, base: string): ChangeReport {
  const { paths, reasons } = changedPaths(repo, base);
  if (paths.length === 0 && reasons.length === 0) {
    return { commentOnly: null, changedFiles: [], reasons: ["No files changed."] };
  }
  for (const fileName of paths) {
    const mode = (ref: string) =>
      git(repo, "ls-tree", ref, "--", `:(literal)${fileName}`).split(" ", 1)[0];
    if (mode(base) !== mode("HEAD")) {
      reasons.push(`${fileName} changes file mode`);
      continue;
    }
    const before = git(repo, "show", `${base}:${fileName}`);
    const after = git(repo, "show", `HEAD:${fileName}`);
    try {
      if (isElixir(fileName)) {
        reasons.push(...compareElixir(before, after).map(reason => `${fileName} ${reason}`));
        continue;
      }
      const beforeComments = commentRecords(before, fileName);
      const afterComments = commentRecords(after, fileName);
      const commentText = (comments: CommentRecord[]) =>
        comments.map(({ tokenIndex, text }) => [tokenIndex, text]);
      if (codeWithoutComments(before, fileName) !== codeWithoutComments(after, fileName)) {
        reasons.push(`${fileName} has a code or type change`);
      }
      if (
        JSON.stringify(preservedDirectives(before, fileName)) !==
        JSON.stringify(preservedDirectives(after, fileName))
      ) {
        reasons.push(`${fileName} changes a compiler, linter, bundler or test directive`);
      }
      if (
        JSON.stringify(commentText(beforeComments)) === JSON.stringify(commentText(afterComments))
      ) {
        reasons.push(`${fileName} has no comment changes`);
      }
      if (
        withoutRedundantBlankLines(withoutOrdinaryComments(before, beforeComments)) !==
        withoutRedundantBlankLines(withoutOrdinaryComments(after, afterComments))
      ) {
        reasons.push(`${fileName} changes text outside ordinary comments`);
      }
    } catch (error) {
      reasons.push(error instanceof Error ? error.message : `${fileName} could not be parsed`);
    }
  }
  return { commentOnly: paths.length > 0 && reasons.length === 0, changedFiles: paths, reasons };
}

export function formatReport(report: ChangeReport): string {
  const result =
    report.commentOnly === null
      ? "Not applicable"
      : report.commentOnly
        ? "Candidate comment-only changes; manual review required"
        : "Not comment-only";
  const lines = ["# Comment-only change report", "", `Result: **${result}**`];
  lines.push(
    "",
    "Review the diff for project-specific directives and the accuracy of the edited comments.",
  );
  if (report.changedFiles.length > 0) {
    lines.push(
      "",
      `Source files checked: ${report.changedFiles.length}`,
      ...report.changedFiles.map(file => `- \`${file}\``),
    );
  }
  if (report.reasons.length > 0) {
    lines.push("", "Notes:", ...report.reasons.map(reason => `- ${reason}`));
  }
  return lines.join("\n");
}

export function main(): void {
  let base = process.argv[2];
  if (!base) {
    console.error("Usage: yarn tsx scripts/comment-only-report.ts <base-commit>");
    process.exitCode = 2;
    return;
  }
  const repo = process.cwd();
  try {
    base = git(repo, "rev-parse", "--verify", "--end-of-options", `${base}^{commit}`).trim();
    const report = formatReport(analyzeChanges(repo, base));
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  }
}

export function runCliIfInvoked(entrypoint = process.argv[1]): void {
  if (path.basename(entrypoint ?? "") === "comment-only-report.ts") main();
}

runCliIfInvoked();
