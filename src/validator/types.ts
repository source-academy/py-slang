import { ExprNS, StmtNS } from "../ast-types";
import { Environment } from "../resolver/resolver";
import { Token } from "../tokenizer";

export type ASTNode = StmtNS.Stmt | ExprNS.Expr;

export interface FeatureValidator {
  validate(node: ASTNode, env?: Environment): void;
}

export class FeatureNotSupportedError extends Error {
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
    this.node = node;
    this.line = tok.line;
    this.col = tok.col;
  }
}

/** Python §4 Typed: a `def` without the annotation that it needs. Located at `token`. */
export class MissingTypeAnnotationError extends Error {
  token: Token;

  constructor(detail: string, token: Token) {
    super(`Missing type annotation: ${detail} (line ${token.line}, col ${token.col})`);
    this.name = "MissingTypeAnnotationError";
    this.token = token;
  }
}

export class BreakContinueOutsideLoopError extends Error {
  node: ASTNode;

  constructor(node: ASTNode, kind: "break" | "continue") {
    const tok = node.startToken;
    // Matches CPython's distinct wording for each keyword.
    const detail = kind === "break" ? "'break' outside loop" : "'continue' not properly in loop";
    super(`${detail} (line ${tok.line}, col ${tok.col})`);
    this.name = "BreakContinueOutsideLoopError";
    this.node = node;
  }
}
