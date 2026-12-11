import OpCodes from "./opcodes";
import { INPUT_PRIMITIVE_INDEX } from "./builtins";
import { PRIMITIVE_FUNCTIONS } from "./primitives";
import type { PVMLBoxType, PVMLIR } from "./types";
import { isPVMLObject } from "./types";

const APPLY_IN_UNDERLYING_PYTHON = PRIMITIVE_FUNCTIONS.get("apply_in_underlying_python");

// A synchronous run cannot be retried asynchronously once it has started (it may already have
// printed or changed something), so it is only started for code that cannot reach an imported
// module function: a call whose callee is not known until run time might be one, and so are
// `input` and the primitive that calls back into Python.
const DYNAMIC_CALLS = new Set<number>([
  OpCodes.CALL,
  OpCodes.CALLT,
  OpCodes.CALLA,
  OpCodes.CALLTA,
  OpCodes.CALLV,
  OpCodes.CALLTV,
]);

const verdicts = new WeakMap<PVMLIR, boolean>();

function primitiveRunsSynchronously(index: number): boolean {
  return index !== INPUT_PRIMITIVE_INDEX && index !== APPLY_IN_UNDERLYING_PYTHON;
}

function codeRunsSynchronously(ir: PVMLIR): boolean {
  let verdict = verdicts.get(ir);
  if (verdict === undefined) {
    verdict = true;
    for (let i = 0; i < ir.count && verdict; i++) {
      const opcode = ir.opcodes[i];
      if (DYNAMIC_CALLS.has(opcode)) verdict = false;
      else if (opcode === OpCodes.CALLP || opcode === OpCodes.CALLTP) {
        verdict = primitiveRunsSynchronously(ir.arg1s[i]);
      }
    }
    verdicts.set(ir, verdict);
  }
  return verdict;
}

/** Whether calling `func` can be run to completion without waiting for a module function. */
export function runsWithoutModuleCalls(func: PVMLBoxType): boolean {
  if (!isPVMLObject(func)) return false;
  if (func.type === "closure") return codeRunsSynchronously(func.ir);
  if (func.type === "primitive") return primitiveRunsSynchronously(func.primitiveIndex);
  return false;
}
