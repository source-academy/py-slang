import { ExprNS } from "../../ast-types";
import { RuntimeSourceError } from "../../errors";
import linkedList from "../../stdlib/linked-list";
import { LlistOps, llistText } from "../../stdlib/llist-text";
import math from "../../stdlib/math";
import misc from "../../stdlib/misc";
import { Token, TokenType } from "../../tokenizer";
import { PyComplexNumber } from "../../types/value-types";
import { Context } from "../cse/context";
import type { Value } from "../cse/stash";
import { BRIDGED_BUILTINS } from "./bridgedBuiltins";
import { GC_OBJECT_HEADER_SIZE, TYPE_TAG } from "./runtime";
import type { WasmTimers } from "./timers";
import type { WasmExports } from "./types";

/** A Call node whose callee carries the builtin's name, so errors that name
 * the callee ("unsupported argument type for math_sin...") stay accurate
 * (same trick as py2js's stdlibBridge.ts). */
function syntheticCallNode(name: string): ExprNS.Call {
  const token = new Token(TokenType.NAME, name, 1, 0, 0);
  token.synthetic = true;
  const callee = new ExprNS.Variable(token, token, token);
  return new ExprNS.Call(token, token, callee, []);
}

type SyncBuiltin = (
  args: Value[],
  source: string,
  command: ExprNS.Call,
  context: Context,
) => Value | undefined;

function decodeArgument(
  memory: WebAssembly.Memory,
  dataEnd: number,
  tag: number,
  val: bigint,
): Value {
  switch (tag) {
    case TYPE_TAG.INT:
      return { type: "bigint", value: val };
    case TYPE_TAG.FLOAT: {
      const buf = new ArrayBuffer(8);
      new DataView(buf).setBigInt64(0, val, true);
      return { type: "number", value: new DataView(buf).getFloat64(0, true) };
    }
    case TYPE_TAG.BOOL:
      return { type: "bool", value: val !== 0n };
    case TYPE_TAG.COMPLEX: {
      const dv = new DataView(memory.buffer, Number(val), 16);
      return {
        type: "complex",
        value: new PyComplexNumber(dv.getFloat64(0, true), dv.getFloat64(8, true)),
      };
    }
    // `complex("1+2j")` is the one bridged function that takes a string, so
    // its payload (ptr << 32 | length) is really decoded. Literals live in
    // the data segment below `dataEnd`; heap strings carry a GC header.
    case TYPE_TAG.STRING: {
      const ptr = Number(val >> 32n);
      const len = Number(val & 0xffffffffn);
      const offset = ptr < dataEnd ? ptr : ptr + GC_OBJECT_HEADER_SIZE;
      return {
        type: "string",
        value: new TextDecoder("utf8", { ignoreBOM: true }).decode(
          new Uint8Array(memory.buffer, offset, len),
        ),
      };
    }
    // Only the *type* of the remaining kinds matters (no bridged function
    // accepts them, and the builtin's own check names the type it rejects).
    case TYPE_TAG.LIST:
    case TYPE_TAG.TUPLE:
      return { type: "list", value: [] };
    default:
      return { type: "none" };
  }
}

function encodeResult(exports: WasmExports, name: string, result: Value | undefined) {
  switch (result?.type) {
    case "bigint":
      return exports.makeInt(result.value);
    case "number":
      return exports.makeFloat(result.value);
    case "bool":
      return exports.makeBool(result.value ? 1 : 0);
    case "complex":
      return exports.makeComplex(result.value.real, result.value.imag);
    case "none":
      return exports.makeNone();
    default:
      throw new Error(`SystemError: ${name} returned a value the WASM engine cannot represent`);
  }
}

/**
 * The `builtin.call` host import: runs the stdlib builtin that
 * BRIDGED_BUILTINS[id] names on the (tag, value) arguments, and converts the
 * numeric/bool result back into a WASM value.
 */
