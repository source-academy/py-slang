/**
 * Adapter for Nearley parser to match the interface of the old hand-written parser
 */

import nearley from "nearley";
import { StmtNS } from "../ast-types";
import pythonLexer from "./lexer";
import { ParseError } from "./parse-error";
import grammar from "./python-grammar";
import { describeSyntaxProblem, type Expected } from "./syntax-errors";

export { ParseError };

interface NearleyColumn {
  scannable: { rule: { symbols: unknown[] }; dot: number }[];
}

function expectedAt(parser: nearley.Parser, index: number): Expected {
  const expected: Expected = { literals: new Set(), types: new Set() };
  // Nearley keeps its chart of states on the parser but does not type it.
  const table = (parser as unknown as { table: NearleyColumn[] }).table;
  for (const state of table[index]?.scannable ?? []) {
    const symbol = state.rule.symbols[state.dot] as { literal?: unknown; type?: unknown };
    if (typeof symbol.literal === "string") expected.literals.add(symbol.literal);
    if (typeof symbol.type === "string") expected.types.add(symbol.type);
  }
  return expected;
}

/**
 * NearleyParser - Drop-in replacement for the old Parser class
 */
export class NearleyParser {
  private readonly source: string;
  private readonly importsAnywhere: boolean;

  constructor(source: string, _tokens?: unknown[], options: ParseOptions = {}) {
    this.importsAnywhere = options.importsAnywhere ?? false;
    // Note: Nearley doesn't use pre-tokenized input in the same way
    // The lexer is integrated into the parser
    this.source = source;
  }

  /**
   * Parse the source code and return the AST
   */
  parse(): StmtNS.FileInput {
    // Create a new parser instance with our grammar
    const parser = new nearley.Parser(
      nearley.Grammar.fromCompiled({
        ...(grammar as unknown as nearley.CompiledRules),
        Lexer: pythonLexer,
      }),
    );

    try {
      // Feed the source code to the parser
      parser.feed(this.source);

      // Check if we got results
      if (parser.results.length === 0) {
        throw this.syntaxError(parser, pythonLexer.tokens.length);
      }

      // Ambiguous grammar is a bug — fail loudly so tests catch it
      if (parser.results.length > 1) {
        throw new Error(`Ambiguous grammar: ${parser.results.length} possible parses for input`);
      }
      // Return the first (or only) parse result
      const program: StmtNS.FileInput = parser.results[0];
      if (!this.importsAnywhere) this.checkImportsFirst(program);
      return program;
    } catch (error: unknown) {
      // Transform Nearley errors to match our error format
      const err = error as {
        token?: unknown;
        offset?: number;
      };
      if (error instanceof ParseError) {
        // Raised by a rule of the grammar, which does not have the source.
        if (!error.source) error.source = this.source;
        throw error;
      }
      if (err.token && err.offset !== undefined) throw this.syntaxError(parser, err.offset);
      throw error;
    }
  }

  private checkImportsFirst(program: StmtNS.FileInput): void {
    let seenStatement = false;
    for (const statement of program.statements) {
      if (!(statement instanceof StmtNS.FromImport)) {
        seenStatement = true;
      } else if (seenStatement) {
        const { line, col: after, lexeme } = statement.startToken;
        const col = after - lexeme.length;
        throw new ParseError(
          `SyntaxError at line ${line}, column ${col}: a from-import must come before the other statements`,
          line,
          col,
          this.source,
        );
      }
    }
  }

  private syntaxError(parser: nearley.Parser, index: number): ParseError {
    const problem = describeSyntaxProblem(pythonLexer.tokens, index, expectedAt(parser, index));
    return new ParseError(
      `${problem.kind} at line ${problem.line}, column ${problem.col}: ${problem.text}`,
      problem.line,
      problem.col,
      this.source,
    );
  }
}

export interface ParseOptions {
  /** Accept a from-import after other statements, as CPython does (Full Python); chapters 1-4 do not. */
  importsAnywhere?: boolean;
}

/**
 * Convenience function to parse Python source code
 */
export function parse(source: string, options?: ParseOptions): StmtNS.FileInput {
  const parser = new NearleyParser(source, undefined, options);
  return parser.parse();
}
