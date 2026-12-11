import { readCompoundElements } from "../../modules/compound";
import { DataType, TypedValue } from "@sourceacademy/conductor/types";
import type { ModuleDataHandler } from "../../modules/dataHandlerTypes";
import { PRIMITIVE_MIN_ARGS } from "./builtins";
import { PVMLInterpreterError } from "./errors";
import { PVMLBoxType, PVMLExtern, PVMLHostCall, getPVMLType, isPVMLObject } from "./types";

/** Converts a conductor module value into a PVML runtime value. `name` is
 * the module export's symbol, used only to label the resulting extern for
 * display/error messages. */
export async function moduleToPvml(
  dh: ModuleDataHandler,
  value: TypedValue<DataType> | undefined | null,
  name: string,
): Promise<PVMLBoxType> {
  // A void-returning module function's generator settles with its final
  // step.value left undefined -- matches DataType.VOID's own null-mapping
  // below (both mean Python's None), not a malformed module response.
  if (value === undefined || value === null) {
    return null;
  }
  switch (value.type) {
    case DataType.NUMBER:
      return value.value;
    case DataType.INTEGER:
      // py-slang never produces DataType.INTEGER itself (see pvmlToModule's bigint case below) -
      // per Martin, integers stay out of the module interface entirely, numbers crossing a module
      // boundary are always floats. Only here for switch exhaustiveness over conductor's DataType.
      return Number(value.value);
    case DataType.BOOLEAN:
      return value.value;
    case DataType.CONST_STRING:
      return value.value;
    case DataType.VOID:
    case DataType.EMPTY_LIST:
      // Matches CSE's moduleToPython: both a module function's void return
      // and the empty list map onto Python's None (SICPy's empty list).
      return null;
    case DataType.ARRAY:
    case DataType.PAIR: {
      // Untyped and recursive, uniformly for both: per Martin, a PAIR is just a 2-element array,
      // not a distinct concept - one shared conversion, not a separate case per DataType. PVML
      // represents both the same way anyway (the shape pair()/vectorToPvmlList already build, see
      // builtins.ts). Deliberately NOT list_to_vec: that expects a chain terminating in
      // EMPTY_LIST (a *proper list*), which a raw dotted pair (e.g. Sound's (wave, duration))
      // doesn't satisfy - this reads exactly the compound value's own elements, nothing more.
      const elements = await readCompoundElements(dh, value);
      return {
        type: "array",
        elements: await Promise.all(elements.map(el => moduleToPvml(dh, el, name))),
      };
    }
    case DataType.OPAQUE:
      return { type: "opaque", value };
    case DataType.CLOSURE: {
      const closureValue = value;
      const extern: PVMLExtern = {
        type: "extern",
        name,
        fn: async (args: PVMLBoxType[], callPvml: PVMLHostCall) => {
          const converted = await Promise.all(args.map(a => pvmlToModule(dh, a, callPvml)));
          // Drive the module function's async generator to completion. Its
          // yields exist so a machine-pumping evaluator (the CSE machine)
          // can interleave steps; PVML callbacks re-enter synchronously via
          // callPvml instead, so the yields are simply awaited past.
          const gen = dh.closure_call(closureValue, converted, DataType.ANY);
          let step = await gen.next();
          while (!step.done) {
            step = await gen.next();
          }
          return moduleToPvml(dh, step.value, name);
        },
        // Carries the exact conductor closure identity through - see PVMLExtern's doc comment for
        // why (pvmlToModule's fast path when this same value later crosses back into a module).
        originalClosure: closureValue,
      };
      return extern;
    }
  }
}

// Only scalar conversions are safe on the synchronous callback path.
function moduleToPvmlSync(value: TypedValue<DataType>): { value: PVMLBoxType } | undefined {
  switch (value.type) {
    case DataType.NUMBER:
    case DataType.BOOLEAN:
    case DataType.CONST_STRING:
      return { value: value.value };
    case DataType.VOID:
    case DataType.EMPTY_LIST:
      return { value: null };
    case DataType.OPAQUE:
      return { value: { type: "opaque", value } };
    default:
      return undefined;
  }
}

function pvmlToModuleSync(value: PVMLBoxType): TypedValue<DataType> | undefined {
  if (value === null || value === undefined) return { type: DataType.EMPTY_LIST, value: null };
  switch (typeof value) {
    case "number":
      return { type: DataType.NUMBER, value };
    case "bigint":
      return { type: DataType.NUMBER, value: Number(value) };
    case "boolean":
      return { type: DataType.BOOLEAN, value };
    case "string":
      return { type: DataType.CONST_STRING, value };
  }
  return isPVMLObject(value) && value.type === "opaque"
    ? (value.value as TypedValue<DataType.OPAQUE>)
    : undefined;
}

/** Converts a PVML runtime value into a conductor module value — the reverse
 * of moduleToPvml, used for the arguments of an extern (module function)
 * call. `callPvml` re-enters the interpreter when the module later invokes a
 * converted PVML closure/primitive. */
