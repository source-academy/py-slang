import { TYPE_TAG } from "./runtime";

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

export const fitsInt64 = (value: bigint): boolean => value >= INT64_MIN && value <= INT64_MAX;

/**
 * The ints that do not fit in an i64, which a value holds as a handle (an index into this table). A
 * value is interned, so that two equal ints have the same handle and the raw payload comparisons of
 * the runtime (`is`, equality of list elements) stay right. The table lives as long as the runtime
 * (a REPL session shares it between its chunks); the garbage collector does not reclaim entries.
 */
export class BigIntTable {
  private readonly values: bigint[] = [];
  private readonly handles = new Map<bigint, number>();

  handle(value: bigint): number {
    let handle = this.handles.get(value);
    if (handle === undefined) {
      handle = this.values.length;
      this.values.push(value);
      this.handles.set(value, handle);
    }
    return handle;
  }

  get(handle: number | bigint): bigint {
    const value = this.values[Number(handle)];
    if (value === undefined) throw new Error("SystemError: unknown big integer");
    return value;
  }

  /** An int as a (tag, payload) pair: an INT when it fits in an i64, a BIGINT otherwise. */
  encode(value: bigint): [number, bigint] {
    return fitsInt64(value) ? [TYPE_TAG.INT, value] : [TYPE_TAG.BIGINT, BigInt(this.handle(value))];
  }
}
