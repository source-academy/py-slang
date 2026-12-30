import { parse } from "../../parser";
import pythonLexer from "../../parser/lexer";
import { toAstToken } from "../../parser/token-bridge";
import { friendlyTypeName } from "../cse/types";
import { numericCompare, pythonMod } from "../cse/utils";
import {
  floorDivideFloats,
  moduloFloats,
  powerFloats,
  powerIntNegative,
  PyArithError,
  toFloat,
  trueDivideInts,
} from "../../stdlib/py-arithmetic";
import { BigIntTable } from "./bigints";
import { PyComplexNumber } from "../../types/value-types";
import { structurallyEqual } from "../../stdlib/structural-equality";
import { escape, toPythonFloat } from "../../stdlib/utils";
import { createBuiltinBridge, restList } from "./builtinBridge";
import { getJspi } from "./moduleInterop";
import { MetacircularGenerator } from "./metacircularGenerator";
import {
  ARITHMETIC_OP_TAG,
  COMPARISON_OP_TAG,
  ERROR_MAP,
  GC_OBJECT_HEADER_SIZE,
  TYPE_TAG,
} from "./runtime";
import type { PyValue } from "../py2js/runtime";
import type { WasmTimers } from "./timers";
import type { WasmExports } from "./types";

/** Encodes `text` as UTF-8 into freshly `malloc`'d WASM memory and tags it
 * as a string value — the allocation half of what `str()`/`repr()` (see the
 * `stringify` host imports below) and `tokenize` both need: computing text
 * on the JS side, then handing a real WASM value back to the caller.
 * Mirrors `tokenize`'s own inline version of this exact sequence. */
function allocateWasmString(
  wasmExports: WasmExports,
  memory: WebAssembly.Memory,
  text: string,
): [number, bigint] {
  const bytes = new TextEncoder().encode(text);
  const heapPointer = wasmExports.malloc(bytes.length + GC_OBJECT_HEADER_SIZE);
  const dataView = new DataView(memory.buffer);
  for (let i = 0; i < GC_OBJECT_HEADER_SIZE; i++) {
    dataView.setUint8(heapPointer + i, 0);
  }
  bytes.forEach((byte, i) => dataView.setUint8(heapPointer + GC_OBJECT_HEADER_SIZE + i, byte));
  return wasmExports.makeString(heapPointer, bytes.length);
}

/** Decodes a (tag, val) operand pair into the JS numeric representation
 * arith.ext's host-side computation works with: an int stays a bigint, a
 * float's bit-reinterpreted i64 is read back out as a JS number, and a
 * complex operand's real/imag pair is read directly off the GC heap at its
 * pointer (mirroring operators.ts's own f64.load(...)/f64.load(...+8) reads
 * for complex operands elsewhere in the runtime). */
function decodeArithOperand(
  memory: WebAssembly.Memory,
  bigints: BigIntTable,
  tag: number,
  val: bigint,
): bigint | number | PyComplexNumber {
  switch (tag) {
    case TYPE_TAG.INT:
      return val;
    case TYPE_TAG.BIGINT:
      return bigints.get(val);
    case TYPE_TAG.FLOAT: {
      const buf = new ArrayBuffer(8);
      new DataView(buf).setBigInt64(0, val, true);
      return new DataView(buf).getFloat64(0, true);
    }
    case TYPE_TAG.COMPLEX: {
      const dv = new DataView(memory.buffer, Number(val), 16);
      return new PyComplexNumber(dv.getFloat64(0, true), dv.getFloat64(8, true));
    }
    default:
      throw new Error(ERROR_MAP.ARITH_OP_UNKNOWN_TYPE);
  }
}

function pythonTypeNameOfTag(tag: number): string {
  switch (tag) {
    case TYPE_TAG.INT:
    case TYPE_TAG.BIGINT:
      return "int";
    case TYPE_TAG.FLOAT:
      return "float";
    case TYPE_TAG.COMPLEX:
      return "complex";
    case TYPE_TAG.BOOL:
      return "bool";
    case TYPE_TAG.STRING:
      return "str";
    case TYPE_TAG.NONE:
      return "NoneType";
    case TYPE_TAG.LIST:
      return "list";
    case TYPE_TAG.TUPLE:
      return "tuple";
    case TYPE_TAG.CLOSURE:
      return "function";
    default:
      return "object";
  }
}

