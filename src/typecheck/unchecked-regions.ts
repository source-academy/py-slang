import { lexComments } from "../parser/lexer";

/** A range of lines of a program, from 1, both ends included. */
export interface LineRange {
  from: number;
  to: number;
}

const PRAGMA = /^#\s*py-slang:\s*(unchecked|checked)\s*$/;

/**
 * The lines of a program that are not checked: from a `# py-slang: unchecked` line to the next
 * `# py-slang: checked` line (or to the end), the two lines included. A host that adds code of its own
 * around a student's program, such as a grader's setup and tests, puts these lines around it. A marker
 * is a comment on a line of its own: not the text of a string, and not the end of a line of code.
 */
export function uncheckedRanges(source: string): LineRange[] {
  const lines = source.split("\n");
  const ranges: LineRange[] = [];
  let from: number | undefined;
  for (const { line, col, text } of lexComments(source)) {
    const pragma = PRAGMA.exec(text)?.[1];
    if (!pragma || lines[line - 1].slice(0, col - 1).trim() !== "") continue;
    if (pragma === "unchecked" && from === undefined) from = line;
    else if (pragma === "checked" && from !== undefined) {
      ranges.push({ from, to: line });
      from = undefined;
    }
  }
  if (from !== undefined) ranges.push({ from, to: Infinity });
  return ranges;
}

export const inRanges = (line: number, ranges: readonly LineRange[]): boolean =>
  ranges.some(range => line >= range.from && line <= range.to);
