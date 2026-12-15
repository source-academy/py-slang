import { ExprNS, StmtNS } from "../../ast-types";
import math from "../../stdlib/math";
import { Closure } from "./closure";
import { Environment, UNASSIGNED } from "./environment";
import { BuiltinValue, Value } from "./stash";
import { getProgramEnvironment, resolvesToGlobal } from "./utils";

// A synchronous run cannot be retried asynchronously once it has started (it may already have
// printed or changed something), so it is only started for code that cannot reach an imported
// module function or an asynchronous builtin. That is decided before the first step: every call
// in the body must name a builtin of the math group, which are plain synchronous functions.
const SYNC_BUILTINS = math.builtins;

type Scan = { callees: Set<string> } | undefined;

const scans = new WeakMap<object, Scan>();

function scanBody(node: unknown, callees: Set<string>, seen: Set<object>): boolean {
  if (!node || typeof node !== "object") return true;
  if (seen.has(node)) return true;
  seen.add(node);
  if (Array.isArray(node)) return node.every(child => scanBody(child, callees, seen));
  const kind = (node as { kind?: unknown }).kind;
  if (kind === "FunctionDef" || kind === "Lambda" || kind === "MultiLambda") return false;
  if (kind === "Call") {
    const callee = (node as ExprNS.Call).callee;
    if (callee.kind !== "Variable") return false;
    callees.add((callee as ExprNS.Variable).name.lexeme);
  }
  return Object.values(node).every(child => scanBody(child, callees, seen));
}

function scan(closure: Closure): Scan {
  const node = closure.node;
  if (scans.has(node)) return scans.get(node);
  const callees = new Set<string>();
  const body: ExprNS.Expr | StmtNS.Stmt[] = node.body;
  const result = scanBody(body, callees, new Set()) ? { callees } : undefined;
  scans.set(node, result);
  return result;
}

export function isSyncBuiltin(value: Value | undefined): value is BuiltinValue {
  return (
    value?.type === "builtin" &&
    !("id" in value.func) &&
    SYNC_BUILTINS.get(value.name) !== undefined
  );
}

// Resolves a free name the way the interpreter does for a function body: a `global` declaration
// in this function or an enclosing one sends the lookup to the module level.
function lookup(closure: Closure, name: string): Value | typeof UNASSIGNED | undefined {
  const start = resolvesToGlobal(closure.environment, name)
    ? getProgramEnvironment(closure.context)
    : closure.environment;
  for (let e: Environment | null = start; e; e = e.tail) {
    if (Object.prototype.hasOwnProperty.call(e.head, name)) return e.head[name];
  }
  return closure.context.nativeStorage.builtins.get(name);
}

/** Whether calling `closure` can run to completion without waiting for a module function. */
export function runsWithoutModuleCalls(closure: Closure): boolean {
  const scanned = scan(closure);
  if (scanned === undefined) return false;
  const params = new Set(closure.node.parameters.map(p => p.lexeme));
  for (const name of scanned.callees) {
    // A name the function binds, or declares global or nonlocal, could be rebound while it runs.
    if (
      params.has(name) ||
      closure.localVariables.has(name) ||
      closure.globalVariables.has(name) ||
      closure.nonlocalVariables.has(name)
    ) {
      return false;
    }
    const value = lookup(closure, name);
    if (value === UNASSIGNED || !isSyncBuiltin(value)) return false;
  }
  return true;
}