// What `compare.ext` answers for operands the operator does not take; the module raises the error.
const NOT_COMPARABLE = -1;

const COMPARISON_OPERATORS = new Map<number, string>([
  [COMPARISON_OP_TAG.EQ, "=="],
  [COMPARISON_OP_TAG.NEQ, "!="],
  [COMPARISON_OP_TAG.LT, "<"],
  [COMPARISON_OP_TAG.LTE, "<="],
  [COMPARISON_OP_TAG.GT, ">"],
  [COMPARISON_OP_TAG.GTE, ">="],
]);

// The words of the other engines.
function badOperands(op: number, xTag: number, yTag: number, chapter: number): Error {
  const [x, y] = [xTag, yTag].map(tag => friendlyTypeName(pythonTypeNameOfTag(tag), chapter));
  const operator = COMPARISON_OPERATORS.get(op);
  return new Error(`TypeError: unsupported operand type(s) for ${operator}: ${x} and ${y}`);
}

function toComplex(value: bigint | number | PyComplexNumber): PyComplexNumber {
  if (value instanceof PyComplexNumber) return value;
  return typeof value === "bigint"
    ? PyComplexNumber.fromBigInt(value)
    : PyComplexNumber.fromNumber(value);
}

export type HostRuntimeState = {
  /** How `print` shows a function, by the tag in its closure (see the builder's getFunctionLabels). */
  functionLabels?: Map<number, string>;
  /** The ints beyond an i64; created with the host imports, and kept for the life of the runtime. */
  bigints?: BigIntTable;
  output: string[];
  rawOutputs: [number, bigint][];
  wasmExports: WasmExports | null;
  /** The set_timeout timers, when the runtime has a host to run callbacks (see WasmSession). */
  timers?: WasmTimers;
  /** Draws the arguments of a draw_data call; absent where there is no data visualizer. */
  drawData?: (values: PyValue[]) => void;
  /** See CompileOptions.requestInput and flushOutput. */
  requestInput?: (prompt?: string) => Promise<string>;
  flushOutput?: (prints: string[]) => void;
};

function createInput(memory: WebAssembly.Memory, runtime: HostRuntimeState) {
  const jspi = getJspi();
  if (!runtime.requestInput || !jspi) {
    const reason = runtime.requestInput
      ? "input() requires JS Promise Integration (JSPI), which this runtime does not support"
      : "input() is not supported in this context (no input source configured)";
    return () => {
      throw new Error(`RuntimeError: ${reason}`);
    };
  }
  const requestInput = runtime.requestInput;
  return new jspi.Suspending(async (tag: number, value: bigint): Promise<[number, bigint]> => {
    const exports = runtime.wasmExports;
    if (!exports) throw new Error("WASM exports not initialised");
    const args = restList(memory, [tag, value]);
    if (args.length > 1) {
      throw new Error(`TypeError: input() takes at most 1 argument (${args.length} given)`);
    }
    let prompt: string | undefined;
    if (args.length === 1) {
      exports.log(args[0][0], args[0][1]);
      prompt = runtime.output.pop();
    }
    // CPython writes the prompt to stdout, without a newline, before it waits. Without a flush
    // hook the text stays in the buffer, to be returned with the rest of the output.
    if (runtime.flushOutput) {
      const printed = runtime.output.splice(0);
      if (prompt !== undefined) printed.push(prompt);
      runtime.flushOutput(printed);
    } else if (prompt !== undefined) {
      runtime.output.push(prompt);
    }
    const answer = await requestInput(prompt);
    return allocateWasmString(exports, memory, answer);
  });
}

