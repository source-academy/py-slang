import type { RawSourceDiagnostic } from "../errors/sourceDiagnostics";
import { ExprNS, StmtNS } from "../ast-types";
import { Environment } from "../resolver/resolver";
import { Token } from "../tokenizer";

export type ASTNode = StmtNS.Stmt | ExprNS.Expr;

export interface FeatureValidator {
  validate(node: ASTNode, env?: Environment): void;
}

export class FeatureNotSupportedError extends Error {
  readonly diagnostic: RawSourceDiagnostic;
  node: ASTNode;
  feature: string;
  line: number;
  col: number;

  constructor(feature: string, node: ASTNode) {
    const tok = node.startToken;
    super(
      `Feature not supported in this sublanguage: ${feature} (line ${tok.line}, col ${tok.col})`,
    );
    this.name = "FeatureNotSupportedError";
    this.feature = feature;
    this.diagnostic = {
      message: `Feature not supported in this sublanguage: ${feature}`,
      start: node.startToken.indexInSource,
      end: node.endToken.indexInSource + node.endToken.lexeme.length,
    };
    this.node = node;
    this.line = tok.line;
    this.col = tok.col;
  }
}

/** Python §4 Typed: a `def` without the annotation that it needs. Located at `token`. */
export class MissingTypeAnnotationError extends Error {
  readonly diagnostic: RawSourceDiagnostic;
  token: Token;

  constructor(detail: string, token: Token) {
    super(`Missing type annotation: ${detail} (line ${token.line}, col ${token.col})`);
    this.name = "MissingTypeAnnotationError";
    this.token = token;
    this.diagnostic = {
      message: `Missing type annotation: ${detail}`,
      start: token.indexInSource,
      end: token.indexInSource + token.lexeme.length,
    };
  }
}

export class BreakContinueOutsideLoopError extends Error {
  readonly diagnostic: RawSourceDiagnostic;
  node: ASTNode;

  constructor(node: ASTNode, kind: "break" | "continue") {
    const tok = node.startToken;
    // Matches CPython's distinct wording for each keyword.
    const detail = kind === "break" ? "'break' outside loop" : "'continue' not properly in loop";
    super(`${detail} (line ${tok.line}, col ${tok.col})`);
    this.name = "BreakContinueOutsideLoopError";
    this.diagnostic = {
      message: detail,
      start: node.startToken.indexInSource,
      end: node.endToken.indexInSource + node.endToken.lexeme.length,
    };
    this.node = node;
  }
}