export async function pvmlToModule(
  dh: ModuleDataHandler,
  value: PVMLBoxType,
  callPvml: PVMLHostCall,
): Promise<TypedValue<DataType>> {
  if (value === null || value === undefined) {
    return { type: DataType.EMPTY_LIST, value: null };
  }
  if (typeof value === "number") {
    return { type: DataType.NUMBER, value };
  }
  if (typeof value === "bigint") {
    // Matches CSE's pythonToModule bigint case: module signatures only know
    // NUMBER, so Python ints cross the boundary as floats.
    return { type: DataType.NUMBER, value: Number(value) };
  }
  if (typeof value === "boolean") {
    return { type: DataType.BOOLEAN, value };
  }
  if (typeof value === "string") {
    return { type: DataType.CONST_STRING, value };
  }
  if (isPVMLObject(value)) {
    switch (value.type) {
      case "opaque":
        // Round-trips the exact TypedValue the module handed out — see
        // PVMLOpaque's doc comment for why `value` is typed unknown.
        return value.value as TypedValue<DataType.OPAQUE>;
      case "array": {
        // Untyped and recursive: per Martin, a pair is just an array of length 2, not a distinct
        // concept - build every PVML array (of any length, 2 included, whether it's a fresh list
        // literal, a pair()/vectorToPvmlList result, or a module PAIR round-tripped back through
        // PVML) the same way, as a flat DataType.ARRAY, recursively converting each element. No
        // more origin-tagging or length-based branching needed - list_to_vec/pair_head/pair_tail
        // (see GenericDataHandler) already read an ARRAY the same as a PAIR/EMPTY_LIST chain, so a
        // module declaring LIST or PAIR still works unchanged.
        //
        // No empty-list special case: EMPTY_LIST is also what Python's None maps to (see
        // moduleToPvml's own EMPTY_LIST case), so returning it here for [] would make [] and None
        // collide on the way back out - exactly the kind of ambiguity this whole redesign exists
        // to remove. A genuine 0-length ARRAY round-trips back through moduleToPvml's ARRAY case
        // as a real [], not None.
        const elements = await Promise.all(
          value.elements.map(el => pvmlToModule(dh, el, callPvml)),
        );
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
      case "extern":
        // This extern already carries the exact conductor closure it was minted from (see
        // PVMLExtern's doc comment) - hand that back directly instead of wrapping it in a new
        // closure_make'd callback. Mirrors the CSE machine's own pythonToModule fast path ("case
        // builtin: if 'id' in value.func"). Without this, a closure that round-trips across the
        // module boundary (e.g. sound's sine_sound producing a wave that play() samples 44100
        // times/sec) pays a fresh dispatchCall/invokeValueAsync round trip on *every* sample
        // instead of a direct closureMap lookup - measured at ~2.4x the per-sample cost of the
        // equivalent CSE path for exactly this shape.
        if (value.originalClosure) {
          return value.originalClosure;
        }
        throw new Error(
          "PVML extern value is missing its original conductor closure (shouldn't happen, please report this bug)",
        );
      // No originalClosure (shouldn't happen for any extern moduleToPvml creates today, but fall
      // through to the general wrapping path below rather than assume it can't occur).
      case "closure":
      case "primitive": {
        // Any callable PVML value a module receives becomes a conductor
        // closure that re-enters the interpreter (see PVMLHostCall).
        // dispatchCall handles closure and primitive values uniformly.
        const arity =
          value.type === "closure"
            ? value.ir.numArgs
            : (PRIMITIVE_MIN_ARGS.get(value.primitiveIndex) ?? 0);
        const isVararg = value.type === "primitive" || value.ir.hasRestParam;
        async function* callback(
          ...args: TypedValue<DataType>[]
        ): AsyncGenerator<void, TypedValue<DataType>, undefined> {
          const pvmlArgs = await Promise.all(args.map(a => moduleToPvml(dh, a, "callback")));
          const result = await callPvml(value, pvmlArgs);
          return pvmlToModule(dh, result, callPvml);
        }
        // closure_call_sync finds this twin. Like py2js's, it only takes scalar arguments and
        // gives scalar results; undefined (nothing has run) sends the caller to the asynchronous
        // path, and a result that is not a scalar cannot be returned and must not be retried.
        (
          callback as typeof callback & {
            sync?: (...a: TypedValue<DataType>[]) => TypedValue<DataType> | undefined;
          }
        ).sync = (...args: TypedValue<DataType>[]): TypedValue<DataType> | undefined => {
          if (!callPvml.sync) return undefined;
          const pvmlArgs: PVMLBoxType[] = [];
          for (const arg of args) {
            const converted = moduleToPvmlSync(arg);
            if (converted === undefined) return undefined;
            pvmlArgs.push(converted.value);
          }
          const outcome = callPvml.sync(value, pvmlArgs);
          if (outcome === undefined) return undefined;
          const result = pvmlToModuleSync(outcome.value);
          if (result === undefined) {
            throw new PVMLInterpreterError(
              "TypeError: the function returned a value that cannot be produced by a synchronous module callback",
            );
          }
          return result;
        };
        return dh.closure_make(
          { returnType: DataType.ANY, args: Array(arity).fill(DataType.ANY) },
          callback,
          undefined,
          isVararg,
        );
      }
    }
  }
  throw new Error(
    `This construct is not supported in module interop (PVML value of type '${getPVMLType(value)}')`,
  );
}
