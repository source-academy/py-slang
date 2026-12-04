import { Environment } from "../cse/environment";
import { BuiltinValue, FunctionValue, Value } from "../cse/stash";
import { PyComplexNumber } from "../../types";
import { PRIMITIVE_FUNCTIONS } from "./primitives";
import { isPVMLObject, PVMLBoxType } from "./types";

// Formatting reads only the function name, so no executable environment is needed.
const PLACEHOLDER_ENV: Environment = { id: "pvml", name: "pvml", tail: null, head: {} };

function functionDisplayValue(name: string): FunctionValue {
  return { type: "function", name, params: [], body: [], env: PLACEHOLDER_ENV };
}

// The first name for each index is canonical; later entries can be aliases.
let primitiveNames: ReadonlyMap<number, string> | undefined;
function primitiveNameOf(primitiveIndex: number): string | undefined {
  if (!primitiveNames) {
    const names = new Map<number, string>();
    for (const [name, index] of PRIMITIVE_FUNCTIONS) {
      if (!names.has(index)) names.set(index, name);
    }
    primitiveNames = names;
  }
  return primitiveNames.get(primitiveIndex);
}

function builtinDisplayValue(primitiveIndex: number): BuiltinValue {
  return {
    type: "builtin",
    name: primitiveNameOf(primitiveIndex) ?? `#${primitiveIndex}`,
    func: () => undefined,
    minArgs: 0,
  };
}

/** Converts a PVML value for Python formatting, preserving recursive list identity. */
export function pvmlBoxToCseValue(
  value: PVMLBoxType,
  // Preserve cycles and shared identity when converting lists.

  seen: Map<object, Value> = new Map(),
): Value {
  if (value === null || value === undefined) {
    return { type: "none" };
  }
  if (typeof value === "number") {
    return { type: "number", value };
  }
  if (typeof value === "bigint") {
    return { type: "bigint", value };
  }
  if (typeof value === "boolean") {
    return { type: "bool", value };
  }
  if (typeof value === "string") {
    return { type: "string", value };
  }
  if (value instanceof PyComplexNumber) {
    return { type: "complex", value };
  }
  if (isPVMLObject(value)) {
    switch (value.type) {
      case "array": {
        const known = seen.get(value);
        if (known) return known;
        const list: Value = { type: "list", value: [] };
        seen.set(value, list);
        for (const element of value.elements) list.value.push(pvmlBoxToCseValue(element, seen));
        return list;
      }
      case "closure":
        return functionDisplayValue(value.ir.functionName);
      case "primitive":
        return builtinDisplayValue(value.primitiveIndex);
      case "iterator":
        throw new Error("TypeError: cannot convert an iterator to a string");

      case "opaque":
        return { type: "opaque", value: value.value };

      case "extern":
        return { type: "builtin", name: value.name, func: () => undefined, minArgs: 0 };
    }
  }
  throw new Error(`TypeError: cannot convert PVML value of type '${typeof value}' to a string`);
}

/** Converts scalar and list values produced by the parser into PVML values. */
export function cseValueToPvmlBox(value: Value): PVMLBoxType {
  switch (value.type) {
    case "none":
      return null;
    case "number":
    case "bigint":
    case "string":
    case "bool":
    case "complex":
      return value.value;
    case "list":
      return { type: "array", elements: value.value.map(cseValueToPvmlBox) };
    default:
      throw new Error(
        `TypeError: cannot convert CSE value of type '${value.type}' to a PVML value ` +
          `(parse()/tokenize() never produce this type)`,
      );
  }
}
