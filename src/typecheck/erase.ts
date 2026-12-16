import { ExprNS, StmtNS, type FunctionParam } from "../ast-types";
import type { Token } from "../tokenizer";
import { ASTNode, traverseAST } from "../validator";

/**
 * The names that a function (or lambda) binds in its own scope: its parameters, and what its body
 * assigns, defines, imports or loops over; and the names that it declares `global`.
 */
function scopeNames(
  params: FunctionParam[],
  body: StmtNS.Stmt[],
): { locals: Set<string>; globals: Set<string> } {
  const locals = new Set(params.map(param => param.lexeme));
  const globals = new Set<string>();
  const walk = (statements: StmtNS.Stmt[]) => {
    for (const stmt of statements) {
      if (stmt instanceof StmtNS.Assign) {
        if (stmt.target instanceof ExprNS.Variable) locals.add(stmt.target.name.lexeme);
      } else if (stmt instanceof StmtNS.FunctionDef) locals.add(stmt.name.lexeme);
      else if (stmt instanceof StmtNS.FromImport)
        for (const { name, alias } of stmt.names) locals.add((alias ?? name).lexeme);
      else if (stmt instanceof StmtNS.Global) stmt.names.forEach(name => globals.add(name.lexeme));
      else if (stmt instanceof StmtNS.For) {
        locals.add(stmt.target.lexeme);
        walk(stmt.body);
      } else if (stmt instanceof StmtNS.If) {
        walk(stmt.body);
        if (stmt.elseBlock) walk(stmt.elseBlock);
      } else if (stmt instanceof StmtNS.While) walk(stmt.body);
    }
  };
  walk(body);
  globals.forEach(name => locals.delete(name));
  return { locals, globals };
}

/**
 * The uses of the `types` names that refer to a local binding of the function that they are in
 * (`def f(Rune: int): print(Rune)`), not to the type: the function's own scope hides the type's name.
 * What a use refers to is decided by the innermost function around it that binds the name (then it is
 * local) or declares it `global` (then it is the module's, the type).
 */
function shadowedUses(program: ASTNode, types: ReadonlySet<string>): Set<ExprNS.Variable> {
  const functions: { names: ReturnType<typeof scopeNames>; inside: ASTNode[] }[] = [];
  // The walk visits an outer function before the functions in it.
  traverseAST(program, node => {
    if (node instanceof StmtNS.FunctionDef || node instanceof ExprNS.MultiLambda)
      functions.push({ names: scopeNames(node.parameters, node.body), inside: node.body });
    else if (node instanceof ExprNS.Lambda)
      functions.push({ names: scopeNames(node.parameters, []), inside: [node.body] });
  });
  const shadowed = new Set<ExprNS.Variable>();
  for (const { names, inside } of functions) {
    for (const name of types) {
      const hides = names.locals.has(name);
      if (!hides && !names.globals.has(name)) continue;
      for (const root of inside)
        traverseAST(root, node => {
          if (!(node instanceof ExprNS.Variable) || node.name.lexeme !== name) return;
          if (hides) shadowed.add(node);
          else shadowed.delete(node);
        });
    }
  }
  return shadowed;
}

/** Whether the statement binds `name` as a value, in its own scope or in a block of it. */
function bindsName(stmt: StmtNS.Stmt, name: string): boolean {
  if (stmt instanceof StmtNS.Assign)
    return stmt.target instanceof ExprNS.Variable && stmt.target.name.lexeme === name;
  if (stmt instanceof StmtNS.FunctionDef) return stmt.name.lexeme === name;
  if (stmt instanceof StmtNS.FromImport)
    return stmt.names.some(spec => (spec.alias ?? spec.name).lexeme === name);
  if (stmt instanceof StmtNS.For)
    return stmt.target.lexeme === name || stmt.body.some(inner => bindsName(inner, name));
  if (stmt instanceof StmtNS.While) return stmt.body.some(inner => bindsName(inner, name));
  if (stmt instanceof StmtNS.If)
    return [...stmt.body, ...(stmt.elseBlock ?? [])].some(inner => bindsName(inner, name));
  return false;
}

/** The uses of a name in the code that a program runs at its top level, not in a function or lambda. */
function topLevelUses(statements: StmtNS.Stmt[], name: string): Token[] {
  const inFunctions = new Set<ASTNode>();
  const uses: ExprNS.Variable[] = [];
  for (const stmt of statements) {
    traverseAST(stmt, node => {
      if (node instanceof StmtNS.FunctionDef || node instanceof ExprNS.MultiLambda)
        node.body.forEach(inner => traverseAST(inner, inside => inFunctions.add(inside)));
      else if (node instanceof ExprNS.Lambda)
        traverseAST(node.body, inside => inFunctions.add(inside));
      if (node instanceof ExprNS.Variable && node.name.lexeme === name) uses.push(node);
    });
  }
  return uses.filter(use => !inFunctions.has(use)).map(use => use.name);
}

