import type moo from "moo";

/** What a failed parse says: CPython's wording, and where. */
export interface SyntaxProblem {
  kind: "SyntaxError" | "IndentationError";
  text: string;
  line: number;
  col: number;
}

/** The terminals that the parser accepts next: literals ("if", ":") and token types ("indent"). */
export interface Expected {
  literals: Set<string>;
  types: Set<string>;
}

const CLOSER_OF: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CLOSERS = new Set(Object.values(CLOSER_OF));
const BLOCK_HEADERS = new Set([
  "if",
  "elif",
  "else",
  "for",
  "while",
  "try",
  "except",
  "finally",
  "with",
]);
const LINE_BOUNDARIES = new Set(["newline", "indent", "dedent"]);

const text = (token: moo.Token): string => token.text ?? token.value;

function openBrackets(tokens: moo.Token[], upTo: number): moo.Token[] {
  const stack: moo.Token[] = [];
  for (let i = 0; i < upTo; i++) {
    const token = tokens[i];
    if (text(token) in CLOSER_OF) stack.push(token);
    else if (CLOSERS.has(text(token))) stack.pop();
  }
  return stack;
}

/** The first token of the statement that ends just before `index`: the header of a block. */
function headerBefore(tokens: moo.Token[], index: number): moo.Token | undefined {
  let end = index - 1;
  while (end >= 0 && tokens[end].type === "newline") end--;
  if (end < 0) return undefined;
  let start = end;
  while (start > 0 && !LINE_BOUNDARIES.has(tokens[start - 1].type ?? "")) start--;
  return tokens[start];
}

function missingBlock(tokens: moo.Token[], index: number, at: moo.Token): SyntaxProblem {
  const header = headerBefore(tokens, index);
  const keyword = header ? text(header) : "";
  let what = "a block";
  if (keyword === "def") what = "function definition";
  else if (keyword === "class") what = "class definition";
  else if (BLOCK_HEADERS.has(keyword)) what = `'${keyword}' statement`;
  const line = header ? ` on line ${header.line}` : "";
  return {
    kind: "IndentationError",
    text: `expected an indented block after ${what}${line}`,
    line: at.line,
    col: at.col,
  };
}

/**
 * Describes a parse that stopped at `tokens[index]`, which the parser could not accept (`index` is
 * `tokens.length` when the input ended too early), in the words of CPython's SyntaxError where
 * there are some.
 */
export function describeSyntaxProblem(
  tokens: moo.Token[],
  index: number,
  expected: Expected,
): SyntaxProblem {
  const failing = tokens[index];
  const last = tokens[tokens.length - 1];
  const at = failing ?? last;
  const position = { line: at?.line ?? 1, col: at?.col ?? 1 };

  if (failing && CLOSERS.has(text(failing))) {
    const open = openBrackets(tokens, index).pop();
    if (!open) return { kind: "SyntaxError", text: `unmatched '${text(failing)}'`, ...position };
    if (CLOSER_OF[text(open)] !== text(failing)) {
      const where = open.line === failing.line ? "" : ` on line ${open.line}`;
      return {
        kind: "SyntaxError",
        text: `closing parenthesis '${text(failing)}' does not match opening parenthesis '${text(open)}'${where}`,
        ...position,
      };
    }
  }

  if (!failing || text(failing) === "") {
    const open = openBrackets(tokens, index).shift();
    if (open) {
      return {
        kind: "SyntaxError",
        text: `'${text(open)}' was never closed`,
        line: open.line,
        col: open.col,
      };
    }
  }

  if (expected.types.has("indent") && failing?.type !== "indent") {
    return missingBlock(tokens, index, at);
  }

  if (failing?.type === "newline" && expected.literals.has(":")) {
    return { kind: "SyntaxError", text: "expected ':'", ...position };
  }

  return { kind: "SyntaxError", text: "invalid syntax", ...position };
}