export function createHostImports(
  memory: WebAssembly.Memory,
  runtime: HostRuntimeState,
  /** Boundary below which STRING payload pointers address the data segment
   * (no GC header) rather than the heap. */
  dataEnd: number,
  /** Renders a HOSTREF (imported-module value — see moduleInterop.ts) for
   * print(). Defaults cover the no-modules case, where log_hostref can
   * never actually fire but the import must still exist. */
  hostrefDisplay: (index: bigint) => string = () => "<module value>",
) {
  const capture = (value: string) => {
    runtime.output.push(value);
  };
  const bigints = (runtime.bigints ??= new BigIntTable());
  /** The lists (by the address of their elements) that `log_list` is rendering. */
  const listsBeingRendered = new Set<number>();
  const captureRaw = (tag: number, value: bigint) => {
    runtime.rawOutputs.push([tag, value]);
  };

  return {
    console: {
      log_int: (value: bigint) => capture(value.toString()),
      log_bigint: (handle: bigint) => capture(bigints.get(handle).toString()),
      log_float: (value: number) => capture(toPythonFloat(value)),
      // Same text as CSE: `(3+4j)`, or `4j` when the real part is zero.
      log_complex: (real: number, imag: number) =>
        capture(new PyComplexNumber(real, imag).toString()),
      log_bool: (value: bigint) => capture(value === 0n ? "False" : "True"),
      log_string: (offset: number, length: number) =>
        capture(
          new TextDecoder("utf8", { ignoreBOM: true }).decode(
            new Uint8Array(memory.buffer, offset, length),
          ),
        ),
      // The top bit of the tag says that the function has a starred parameter.
      log_closure: (tag: number, arity: number, envSize: number, parentEnv: number) =>
        capture(
          runtime.functionLabels?.get(tag & 0x7fff) ??
            `Closure (tag: ${tag}, arity: ${arity}, envSize: ${envSize}, parentEnv: ${parentEnv})`,
        ),
      log_none: () => capture("None"),
      // Names the type of the value, as the other engines do.
      log_not_callable: (tag: number) => {
        throw new Error(`TypeError: '${pythonTypeNameOfTag(tag)}' object is not callable`);
      },
      log_bad_operands: (op: number, xTag: number, yTag: number, chapter: number) => {
        throw badOperands(op, xTag, yTag, chapter);
      },
      log_error: (tag: number) => {
        throw new Error(Object.values(ERROR_MAP).at(tag) ?? "Unknown Error");
      },
      log_list: (pointer: number, length: number) => {
        if (!runtime.wasmExports) throw new Error("WASM exports not initialised");
        // A list that contains itself is shown as `[...]` where it recurs, as in CPython.
        if (listsBeingRendered.has(pointer)) {
          capture("[...]");
          return;
        }
        listsBeingRendered.add(pointer);
        try {
          const renderedItems: string[] = [];
          const dataView = new DataView(memory.buffer, pointer, length * 12);

          for (let i = 0; i < length; i++) {
            const itemTag = dataView.getUint32(i * 12, true);
            const itemValue = dataView.getBigUint64(i * 12 + 4, true);
            runtime.wasmExports.log(itemTag, itemValue);

            const renderedItem = runtime.output.pop();
            if (renderedItem === undefined) {
              throw new Error("List item logging did not produce a rendered value");
            }
            // Elements are shown with repr semantics (`['hi', 2]`), as in CSE, for print, str
            // and repr alike; nested lists recurse through this same function.
            renderedItems.push(itemTag === TYPE_TAG.STRING ? escape(renderedItem) : renderedItem);
          }

          capture(`[${renderedItems.join(", ")}]`);
        } finally {
          listsBeingRendered.delete(pointer);
        }
      },
      log_raw: (tag: number, value: bigint) => captureRaw(tag, value),
      log_hostref: (index: bigint) => capture(hostrefDisplay(index)),
    },
    io: {
      input: createInput(memory, runtime),
      // print(*args): each argument rendered as a one-argument print would, joined by spaces.
      print: (tag: number, value: bigint) => {
        const exports = runtime.wasmExports;
        if (!exports) throw new Error("WASM exports not initialised");
        const parts = restList(memory, [tag, value]).map(([argTag, argValue]) => {
          exports.log(argTag, argValue);
          return runtime.output.pop() ?? "";
        });
        runtime.output.push(parts.join(" "));
      },
    },
    equality: {
      // `==` on lists and tuples (see LIST_STRUCT_EQ_FX). Comparing elements never allocates,
      // so no list moves while this walk holds their addresses.
      lists: (xValue: bigint, yValue: bigint): number => {
        if (!runtime.wasmExports) throw new Error("WASM exports not initialised");
        const { compare } = runtime.wasmExports;
        const view = new DataView(memory.buffer);
        const slots = (list: bigint) => {
          const length = Number(list & 0xffffffffn);
          const address = Number(list >> 32n) + GC_OBJECT_HEADER_SIZE;
          return { address, length };
        };
        const slotTag = (address: number, i: number) => view.getUint32(address + i * 12, true);
        const slotValue = (address: number, i: number) =>
          view.getBigUint64(address + i * 12 + 4, true);
        type Element = [number, bigint];
        const elements = (list: bigint): Element[] => {
          const { address, length } = slots(list);
          return Array.from({ length }, (_, i) => [slotTag(address, i), slotValue(address, i)]);
        };
        const isList = (tag: number) => tag === TYPE_TAG.LIST || tag === TYPE_TAG.TUPLE;
        return structurallyEqual<Element>(
          [TYPE_TAG.LIST, xValue],
          [TYPE_TAG.LIST, yValue],
          (x, y) => {
            const [xTag, xVal] = x;
            const [yTag, yVal] = y;
            if (xVal === yVal && xTag === yTag && isList(xTag)) return true;
            if (isList(xTag) && xTag === yTag) {
              if (slots(xVal).length !== slots(yVal).length) return false;
              return {
                leftKey: xVal,
                rightKey: yVal,
                left: elements(xVal),
                right: elements(yVal),
              };
            }
            // The same float or complex number (the same bit pattern or allocation) is equal to
            // itself even when it is a nan, inside a list.
            if (
              xTag === yTag &&
              (xTag === TYPE_TAG.FLOAT || xTag === TYPE_TAG.COMPLEX) &&
              xVal === yVal
            ) {
              return true;
            }
            const [, result] = compare(xTag, xVal, yTag, yVal, COMPARISON_OP_TAG.EQ);
            return result !== 0n;
          },
        )
          ? 1
          : 0;
      },
    },
    builtin: {
      call: createBuiltinBridge(
        memory,
        () => runtime.wasmExports,
        dataEnd,
        () => runtime.timers,
        (tag, value) => {
          if (!runtime.wasmExports) throw new Error("WASM exports not initialised");
          runtime.wasmExports.log(tag, value);
          const rendered = runtime.output.pop();
          if (rendered === undefined) throw new Error("print_llist: no rendered value");
          return tag === TYPE_TAG.STRING ? escape(rendered) : rendered;
        },
        capture,
        () => runtime.drawData,
        bigints,
      ),
    },
    stringify: {
      /**
       * str()/repr(): reuses LOG_FX's own formatting the same way log_list
       * reuses it for element rendering above -- call back into the exported
       * `log`, pop the text it pushed into runtime.output, then (repr only,
       * string values only) apply Python's repr quoting via `escape` before
       * allocating the result as a real WASM string (same malloc/encode/
       * write/makeString sequence `tokenize` below uses to hand text
       * computed in JS back to WASM as a value).
       */
      to_str: (tag: number, value: bigint): [number, bigint] => {
        if (!runtime.wasmExports) throw new Error("WASM exports not initialised");
        runtime.wasmExports.log(tag, value);
        const rendered = runtime.output.pop();
        if (rendered === undefined) throw new Error("str() logging did not produce rendered text");
        return allocateWasmString(runtime.wasmExports, memory, rendered);
      },
      to_repr: (tag: number, value: bigint): [number, bigint] => {
        if (!runtime.wasmExports) throw new Error("WASM exports not initialised");
        runtime.wasmExports.log(tag, value);
        const rendered = runtime.output.pop();
        if (rendered === undefined) throw new Error("repr() logging did not produce rendered text");
        const text = tag === TYPE_TAG.STRING ? escape(rendered) : rendered;
        return allocateWasmString(runtime.wasmExports, memory, text);
      },
    },
    metacircular: {
      tokenize: (offset: number, length: number) => {
        if (!runtime.wasmExports) throw new Error("WASM exports not initialised");
        const { makePair, makeNone } = runtime.wasmExports;

        pythonLexer.reset(
          new TextDecoder("utf8", { ignoreBOM: true }).decode(
            new Uint8Array(memory.buffer, offset, length),
          ),
        );

        return Array.from(pythonLexer)
          .map(t => toAstToken(t))
          .map(({ lexeme }) => allocateWasmString(runtime.wasmExports!, memory, lexeme))
          .reduceRight((tail, [tag, value]) => makePair(tag, value, tail[0], tail[1]), makeNone());
      },

      parse: (offset: number, length: number) => {
        if (!runtime.wasmExports) throw new Error("WASM exports not initialised");

        const source = new TextDecoder("utf8", { ignoreBOM: true }).decode(
          new Uint8Array(memory.buffer, offset, length),
        );
        const ast = parse(source + "\n");

        const metacircularGenerator = new MetacircularGenerator(runtime.wasmExports, memory);
        return metacircularGenerator.visit(ast);
      },
    },
    arith: {
      /**
       * Arithmetic that the generated code leaves to the host (see runtime/operators.ts's
       * ARITHMETIC_OP_FX): `//`, `%` and `**`, and every operation on an int beyond an i64 or whose
       * result does not fit in one (`+`, `-`, `*`, `/`). The numbers are those of CSE and the other
       * engines (stdlib/py-arithmetic.ts and cse's pythonMod), so that the engines agree to the digit.
       */
      ext: (
        op: number,
        xTag: number,
        xVal: bigint,
        yTag: number,
        yVal: bigint,
      ): [number, bigint] => {
        if (!runtime.wasmExports) throw new Error("WASM exports not initialised");
        const { makeFloat, makeComplex } = runtime.wasmExports;

        const x = decodeArithOperand(memory, bigints, xTag, xVal);
        const y = decodeArithOperand(memory, bigints, yTag, yVal);

        if (x instanceof PyComplexNumber || y instanceof PyComplexNumber) {
          const cx = toComplex(x);
          const cy = toComplex(y);
          let result: PyComplexNumber;
          switch (op) {
            case ARITHMETIC_OP_TAG.ADD:
              result = cx.add(cy);
              break;
            case ARITHMETIC_OP_TAG.SUB:
              result = cx.sub(cy);
              break;
            case ARITHMETIC_OP_TAG.MUL:
              result = cx.mul(cy);
              break;
            case ARITHMETIC_OP_TAG.DIV:
              if (cy.real === 0 && cy.imag === 0) throw new Error(ERROR_MAP.ZERO_DIVISION);
              result = cx.divBy(cy);
              break;
            case ARITHMETIC_OP_TAG.POW:
              result = cx.pow(cy);
              break;
            default:
              throw new Error(ERROR_MAP.ARITH_OP_UNKNOWN_TYPE);
          }
          return makeComplex(result.real, result.imag);
        }

        try {
          if (typeof x === "number" || typeof y === "number") {
            const xf = toFloat(x);
            const yf = toFloat(y);
            switch (op) {
              case ARITHMETIC_OP_TAG.ADD:
                return makeFloat(xf + yf);
              case ARITHMETIC_OP_TAG.SUB:
                return makeFloat(xf - yf);
              case ARITHMETIC_OP_TAG.MUL:
                return makeFloat(xf * yf);
              case ARITHMETIC_OP_TAG.DIV:
                if (yf === 0) throw new Error(ERROR_MAP.ZERO_DIVISION);
                return makeFloat(xf / yf);
              case ARITHMETIC_OP_TAG.FLOORDIV:
                return makeFloat(floorDivideFloats(xf, yf));
              case ARITHMETIC_OP_TAG.MOD:
                return makeFloat(moduloFloats(xf, yf));
              case ARITHMETIC_OP_TAG.POW:
                return makeFloat(powerFloats(xf, yf));
              default:
                throw new Error(ERROR_MAP.ARITH_OP_UNKNOWN_TYPE);
            }
          }

          switch (op) {
            case ARITHMETIC_OP_TAG.ADD:
              return bigints.encode(x + y);
            case ARITHMETIC_OP_TAG.SUB:
              return bigints.encode(x - y);
            case ARITHMETIC_OP_TAG.MUL:
              return bigints.encode(x * y);
            case ARITHMETIC_OP_TAG.DIV:
              return makeFloat(trueDivideInts(x, y));
            case ARITHMETIC_OP_TAG.FLOORDIV:
              if (y === 0n) throw new Error(ERROR_MAP.ZERO_DIVISION);
              return bigints.encode((x - pythonMod(x, y)) / y);
            case ARITHMETIC_OP_TAG.MOD:
              if (y === 0n) throw new Error(ERROR_MAP.ZERO_DIVISION);
              return bigints.encode(pythonMod(x, y));
            case ARITHMETIC_OP_TAG.POW:
              if (y < 0n) return makeFloat(powerIntNegative(x, y));
              return bigints.encode(x ** y);
            default:
              throw new Error(ERROR_MAP.ARITH_OP_UNKNOWN_TYPE);
          }
        } catch (error) {
          if (error instanceof PyArithError) throw new Error(`${error.kind}: ${error.message}`);
          throw error;
        }
      },
    },
    compare: {
      /**
       * `==`, `!=`, `<`, `<=`, `>`, `>=` for a number whose comparison the generated code does not
       * do itself: an int beyond an i64, or an int and a float that a float cannot tell apart. Exact,
       * as CSE's numericCompare is (`2**53 + 1 > 2.0**53` is `True`).
       */
      ext: (op: number, xTag: number, xVal: bigint, yTag: number, yVal: bigint): number => {
        const number = (
          tag: number,
          val: bigint,
        ): bigint | number | PyComplexNumber | undefined => {
          switch (tag) {
            case TYPE_TAG.INT:
              return val;
            case TYPE_TAG.BIGINT:
              return bigints.get(val);
            case TYPE_TAG.BOOL:
              return val === 0n ? 0n : 1n;
            case TYPE_TAG.FLOAT: {
              const buf = new DataView(new ArrayBuffer(8));
              buf.setBigInt64(0, val, true);
              return buf.getFloat64(0, true);
            }
            case TYPE_TAG.COMPLEX: {
              const dv = new DataView(memory.buffer, Number(val), 16);
              return new PyComplexNumber(dv.getFloat64(0, true), dv.getFloat64(8, true));
            }
            default:
              return undefined;
          }
        };
        let x = number(xTag, xVal);
        let y = number(yTag, yVal);
        if (x instanceof PyComplexNumber || y instanceof PyComplexNumber) {
          if (x === undefined || y === undefined) {
            if (op === COMPARISON_OP_TAG.EQ) return 0;
            if (op === COMPARISON_OP_TAG.NEQ) return 1;
            return NOT_COMPARABLE;
          }
          if (op !== COMPARISON_OP_TAG.EQ && op !== COMPARISON_OP_TAG.NEQ) {
            throw new Error(ERROR_MAP.COMPLEX_COMPARISON);
          }
          const cx = toComplex(x);
          const cy = toComplex(y);
          let equal: boolean;
          if (cx.imag !== 0 || cy.imag !== 0) {
            equal = cx.real === cy.real && cx.imag === cy.imag;
          } else {
            // Real parts only: exact, so a big int equals only the float of the same value.
            x = x instanceof PyComplexNumber ? x.real : x;
            y = y instanceof PyComplexNumber ? y.real : y;
            equal = !Number.isNaN(x) && !Number.isNaN(y) && numericCompare(x, y) === 0;
          }
          return (op === COMPARISON_OP_TAG.EQ) === equal ? 1 : 0;
        }
        if (x === undefined || y === undefined) {
          if (op === COMPARISON_OP_TAG.EQ) return 0;
          if (op === COMPARISON_OP_TAG.NEQ) return 1;
          return NOT_COMPARABLE;
        }
        if (Number.isNaN(x) || Number.isNaN(y)) return op === COMPARISON_OP_TAG.NEQ ? 1 : 0;
        const order = numericCompare(x, y);
        switch (op) {
          case COMPARISON_OP_TAG.EQ:
            return order === 0 ? 1 : 0;
          case COMPARISON_OP_TAG.NEQ:
            return order !== 0 ? 1 : 0;
          case COMPARISON_OP_TAG.LT:
            return order < 0 ? 1 : 0;
          case COMPARISON_OP_TAG.LTE:
            return order <= 0 ? 1 : 0;
          case COMPARISON_OP_TAG.GT:
            return order > 0 ? 1 : 0;
          case COMPARISON_OP_TAG.GTE:
            return order >= 0 ? 1 : 0;
          default:
            throw new Error(ERROR_MAP.COMPARE_OP_UNKNOWN_TYPE);
        }
      },
    },
    bigint: {
      /** An int literal beyond an i64: its decimal digits are a string in the data segment. */
      literal: (offset: number, length: number): [number, bigint] =>
        bigints.encode(
          BigInt(
            new TextDecoder("utf8", { ignoreBOM: true }).decode(
              new Uint8Array(memory.buffer, offset, length),
            ),
          ),
        ),
    },
    js: { memory },
  };
}
