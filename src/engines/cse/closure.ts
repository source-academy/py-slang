import { ExprNS, StmtNS } from "../../ast-types";
import { Context } from "./context";
import { Environment, uniqueId } from "./environment";
export { isStatementSequence } from "./guards";

/** A function body paired with its lexical environment. */
export class Closure {
  public readonly id: string;

  public node: StmtNS.FunctionDef | ExprNS.Lambda;

  public environment: Environment;
  public context: Context;
  public readonly predefined: boolean;
  public originalNode?: StmtNS.FunctionDef | ExprNS.Lambda;

  public localVariables: Set<string>;

  public globalVariables: Set<string>;

  public nonlocalVariables: Set<string>;

  constructor(
    node: StmtNS.FunctionDef | ExprNS.Lambda,
    environment: Environment,
    context: Context,
    predefined: boolean = false,
    localVariables: Set<string> = new Set(),
    globalVariables: Set<string> = new Set(),
    nonlocalVariables: Set<string> = new Set(),
  ) {
    this.id = uniqueId(context);
    this.node = node;
    this.environment = environment;
    this.context = context;
    this.predefined = predefined;
    this.originalNode = node;
    this.localVariables = localVariables;
    this.globalVariables = globalVariables;
    this.nonlocalVariables = nonlocalVariables;
  }

  static makeFromFunctionDef(
    node: StmtNS.FunctionDef,
    environment: Environment,
    context: Context,
    localVariables: Set<string>,
    globalVariables: Set<string> = new Set(),
    nonlocalVariables: Set<string> = new Set(),
  ): Closure {
    const closure = new Closure(
      node,
      environment,
      context,
      false,
      localVariables,
      globalVariables,
      nonlocalVariables,
    );
    return closure;
  }

  static makeFromLambda(
    node: ExprNS.Lambda,
    environment: Environment,
    context: Context,
    localVariables: Set<string>,
  ): Closure {
    const closure = new Closure(node, environment, context, false, localVariables);
    return closure;
  }
}
