/** A range of lines of a program, from 1, both ends included. */
export interface LineRange {
  from: number;
  to: number;
}

const PRAGMA = /^\s*#\s*py-slang:\s*(unchecked|checked)\s*$/;

/**
 * The lines of a program that are not checked: from a `# py-slang: unchecked` line to the next
 * `# py-slang: checked` line (or to the end), the two lines included. A host that adds code of its own
 * around a student's program, such as a grader's setup and tests, puts these lines around it.
 */
export function uncheckedRanges(source: string): LineRange[] {
  const ranges: LineRange[] = [];
  let from: number | undefined;
  source.split("\n").forEach((text, i) => {
    const pragma = PRAGMA.exec(text)?.[1];
    if (pragma === "unchecked" && from === undefined) from = i + 1;
    else if (pragma === "checked" && from !== undefined) {
      ranges.push({ from, to: i + 1 });
      from = undefined;
    }
  });
  if (from !== undefined) ranges.push({ from, to: Infinity });
  return ranges;
}

export const inRanges = (line: number, ranges: readonly LineRange[]): boolean =>
  ranges.some(range => line >= range.from && line <= range.to);
