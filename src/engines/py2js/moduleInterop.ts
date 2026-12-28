import { readCompoundElements } from "../../modules/compound";

import { DataType, IDataHandler, TypedValue } from "@sourceacademy/conductor/types";
import { ModuleLoaderRunnerPlugin } from "@sourceacademy/runner-module-loader";
import { StmtNS } from "../../ast-types";
import type { ModuleDataHandler } from "../../modules/dataHandlerTypes";
import {
  isPairShaped,
  isProperList,
  Py2JsRuntime,
  Py2JsRuntimeError,
  PyOpaque,
  PyValue,
} from "./runtime";

// Only scalar conversions are safe on the synchronous callback path.
function moduleToPythonSync(value: TypedValue<DataType>): PyValue | undefined {
  switch (value.type) {
    case DataType.NUMBER:
      return value.value;
    case DataType.BOOLEAN:
      return value.value;
    case DataType.CONST_STRING:
      return value.value;
    case DataType.VOID:
    case DataType.EMPTY_LIST:
      return null;
    case DataType.OPAQUE:
      return new PyOpaque(value);
    default:
      return undefined;
  }
}

function pythonToModuleSync(value: PyValue): TypedValue<DataType> | undefined {
  if (value instanceof PyOpaque) return value.typed;
  switch (typeof value) {
    case "bigint":
      return { type: DataType.NUMBER, value: Number(value) };
    case "number":
      return { type: DataType.NUMBER, value };
    case "boolean":
      return { type: DataType.BOOLEAN, value };
    case "string":
      return { type: DataType.CONST_STRING, value };
    case "object":
      return value === null ? { type: DataType.EMPTY_LIST, value: null } : undefined;
    default:
      return undefined;
  }
}

function flattenProperList(value: PyValue[]): PyValue[] {
  const result: PyValue[] = [];
  let current: PyValue = value;
  while (isPairShaped(current)) {
    result.push(current[0]);
    current = current[1];
  }
  return result;
}

/** Converts a Python value into the module protocol, preserving imported closure identity. */
export async function pythonToModule(
  rt: Py2JsRuntime,

  dh: ModuleDataHandler,
  value: PyValue,
): Promise<TypedValue<DataType>> {
  switch (typeof value) {
    case "bigint":
      return { type: DataType.NUMBER, value: Number(value) };
    case "number":
      return { type: DataType.NUMBER, value };
    case "boolean":
      return { type: DataType.BOOLEAN, value };
    case "string":
      return { type: DataType.CONST_STRING, value };
    case "function": {
      const fn = value;
      // Preserve imported closures instead of wrapping them as Python functions.

      if (fn.moduleClosure) return fn.moduleClosure;
      async function* pyClosureFunc(
        ...args: TypedValue<DataType>[]
      ): AsyncGenerator<void, TypedValue<DataType>, undefined> {
        const nativeArgs = await Promise.all(args.map(a => moduleToPython(rt, dh, a)));

        const result = await rt.acall(fn, nativeArgs);
        return pythonToModule(rt, dh, result);
      }

      (
        pyClosureFunc as typeof pyClosureFunc & {
          sync?: (...a: TypedValue<DataType>[]) => TypedValue<DataType> | undefined;
        }
      ).sync = (...args: TypedValue<DataType>[]): TypedValue<DataType> | undefined => {
        const nativeArgs: PyValue[] = [];
        for (const a of args) {
          const converted = moduleToPythonSync(a);
          if (converted === undefined) return undefined;
          nativeArgs.push(converted);
        }
        const result = rt.callSync(fn, nativeArgs);
        const converted = pythonToModuleSync(result);
        if (converted === undefined) {
          throw new Py2JsRuntimeError(
            "TypeError",
            `${fn.pyName}() returned a value that cannot be produced by a synchronous module callback`,
          );
        }
        return converted;
      };

      const arity = fn.pyRest ? (fn.pyMinArgs ?? 0) : Math.max(0, fn.pyArity);
      return dh.closure_make(
        { returnType: DataType.ANY, args: Array(arity).fill(DataType.ANY) },
        pyClosureFunc,
        undefined,
        fn.pyRest === true,
      );
    }
    case "object":
      if (value === null) return { type: DataType.EMPTY_LIST, value: null };
      if (value instanceof PyOpaque) return value.typed;
      if (Array.isArray(value)) {
        const flatElements = isProperList(value) ? flattenProperList(value) : value;
        const elements = await Promise.all(flatElements.map(el => pythonToModule(rt, dh, el)));
        const array = await dh.array_make(DataType.ANY, elements.length, {
          type: DataType.VOID,
          value: undefined,
        });
        for (let i = 0; i < elements.length; i++) {
          await dh.array_set(
            array as unknown as TypedValue<DataType.ARRAY, DataType.VOID>,
            i,
            elements[i],
          );
        }
        return array;
      }
      throw new Py2JsRuntimeError(
        "TypeError",
        "complex values are not supported in module interop",
      );
    default:
      throw new Py2JsRuntimeError("TypeError", "unsupported value in module interop");
  }
}