export interface EraseOptions {
  /** The names that a module defines only as types: `rune` has `Rune`. */
  typeNames?: (module: string) => ReadonlySet<string> | undefined;
  /** The names that earlier chunks of a session bound only as types (`from rune import Rune`). */
  sessionTypeBindings?: ReadonlySet<string>;
  /** Every name that this program binds at its top level (`topLevelNames`): a name that it binds as a value is not a type here. */
  boundNames?: ReadonlySet<string>;
  /**
   * Called with the token of each use, as a value, of a name that is bound only as a type
   * (`print(Rune)`): such a name is not bound in the program that runs. (An annotation is not a use: it
   * is erased first.)
   */
  onValueUse?: (name: Token) => void;
  /** Called with the names that this program binds only as types (the alias if there is one). */
  onTypeBindings?: (bound: ReadonlySet<string>) => void;
}

/**
 * Erases the types of a Python §4 Typed program, in place, so that it is a Python §4 program, which
 * every engine runs:
 *
 * - parameter annotations, return annotations and type parameters of every `def` are removed,
 * - an annotated assignment `x: T = v` becomes the assignment `x = v`,
 * - a `type X = T` statement becomes `pass`,
 * - the names that a program imports from a module only as types (`from rune import Rune`: the opaque
 *   types of a module's description) are left out of the import, which becomes `pass` if no name is
 *   left: the module has no such export at run time.
 *
 * Types never change what a program does; the type checker only accepts or rejects it. Only run
 * this on a program that the typed validators accepted (`makeTypedChapter4Validators`): a
 * declaration without a value, `x: int`, would become the assignment `x = None`.
 *
 * The statements of `class`, `try`, `with` and `for a, b in` blocks are not rewritten: the
 * sublanguages that Python §4 Typed builds on do not have those statements.
 */
export function eraseTypes<T extends ASTNode>(program: T, options: EraseOptions = {}): T {
  const { typeNames = () => undefined } = options;
  // The arrays of statements to rewrite, found first: replacing statements while the tree is walked
  // would have the walk visit the new ones.
  const bodies: StmtNS.Stmt[][] = [];
  traverseAST(program, node => {
    if (node instanceof StmtNS.FileInput) bodies.push(node.statements);
    else if (node instanceof StmtNS.FunctionDef) {
      bodies.push(node.body);
      for (const param of node.parameters) delete param.annotation;
      node.returns = null;
      node.typeParams = [];
    } else if (node instanceof StmtNS.If) {
      bodies.push(node.body);
      if (node.elseBlock) bodies.push(node.elseBlock);
    } else if (node instanceof StmtNS.While || node instanceof StmtNS.For) bodies.push(node.body);
    else if (node instanceof ExprNS.MultiLambda) bodies.push(node.body);
  });
  const typeImports = new Set<string>();
  for (const body of bodies) {
    body.forEach((stmt, i) => {
      if (stmt instanceof StmtNS.AnnAssign) {
        body[i] = new StmtNS.Assign(stmt.startToken, stmt.endToken, stmt.target, stmt.value);
      } else if (stmt instanceof StmtNS.TypeAlias) {
        body[i] = new StmtNS.Pass(stmt.startToken, stmt.endToken);
      } else if (stmt instanceof StmtNS.FromImport && stmt.level === 0) {
        const types = typeNames(stmt.module.lexeme);
        if (!types) return;
        for (const { name, alias } of stmt.names)
          if (types.has(name.lexeme)) typeImports.add((alias ?? name).lexeme);
        stmt.names = stmt.names.filter(({ name }) => !types.has(name.lexeme));
        if (stmt.names.length === 0) body[i] = new StmtNS.Pass(stmt.startToken, stmt.endToken);
      }
    });
  }
  options.onTypeBindings?.(typeImports);
  const {
    onValueUse,
    sessionTypeBindings = new Set<string>(),
    boundNames = new Set<string>(),
  } = options;
  // A name that this program binds as a value, and not as a type, is a value here.
  const types = new Set(
    [...typeImports, ...sessionTypeBindings].filter(
      name => typeImports.has(name) || !boundNames.has(name),
    ),
  );
  // A name of the session that this program binds as a value only from some statement on is still the
  // session's type before it: a read in the top-level code before that statement fails, as the type
  // is not bound at run time. (In a function, which statement a use comes after is not known.)
  if (onValueUse && program instanceof StmtNS.FileInput) {
    for (const name of sessionTypeBindings) {
      if (typeImports.has(name) || !boundNames.has(name)) continue;
      const rebinding = program.statements.findIndex(stmt => bindsName(stmt, name));
      if (rebinding > 0)
        topLevelUses(program.statements.slice(0, rebinding), name).forEach(onValueUse);
    }
  }
  if (onValueUse && types.size > 0) {
    const shadowed = shadowedUses(program, types);
    traverseAST(program, node => {
      if (node instanceof ExprNS.Variable && types.has(node.name.lexeme) && !shadowed.has(node))
        onValueUse(node.name);
    });
  }
  return program;
}
