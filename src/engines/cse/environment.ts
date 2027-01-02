import { ExprNS } from "../../ast-types";
import { MissingRequiredPositionalError, TooManyPositionalArgumentsError } from "../../errors";
import { Closure } from "./closure";
import { Context } from "./context";
import { handleRuntimeError } from "./error";
import { ListValue, Value } from "./stash";

/**
 * Sentinel stored in a Frame for a local variable that has been allocated (by CALL,
 * per its owning function's static scan of assignments/def/for-targets) but not yet
 * assigned a value. Distinguishes "declared, no value yet" from "no such local" so
 * reads can raise the correct Python-shaped error instead of silently resolving to an
 * unrelated binding of the same name further up the environment chain.
 */
export const UNASSIGNED = Symbol("unassigned");

export interface Frame {
  [name: string]: Value | typeof UNASSIGNED;
}

/**
 * An Environment represents a scope in the execution of the program.
 */
export interface Environment {
  readonly id: string;

  /**
   * The name of the environment, for debugging purposes.
   * For example, the global environment is named "global", the environment created by a function call is named after the function, and block environments are named "blockEnvironment".
   */
  name: string;

  /**
   * The parent environment, or null if this is the global environment.
   * Environments form a linked list, with the global environment at the end.
   */
  tail: Environment | null;

  /**
   * The expression that led to the creation of this environment, if applicable.
   */
  callExpression?: ExprNS.Call;

  /** For the frame of a predefined function: the student's call that led to it. */
  studentCall?: ExprNS.Call;

  /**
   * The variable bindings created in the innermost scope.
   */
  head: Frame;

  /**
   * The closure associated with this environment, if this environment was created as part of a function call.
   */
  closure?: Closure;
}

export const uniqueId = (context: Context): string => {
  return `${context.runtime.objectCount++}`;
};

export const isPredefinedEnvironment = (environment: Environment | null): boolean => {
  if (environment === null) return false;
  // Only an environment without a closure is named by the machine: a student's function can have
  // either name.
  if (!environment.closure) {
    if (environment.name === "programEnvironment") return false;
    if (environment.name === "prelude") return true;
  }
  return isPredefinedEnvironment(environment.tail);
};

export const createEnvironment = (
  source: string,
  context: Context,
  closure: Closure,
  args: Value[],
  callExpression: ExprNS.Call,
): Environment => {
  const environment: Environment = {
    name: closure.node.kind === "FunctionDef" ? closure.node.name.lexeme : "lambda",
    tail: closure.environment,
    head: {},
    id: uniqueId(context),
    callExpression: callExpression,
    closure: closure,
  };

  const isVariadic = closure.node.parameters.some(param => param.isStarred);
  let consumed = false;
  closure.node.parameters.forEach((paramToken, index) => {
    if (consumed) {
      return;
    }
    const paramName = paramToken.lexeme;
    if (paramToken.isStarred) {
      // Rest parameter: collect remaining args into a list value.
      // Spread flattening in the Application handler detects these via
      // val.type === "list" and expands val.value inline.
      const restArgs: ListValue = { type: "list", value: args.slice(index) };
      environment.head[paramName] = restArgs;
      consumed = true;
      return;
    }
    if (index >= args.length) {
      handleRuntimeError(
        context,
        new MissingRequiredPositionalError(
          source,
          callExpression,
          environment.name,
          isVariadic ? index + 1 : closure.node.parameters.length,
          args,
          isVariadic,
        ),
      );
    }
    if (!consumed) {
      // If we have already consumed the rest argument, the remaining are keyword-only arguments
      environment.head[paramName] = args[index];
    }
  });
  if (!isVariadic && args.length > closure.node.parameters.length) {
    handleRuntimeError(
      context,
      new TooManyPositionalArgumentsError(
        source,
        callExpression,
        environment.name,
        closure.node.parameters.length,
        args,
        isVariadic,
      ),
    );
  }

  // Allocate every local of this function (assignment/def/for targets, minus params
  // already bound above) as UNASSIGNED right now, at CALL time — not lazily, whenever
  // its first assignment happens to execute. This makes reads that race ahead of their
  // binding (temporal-dead-zone reads, including free-variable reads from a nested
  // closure) find an unassigned cell owned by this frame instead of falling through to
  // an unrelated binding of the same name further up the chain (e.g. a global).
  for (const name of closure.localVariables) {
    if (!Object.prototype.hasOwnProperty.call(environment.head, name)) {
      environment.head[name] = UNASSIGNED;
    }
  }

  return environment;
};

export const createSimpleEnvironment = (
  context: Context,
  name: string,
  tail: Environment | null = null,
): Environment => {
  return {
    id: uniqueId(context),
    name,
    tail,
    head: {},
    // TODO(#682): callExpression is optional and can be provided as needed.
  };
};

export const createProgramEnvironment = (context: Context, isPrelude: boolean): Environment => {
  return createSimpleEnvironment(
    context,
    isPrelude ? "prelude" : "programEnvironment",
    isPrelude
      ? getGlobalEnvironment(context)
      : getPreludeEnvironment(context) || getGlobalEnvironment(context),
  );
};

export const currentEnvironment = (context: Context): Environment => {
  return context.runtime.environments[0];
};

// A student's function can have the name too, but its environment has a closure.
export const isProgramEnvironment = (environment: Environment): boolean =>
  environment.name === "programEnvironment" && !environment.closure;

export const getGlobalEnvironment = (context: Context): Environment | null => {
  const envs = context.runtime.environments;
  return envs.length > 0 ? envs[envs.length - 1] : null;
};

export const getPreludeEnvironment = (context: Context): Environment | null => {
  const envs = context.runtime.environments;
  return envs.length > 1 ? envs[envs.length - 2] : null;
};

export const popEnvironment = (context: Context) => context.runtime.environments.shift();

export const pushEnvironment = (context: Context, environment: Environment) => {
  context.runtime.environments.unshift(environment);
};