export function createBuiltinBridge(
  memory: WebAssembly.Memory,
  getExports: () => WasmExports | null,
  dataEnd: number,
  getTimers: () => WasmTimers | undefined = () => undefined,
  /** Python's repr of a value, as `log_list` shows a list element. */
  render: (tag: number, value: bigint) => string = () => "",
  print: (text: string) => void = () => undefined,
) {
  const context = new Context();
  const table = BRIDGED_BUILTINS.map(entry => {
    const group = entry.group === "math" ? math : entry.group === "misc" ? misc : linkedList;
    const builtin = group.builtins.get(entry.name);
    if (builtin?.type !== "builtin") {
      throw new Error(`bridged builtin '${entry.name}' is missing from the ${entry.group} group`);
    }
    return {
      entry,
      call: builtin.func as SyncBuiltin,
      node: syntheticCallNode(entry.name),
    };
  });

  return (
    id: number,
    t1: number,
    v1: bigint,
    t2: number,
    v2: bigint,
    t3: number,
    v3: bigint,
  ): [number, bigint] => {
    const exports = getExports();
    if (!exports) throw new Error("WASM exports not initialised");
    const { entry, call, node } = table[id];
    if (entry.name === "set_timeout" || entry.name === "clear_all_timeout") {
      return timerCall(entry.name, getTimers(), [
        [t1, v1],
        [t2, v2],
      ]);
    }
    if (entry.name === "print_llist") {
      print(printLlist(memory, [t1, v1], render));
      return [TYPE_TAG.NONE, 0n];
    }
    const raw: [number, bigint][] = [
      [t1, v1],
      [t2, v2],
      [t3, v3],
    ];
    const fixed = raw.slice(0, entry.arity);
    const args = fixed.map(([tag, val]) => decodeArgument(memory, dataEnd, tag, val));
    if (entry.variadic) {
      // The rest list follows the fixed arguments: (ptr << 32 | length), with
      // 12-byte (tag u32, value u64) elements after the GC header.
      const [, listVal] = raw[entry.arity];
      const pointer = Number(listVal >> 32n) + GC_OBJECT_HEADER_SIZE;
      const length = Number(listVal & 0xffffffffn);
      const view = new DataView(memory.buffer, pointer, length * 12);
      for (let i = 0; i < length; i++) {
        args.push(
          decodeArgument(
            memory,
            dataEnd,
            view.getUint32(i * 12, true),
            view.getBigInt64(i * 12 + 4, true),
          ),
        );
      }
    }
    let result: Value | undefined;
    try {
      result = call(args, "", node, context);
    } catch (e) {
      // handleRuntimeError throws a plain RuntimeSourceError object, which is
      // not an Error: surface it as one, keeping the "XError: ..." message.
      if (e instanceof RuntimeSourceError) throw new Error(e.message);
      throw e;
    }
    return encodeResult(exports, entry.name, result);
  };
}

// set_timeout's callback is a closure, which decodeArgument cannot represent, so the timers read
// the raw (tag, value) pairs.
function timerCall(
  name: string,
  timers: WasmTimers | undefined,
  args: [number, bigint][],
): [number, bigint] {
  if (!timers) throw new Error(`RuntimeError: ${name}() is not available here`);
  if (name === "clear_all_timeout") {
    timers.clearAll();
  } else {
    const [[callee, calleeValue], [delay, delayValue]] = args;
    if (callee !== TYPE_TAG.CLOSURE) {
      throw new Error("TypeError: set_timeout() expects a function as its first argument");
    }
    if (delay !== TYPE_TAG.INT && delay !== TYPE_TAG.FLOAT) {
      throw new Error("TypeError: set_timeout() expects a number as its second argument");
    }
    const milliseconds =
      delay === TYPE_TAG.INT
        ? Number(delayValue)
        : new DataView(new BigInt64Array([delayValue]).buffer).getFloat64(0, true);
    timers.schedule(callee, calleeValue, milliseconds);
  }
  return [TYPE_TAG.NONE, 0n];
}

type Slot = [number, bigint];

// A pair is a 2-element list; its slots are 12 bytes (tag u32, value u64) after the GC header.
// Rendering a leaf never allocates, so no pair moves while this walk holds addresses.
function printLlist(
  memory: WebAssembly.Memory,
  root: Slot,
  render: (tag: number, value: bigint) => string,
): string {
  const view = new DataView(memory.buffer);
  const pairs = new Map<number, readonly [Slot, Slot]>();
  const ops: LlistOps<Slot> = {
    parts: ([tag, value]) => {
      if (tag !== TYPE_TAG.LIST || (value & 0xffffffffn) !== 2n) return undefined;
      const address = Number(value >> 32n) + GC_OBJECT_HEADER_SIZE;
      let cell = pairs.get(address);
      if (!cell) {
        const slot = (i: number): Slot => [
          view.getUint32(address + i * 12, true),
          view.getBigUint64(address + i * 12 + 4, true),
        ];
        cell = [slot(0), slot(1)];
        pairs.set(address, cell);
      }
      return cell;
    },
    isNone: ([tag]) => tag === TYPE_TAG.NONE,
    leaf: ([tag, value]) => render(tag, value),
  };
  return llistText(root, ops);
}