/** Converts a module value into Python, retaining its export name for errors and display. */
export async function moduleToPython(
  rt: Py2JsRuntime,
  dh: ModuleDataHandler,
  value: TypedValue<DataType>,
  name = "<module function>",
): Promise<PyValue> {
  switch (value.type) {
    case DataType.NUMBER:
      return value.value;
    case DataType.INTEGER:
      return Number(value.value);
    case DataType.BOOLEAN:
      return value.value;
    case DataType.CONST_STRING:
      return value.value;
    case DataType.VOID:
    case DataType.EMPTY_LIST:
      return null;
    case DataType.OPAQUE:
      return new PyOpaque(value);
    case DataType.CLOSURE: {
      const [arity, isVararg] = await Promise.all([
        dh.closure_arity(value),
        dh.closure_is_vararg(value),
      ]);

      const syncCall = (
        dh as IDataHandler & {
          closure_call_sync?: (
            c: TypedValue<DataType.CLOSURE>,
            args: TypedValue<DataType>[],
          ) => TypedValue<DataType> | undefined;
        }
      ).closure_call_sync?.bind(dh);
      const f = rt.def(
        name,
        arity,
        (...args: PyValue[]) => {
          const typedArgs: TypedValue<DataType>[] = [];
          for (const a of args) {
            const converted = pythonToModuleSync(a);
            if (converted === undefined) {
              throw new Py2JsRuntimeError(
                "TypeError",
                `${name}() needs a frontend round-trip and cannot be called from a synchronous module callback`,
              );
            }
            typedArgs.push(converted);
          }
          const result = syncCall?.(value, typedArgs);
          if (result === undefined) {
            throw new Py2JsRuntimeError(
              "TypeError",
              `${name}() needs a frontend round-trip and cannot be called from a synchronous module callback`,
            );
          }
          // A synchronous call may already have effects; do not retry its failure asynchronously.

          const converted = moduleToPythonSync(result);
          if (converted === undefined) {
            throw new Py2JsRuntimeError(
              "TypeError",
              `${name}() returned a value that cannot be produced by a synchronous module callback`,
            );
          }
          return converted;
        },
        isVararg,
      );

      f.pyBuiltin = true;

      f.asyncBody = async (...args: PyValue[]) => {
        const typedArgs = await Promise.all(args.map(a => pythonToModule(rt, dh, a)));

        const gen = dh.closure_call(value, typedArgs, DataType.ANY);
        let step = await gen.next();
        while (!step.done) step = await gen.next();
        return moduleToPython(rt, dh, step.value);
      };

      f.moduleClosure = value;
      return f;
    }
    case DataType.PAIR:
    case DataType.ARRAY: {
      const elements = await readCompoundElements(dh, value);
      const result: PyValue[] = [];
      for (const el of elements) {
        result.push(await moduleToPython(rt, dh, el, name));
      }
      return result;
    }
  }
}

/** Whether a chunk imports a module and therefore needs asynchronous compilation. */
export function hasImports(statements: StmtNS.Stmt[]): boolean {
  return statements.some(s => s.kind === "FromImport");
}

/** Resolves module exports before compilation and binds imports in source order. */
export async function loadChunkImports(
  rt: Py2JsRuntime,
  dh: ModuleDataHandler,
  statements: StmtNS.Stmt[],
): Promise<Record<string, PyValue>> {
  const imports = statements.filter((s): s is StmtNS.FromImport => s.kind === "FromImport");
  if (imports.length === 0) return {};

  if (!ModuleLoaderRunnerPlugin.instance) {
    const message =
      "py2js: ModuleLoaderRunnerPlugin is not initialized (no module loader registered)";
    throw new Py2JsRuntimeError("SystemError", message, {
      message,
      start: imports[0].module.indexInSource,
      end: imports[0].module.indexInSource + imports[0].module.lexeme.length,
    });
  }
  const loader = ModuleLoaderRunnerPlugin.instance;

  const moduleNames = [...new Set(imports.map(node => node.module.lexeme))];
  const plugins = new Map(
    await Promise.all(
      moduleNames.map(async moduleName => {
        try {
          return [moduleName, await loader.requestModule(moduleName)] as const;
        } catch {
          const node = imports.find(item => item.module.lexeme === moduleName)!;
          const message = `Module "${moduleName}" not found.`;
          throw new Py2JsRuntimeError("ModuleNotFoundError", message, {
            message,
            start: node.module.indexInSource,
            end: node.module.indexInSource + node.module.lexeme.length,
          });
        }
      }),
    ),
  );

  const bindings: Record<string, PyValue> = Object.create(null) as Record<string, PyValue>;
  for (const node of imports) {
    const moduleName = node.module.lexeme;
    const exports = new Map(plugins.get(moduleName)!.exports.map(e => [e.symbol, e.value]));
    for (const spec of node.names) {
      const exportValue = exports.get(spec.name.lexeme);
      if (exportValue === undefined) {
        const message = `cannot import name '${spec.name.lexeme}' from '${moduleName}'`;
        throw new Py2JsRuntimeError("ImportError", message, {
          message,
          start: spec.name.indexInSource,
          end: spec.name.indexInSource + spec.name.lexeme.length,
        });
      }
      const bound = (spec.alias ?? spec.name).lexeme;
      bindings[bound] = await moduleToPython(rt, dh, exportValue, spec.name.lexeme);
    }
  }
  return bindings;
}
