import {
  f64,
  global,
  i32,
  i64,
  local,
  memory,
  wasm,
  type WasmInstruction,
} from "@sourceacademy/wasm-util";
import { IS_TAG_GCABLE, MALLOC_FX } from "./gc";
import { LIST_REPEAT_FX } from "./list";
import {
  CHAPTER,
  DATA_END,
  ERROR_MAP,
  GC_OBJECT_HEADER_SIZE,
  TYPE_TAG,
  getErrorIndex,
} from "./metadata";
import { POP_SHADOW_STACK_FX } from "./shadowStack";
import { BOOLISE_FX } from "./stdlib";
import {
  MAKE_BOOL_FX,
  MAKE_COMPLEX_FX,
  MAKE_FLOAT_FX,
  MAKE_INT_FX,
  MAKE_STRING_FX,
} from "./values";

export const ARITHMETIC_OP_TAG = {
  ADD: 0,
  SUB: 1,
  MUL: 2,
  DIV: 3,
  FLOORDIV: 4,
  MOD: 5,
  POW: 6,
} as const;

const INT64_MIN = -9223372036854775808n;

const hostArithCall = (op: ReturnType<typeof i32.const> | ReturnType<typeof local.get>) =>
  wasm
    .call("$_host_arith_ext")
    .args(op, local.get("$x_tag"), local.get("$x_val"), local.get("$y_tag"), local.get("$y_val"));

/*
 * Returns the host's arithmetic (hostImports.ts's arith.ext) on the operands of the function that
 * calls it. A complex operand is on the shadow stack, as for the arithmetic done in this module, so
 * it is popped first; the host's own result is pushed by the host's makeComplex.
 */
const hostArithReturn = (op: ReturnType<typeof i32.const> | ReturnType<typeof local.get>) => [
  wasm
    .if(i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.COMPLEX)))
    .then(wasm.call(POP_SHADOW_STACK_FX), wasm.raw`(local.set $y_val) (local.set $y_tag)`),
  wasm
    .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.COMPLEX)))
    .then(wasm.call(POP_SHADOW_STACK_FX), wasm.raw`(local.set $x_val) (local.set $x_tag)`),
  wasm.return(hostArithCall(op)),
];

// unary operation functions
export const NEG_FX = wasm
  .func("$_py_neg")
  .params({ $x_tag: i32, $x_val: i64 })
  .results(i32, i64)
  .body(
    // -(2**63) and a big int have a result that the host makes: 0 - x
    wasm
      .if(
        i32.or(
          i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.BIGINT)),
          i32.and(
            i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.INT)),
            i64.eq(local.get("$x_val"), i64.const(INT64_MIN)),
          ),
        ),
      )
      .then(
        wasm.return(
          wasm
            .call("$_host_arith_ext")
            .args(
              i32.const(ARITHMETIC_OP_TAG.SUB),
              i32.const(TYPE_TAG.INT),
              i64.const(0),
              local.get("$x_tag"),
              local.get("$x_val"),
            ),
        ),
      ),

    wasm
      .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.INT)))
      .then(
        wasm.return(
          wasm
            .call(MAKE_INT_FX)
            .args(i64.add(i64.xor(local.get("$x_val"), i64.const(-1)), i64.const(1))),
        ),
      ),

    wasm
      .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.FLOAT)))
      .then(
        wasm.return(
          wasm.call(MAKE_FLOAT_FX).args(f64.neg(f64.reinterpret_i64(local.get("$x_val")))),
        ),
      ),

    wasm
      .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.COMPLEX)))
      .then(
        wasm.return(
          wasm.call(POP_SHADOW_STACK_FX).args(),
          wasm.raw`(local.set $x_val) (local.set $x_tag)`,
          wasm
            .call(MAKE_COMPLEX_FX)
            .args(
              f64.neg(f64.load(i32.wrap_i64(local.get("$x_val")))),
              f64.neg(f64.load(i32.add(i32.wrap_i64(local.get("$x_val")), i32.const(8)))),
            ),
        ),
      ),

    wasm.call("$_log_error").args(i32.const(getErrorIndex(ERROR_MAP.NEG_NOT_SUPPORT))),
    wasm.unreachable(),
  );

/**
 * Raises ZeroDivisionError from inside generated wasm: log the error by its static index, then trap.
 * Used by true division (`/`), the only arithmetic operator not delegated to the host helper
 * `arith.ext`, which does the equivalent check for `//`, `%` and `**` (see hostImports.ts).
 */
const raiseZeroDivision = (): WasmInstruction[] => [
  wasm.call("$_log_error").args(i32.const(getErrorIndex(ERROR_MAP.ZERO_DIVISION))),
  wasm.unreachable(),
];

// binary operation function
export const ARITHMETIC_OP_FX = wasm
  .func("$_py_arith_op")
  .params({ $x_tag: i32, $x_val: i64, $y_tag: i32, $y_val: i64, $op: i32 })
  .results(i32, i64)
  .locals({ $a: f64, $b: f64, $c: f64, $d: f64, $denom: f64, $str_ptr: i32, $r: i64 })
  .body(
    // if adding, check if both are strings
    wasm
      .if(
        i32.and(
          i32.eq(local.get("$op"), i32.const(ARITHMETIC_OP_TAG.ADD)),
          i32.and(
            i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.STRING)),
            i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.STRING)),
          ),
        ),
      )
      .then(
        local.set(
          "$str_ptr",
          wasm
            .call(MALLOC_FX)
            .args(
              i32.add(
                i32.add(i32.wrap_i64(local.get("$x_val")), i32.wrap_i64(local.get("$y_val"))),
                i32.const(GC_OBJECT_HEADER_SIZE),
              ),
            ),
        ),

        wasm.call(POP_SHADOW_STACK_FX),
        wasm.raw`(local.set $y_val) (local.set $y_tag)`,
        wasm.call(POP_SHADOW_STACK_FX),
        wasm.raw`(local.set $x_val) (local.set $x_tag)`,

        i64.store(local.get("$str_ptr"), i64.const(0)),
        memory.copy(
          i32.add(local.get("$str_ptr"), i32.const(GC_OBJECT_HEADER_SIZE)),
          i32.add(
            i32.wrap_i64(i64.shr_u(local.get("$x_val"), i64.const(32))),
            wasm.select(
              i32.const(0),
              i32.const(GC_OBJECT_HEADER_SIZE),
              i32.lt_u(
                i32.wrap_i64(i64.shr_u(local.get("$x_val"), i64.const(32))),
                global.get(DATA_END),
              ),
            ),
          ),
          i32.wrap_i64(local.get("$x_val")),
        ),
        memory.copy(
          i32.add(
            i32.add(local.get("$str_ptr"), i32.const(GC_OBJECT_HEADER_SIZE)),
            i32.wrap_i64(local.get("$x_val")),
          ),
          i32.add(
            i32.wrap_i64(i64.shr_u(local.get("$y_val"), i64.const(32))),
            wasm.select(
              i32.const(0),
              i32.const(GC_OBJECT_HEADER_SIZE),
              i32.lt_u(
                i32.wrap_i64(i64.shr_u(local.get("$y_val"), i64.const(32))),
                global.get(DATA_END),
              ),
            ),
          ),
          i32.wrap_i64(local.get("$y_val")),
        ),

        wasm.return(
          wasm
            .call(MAKE_STRING_FX)
            .args(
              local.get("$str_ptr"),
              i32.add(i32.wrap_i64(local.get("$x_val")), i32.wrap_i64(local.get("$y_val"))),
            ),
        ),
      ),

    // bool is never a valid arithmetic operand, at every chapter (see
    // docs/specs/python_typing_front.tex: NUMERIC excludes bool; mirrors
    // CSE's evaluateBinaryExpression, which never coerces bool for +,-,*,/,
    // //,%,** -- only for ordering comparisons, and only at §3/§4).
    wasm
      .if(
        i32.or(
          i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.BOOL)),
          i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.BOOL)),
        ),
      )
      .then(
        wasm
          .call("$_log_error")
          .args(i32.const(getErrorIndex(ERROR_MAP.BOOL_OPERAND_NOT_SUPPORTED))),
        wasm.unreachable(),
      ),

    // `list * int` / `int * list` (docs/specs/python_typing_middle_34.tex):
    // a generic list constructor, delegated to LIST_REPEAT_FX (which itself
    // rejects a non-int count, e.g. `list * float`/`list * list`, with
    // MULTIPLY_LIST_NOT_INT). `list * bool` is instead caught by the
    // BOOL_OPERAND_NOT_SUPPORTED check just above, since bool is rejected
    // for every arithmetic operator here, not just `*`. §3/§4 only -- at §2 a
    // LIST-tagged value is actually a cons pair (see GET_LIST_ELEMENT_FX's
    // "allow tuples to be accessed also" comment), which has no `*` row at
    // any chapter (docs/specs/python_typing_middle_34.tex vs _middle_12.tex).
    wasm
      .if(
        i32.and(
          i32.ge_s(global.get(CHAPTER), i32.const(3)),
          i32.and(
            i32.eq(local.get("$op"), i32.const(ARITHMETIC_OP_TAG.MUL)),
            i32.or(
              i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.LIST)),
              i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.LIST)),
            ),
          ),
        ),
      )
      .then(
        wasm
          .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.LIST)))
          .then(
            wasm.return(
              wasm
                .call(LIST_REPEAT_FX)
                .args(
                  local.get("$x_tag"),
                  local.get("$x_val"),
                  local.get("$y_tag"),
                  local.get("$y_val"),
                ),
            ),
          )
          .else(
            wasm.return(
              wasm
                .call(LIST_REPEAT_FX)
                .args(
                  local.get("$y_tag"),
                  local.get("$y_val"),
                  local.get("$x_tag"),
                  local.get("$x_val"),
                ),
            ),
          ),
      ),

    // //, %, ** are delegated to a host import that mirrors CSE's exact
    // numeric branches (see hostImports.ts's arith_ext): int floor-div/mod
    // need Python's floor-toward-negative-infinity semantics (not i64's
    // truncating div_s/rem_s), and ** needs arbitrary-precision bigint
    // exponentiation plus PyComplexNumber's general complex-power formula
    // (log/exp/atan2/cos/sin -- transcendental functions with no native WASM
    // instruction) -- reusing CSE's own implementations guarantees bit-for-bit
    // parity instead of a second, independently-derived formula that could
    // drift from it.
    wasm
      .if(
        i32.or(
          i32.or(
            i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.BIGINT)),
            i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.BIGINT)),
          ),
          i32.or(
            i32.eq(local.get("$op"), i32.const(ARITHMETIC_OP_TAG.FLOORDIV)),
            i32.or(
              i32.eq(local.get("$op"), i32.const(ARITHMETIC_OP_TAG.MOD)),
              i32.eq(local.get("$op"), i32.const(ARITHMETIC_OP_TAG.POW)),
            ),
          ),
        ),
      )
      .then(...hostArithReturn(local.get("$op"))),

    // if both int, use int instr (except for division: use float)
    wasm
      .if(
        i32.and(
          i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.INT)),
          i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.INT)),
        ),
      )
      .then(
        ...wasm.buildBrTableBlocks(
          wasm.br_table(local.get("$op"), "$add", "$sub", "$mul", "$div"),
          // A sum or difference that wraps around (the sign of the result is not what the signs of the
          // operands allow), a product of ints that are not both below 2**31 in size, and a quotient
          // of ints that a float cannot hold exactly are left to the host, which does them exactly.
          [
            local.set("$r", i64.add(local.get("$x_val"), local.get("$y_val"))),
            wasm
              .if(
                i64.lt_s(
                  i64.and(
                    i64.xor(local.get("$x_val"), local.get("$r")),
                    i64.xor(local.get("$y_val"), local.get("$r")),
                  ),
                  i64.const(0),
                ),
              )
              .then(...hostArithReturn(i32.const(ARITHMETIC_OP_TAG.ADD))),
            wasm.return(wasm.call(MAKE_INT_FX).args(local.get("$r"))),
          ],
          [
            local.set("$r", i64.sub(local.get("$x_val"), local.get("$y_val"))),
            wasm
              .if(
                i64.lt_s(
                  i64.and(
                    i64.xor(local.get("$x_val"), local.get("$y_val")),
                    i64.xor(local.get("$x_val"), local.get("$r")),
                  ),
                  i64.const(0),
                ),
              )
              .then(...hostArithReturn(i32.const(ARITHMETIC_OP_TAG.SUB))),
            wasm.return(wasm.call(MAKE_INT_FX).args(local.get("$r"))),
          ],
          [
            wasm
              .if(
                i32.eqz(
                  i32.and(
                    i64.lt_u(
                      i64.add(local.get("$x_val"), i64.const(2147483648n)),
                      i64.const(1n << 32n),
                    ),
                    i64.lt_u(
                      i64.add(local.get("$y_val"), i64.const(2147483648n)),
                      i64.const(1n << 32n),
                    ),
                  ),
                ),
              )
              .then(...hostArithReturn(i32.const(ARITHMETIC_OP_TAG.MUL))),
            wasm.return(
              wasm.call(MAKE_INT_FX).args(i64.mul(local.get("$x_val"), local.get("$y_val"))),
            ),
          ],
          [
            wasm.if(i64.eqz(local.get("$y_val"))).then(...raiseZeroDivision()),
            wasm
              .if(
                i32.eqz(
                  i32.and(
                    i64.lt_u(
                      i64.add(local.get("$x_val"), i64.const(1n << 53n)),
                      i64.const(1n << 54n),
                    ),
                    i64.lt_u(
                      i64.add(local.get("$y_val"), i64.const(1n << 53n)),
                      i64.const(1n << 54n),
                    ),
                  ),
                ),
              )
              .then(...hostArithReturn(i32.const(ARITHMETIC_OP_TAG.DIV))),
            wasm.return(
              wasm
                .call(MAKE_FLOAT_FX)
                .args(
                  f64.div(
                    f64.convert_i64_s(local.get("$x_val")),
                    f64.convert_i64_s(local.get("$y_val")),
                  ),
                ),
            ),
          ],
        ),
      ),

    // else, if either's int, convert to float and set float locals
    wasm
      .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.INT)))
      .then(
        local.set("$a", f64.convert_i64_s(local.get("$x_val"))),
        local.set("$x_tag", i32.const(TYPE_TAG.FLOAT)),
      )
      .else(local.set("$a", f64.reinterpret_i64(local.get("$x_val")))),

    wasm
      .if(i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.INT)))
      .then(
        local.set("$c", f64.convert_i64_s(local.get("$y_val"))),
        local.set("$y_tag", i32.const(TYPE_TAG.FLOAT)),
      )
      .else(local.set("$c", f64.reinterpret_i64(local.get("$y_val")))),

    // if both float, use float instr
    wasm
      .if(
        i32.and(
          i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.FLOAT)),
          i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.FLOAT)),
        ),
      )
      .then(
        ...wasm.buildBrTableBlocks(
          wasm.br_table(local.get("$op"), "$add", "$sub", "$mul", "$div"),
          wasm.return(wasm.call(MAKE_FLOAT_FX).args(f64.add(local.get("$a"), local.get("$c")))),
          wasm.return(wasm.call(MAKE_FLOAT_FX).args(f64.sub(local.get("$a"), local.get("$c")))),
          wasm.return(wasm.call(MAKE_FLOAT_FX).args(f64.mul(local.get("$a"), local.get("$c")))),
          [
            wasm.if(f64.eq(local.get("$c"), f64.const(0))).then(...raiseZeroDivision()),
            wasm.return(wasm.call(MAKE_FLOAT_FX).args(f64.div(local.get("$a"), local.get("$c")))),
          ],
        ),
      ),

    // else, if either's float, convert to complex.
    // elseif complex: load from mem, set locals (default 0).
    // else: unreachable
    wasm
      .if(i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.FLOAT)))
      .then(local.set("$y_tag", i32.const(TYPE_TAG.COMPLEX)))
      .else(
        wasm
          .if(i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.COMPLEX)))
          .then(
            wasm.call(POP_SHADOW_STACK_FX),
            wasm.raw`(local.set $y_val) (local.set $y_tag)`,

            local.set("$c", f64.load(i32.wrap_i64(local.get("$y_val")))),
            local.set("$d", f64.load(i32.add(i32.wrap_i64(local.get("$y_val")), i32.const(8)))),
          )
          .else(
            wasm
              .call("$_log_error")
              .args(i32.const(getErrorIndex(ERROR_MAP.ARITH_OP_UNKNOWN_TYPE))),
            wasm.unreachable(),
          ),
      ),
    wasm
      .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.FLOAT)))
      .then(local.set("$x_tag", i32.const(TYPE_TAG.COMPLEX)))
      .else(
        wasm
          .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.COMPLEX)))
          .then(
            wasm.call(POP_SHADOW_STACK_FX),
            wasm.raw`(local.set $x_val) (local.set $x_tag)`,

            local.set("$a", f64.load(i32.wrap_i64(local.get("$x_val")))),
            local.set("$b", f64.load(i32.add(i32.wrap_i64(local.get("$x_val")), i32.const(8)))),
          )
          .else(
            wasm
              .call("$_log_error")
              .args(i32.const(getErrorIndex(ERROR_MAP.ARITH_OP_UNKNOWN_TYPE))),
            wasm.unreachable(),
          ),
      ),

    // perform complex operations
    ...wasm.buildBrTableBlocks(
      wasm.br_table(local.get("$op"), "$add", "$sub", "$mul", "$div"),
      wasm.return(
        wasm
          .call(MAKE_COMPLEX_FX)
          .args(
            f64.add(local.get("$a"), local.get("$c")),
            f64.add(local.get("$b"), local.get("$d")),
          ),
      ),
      wasm.return(
        wasm
          .call(MAKE_COMPLEX_FX)
          .args(
            f64.sub(local.get("$a"), local.get("$c")),
            f64.sub(local.get("$b"), local.get("$d")),
          ),
      ),
      // (a+bi)*(c+di) = (ac-bd) + (ad+bc)i
      wasm.return(
        wasm
          .call(MAKE_COMPLEX_FX)
          .args(
            f64.sub(
              f64.mul(local.get("$a"), local.get("$c")),
              f64.mul(local.get("$b"), local.get("$d")),
            ),
            f64.add(
              f64.mul(local.get("$b"), local.get("$c")),
              f64.mul(local.get("$a"), local.get("$d")),
            ),
          ),
      ),
      // (a+bi)/(c+di) = (ac+bd)/(c^2+d^2) + (bc-ad)/(c^2+d^2)i
      [
        // test the components, not the denominator: c*c + d*d underflows to 0 for tiny nonzero c, d
        wasm
          .if(i32.and(f64.eq(local.get("$c"), f64.const(0)), f64.eq(local.get("$d"), f64.const(0))))
          .then(...raiseZeroDivision()),
        local.set(
          "$denom",
          f64.add(
            f64.mul(local.get("$c"), local.get("$c")),
            f64.mul(local.get("$d"), local.get("$d")),
          ),
        ),
        wasm.return(
          wasm
            .call(MAKE_COMPLEX_FX)
            .args(
              f64.div(
                f64.add(
                  f64.mul(local.get("$a"), local.get("$c")),
                  f64.mul(local.get("$b"), local.get("$d")),
                ),
                local.get("$denom"),
              ),
              f64.div(
                f64.sub(
                  f64.mul(local.get("$b"), local.get("$c")),
                  f64.mul(local.get("$a"), local.get("$d")),
                ),
                local.get("$denom"),
              ),
            ),
        ),
      ],
    ),

    wasm.unreachable(),
  );

export const COMPARISON_OP_TAG = {
  EQ: 0,
  NEQ: 1,
  LT: 2,
  LTE: 3,
  GT: 4,
  GTE: 5,
  IS: 6,
  ISNOT: 7,
} as const;

// comparison function
export const STRING_COMPARE_FX = wasm
  .func("$_py_string_cmp")
  .params({ $x_ptr: i32, $x_len: i32, $y_ptr: i32, $y_len: i32 })
  .results(i32)
  .locals({ $i: i32, $min_len: i32, $x_char: i32, $y_char: i32, $result: i32 })
  .body(
    local.set(
      "$min_len",
      wasm.select(
        local.get("$x_len"),
        local.get("$y_len"),
        i32.lt_s(local.get("$x_len"), local.get("$y_len")),
      ),
    ),

    wasm.loop("$loop").body(
      wasm.if(i32.lt_s(local.get("$i"), local.get("$min_len"))).then(
        local.set("$x_char", i32.load8_u(i32.add(local.get("$x_ptr"), local.get("$i")))),
        local.set("$y_char", i32.load8_u(i32.add(local.get("$y_ptr"), local.get("$i")))),

        wasm
          .if(local.tee("$result", i32.sub(local.get("$x_char"), local.get("$y_char"))))
          .then(wasm.return(local.get("$result"))),

        local.set("$i", i32.add(local.get("$i"), i32.const(1))),

        wasm.br("$loop"),
      ),
    ),

    wasm.return(i32.sub(local.get("$x_len"), local.get("$y_len"))),
  );

const BAD_OPERANDS = [
  local.get("$op"),
  local.get("$x_type"),
  local.get("$y_type"),
  global.get(CHAPTER),
] as const;

/**
 * `is`/`is not` (COMPARISON_OP_TAG.IS/ISNOT): identity, not structural equality.
 * Mirrors CSE's pyIdentical (see engines/cse/operators.ts): different tags are
 * never identical; same-tag values compare by their underlying value for
 * every scalar type (no int/bool cross-coercion, unlike `==`), by pointer for
 * lists/tuples, and None is always identical to None. Closures compare by
 * their packed (tag,arity,env_size,parent_env) representation, which is an
 * approximation of CPython's per-object identity: two separately evaluated
 * closures with identical arity/captured-environment happen to compare equal
 * here, unlike CSE's real per-object identity -- a known gap in the absence
 * of a distinct heap-allocated closure object to compare by pointer.
 */
function identityCheck(): WasmInstruction[] {
  return [
    wasm
      .if(i32.ne(local.get("$x_tag"), local.get("$y_tag")))
      .then(local.set("$is_result", i32.const(0)))
      .else(
        wasm
          .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.NONE)))
          .then(local.set("$is_result", i32.const(1)))
          .else(
            wasm
              .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.FLOAT)))
              .then(
                local.set(
                  "$is_result",
                  f64.eq(
                    f64.reinterpret_i64(local.get("$x_val")),
                    f64.reinterpret_i64(local.get("$y_val")),
                  ),
                ),
              )
              .else(
                wasm
                  .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.COMPLEX)))
                  .then(
                    local.set(
                      "$is_result",
                      i32.and(
                        f64.eq(
                          f64.load(i32.wrap_i64(local.get("$x_val"))),
                          f64.load(i32.wrap_i64(local.get("$y_val"))),
                        ),
                        f64.eq(
                          f64.load(i32.add(i32.wrap_i64(local.get("$x_val")), i32.const(8))),
                          f64.load(i32.add(i32.wrap_i64(local.get("$y_val")), i32.const(8))),
                        ),
                      ),
                    ),
                  )
                  .else(
                    wasm
                      .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.STRING)))
                      .then(
                        local.set(
                          "$is_result",
                          i32.eqz(
                            wasm
                              .call(STRING_COMPARE_FX)
                              .args(
                                i32.add(
                                  i32.wrap_i64(i64.shr_u(local.get("$x_val"), i64.const(32))),
                                  wasm.select(
                                    i32.const(0),
                                    i32.const(GC_OBJECT_HEADER_SIZE),
                                    i32.lt_u(
                                      i32.wrap_i64(i64.shr_u(local.get("$x_val"), i64.const(32))),
                                      global.get(DATA_END),
                                    ),
                                  ),
                                ),
                                i32.wrap_i64(local.get("$x_val")),
                                i32.add(
                                  i32.wrap_i64(i64.shr_u(local.get("$y_val"), i64.const(32))),
                                  wasm.select(
                                    i32.const(0),
                                    i32.const(GC_OBJECT_HEADER_SIZE),
                                    i32.lt_u(
                                      i32.wrap_i64(i64.shr_u(local.get("$y_val"), i64.const(32))),
                                      global.get(DATA_END),
                                    ),
                                  ),
                                ),
                                i32.wrap_i64(local.get("$y_val")),
                              ),
                          ),
                        ),
                      )
                      // Ints, bools, lists/tuples and closures: identity is raw
                      // (tag already matched) value equality -- lists/tuples by
                      // pointer (no recursive structural comparison, unlike ==),
                      // closures by their packed representation (see doc comment).
                      .else(
                        local.set("$is_result", i64.eq(local.get("$x_val"), local.get("$y_val"))),
                      ),
                  ),
              ),
          ),
      ),
    wasm.return(
      wasm
        .call(MAKE_BOOL_FX)
        .args(
          wasm.select(
            i32.eqz(local.get("$is_result")),
            local.get("$is_result"),
            i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.ISNOT)),
          ),
        ),
    ),
  ];
}

export const COMPARISON_OP_FX = wasm
  .func("$_py_compare_op")
  .params({ $x_tag: i32, $x_val: i64, $y_tag: i32, $y_val: i64, $op: i32 })
  .results(i32, i64)
  .locals({
    $a: f64,
    $b: f64,
    $c: f64,
    $d: f64,
    $is_result: i32,
    $eq_result: i32,
    $x_type: i32,
    $y_type: i32,
  })
  .body(
    wasm
      .if(wasm.call(IS_TAG_GCABLE).args(local.get("$y_tag")))
      .then(wasm.call(POP_SHADOW_STACK_FX), wasm.raw`(local.set $y_val) (local.set $y_tag)`),

    wasm
      .if(wasm.call(IS_TAG_GCABLE).args(local.get("$x_tag")))
      .then(wasm.call(POP_SHADOW_STACK_FX), wasm.raw`(local.set $x_val) (local.set $x_tag)`),

    // The tags as the program gave them: converting numbers below overwrites $x_tag and $y_tag.
    local.set("$x_type", local.get("$x_tag")),
    local.set("$y_type", local.get("$y_tag")),

    wasm
      .if(
        i32.or(
          i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.IS)),
          i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.ISNOT)),
        ),
      )
      .then(...identityCheck()),

    // Python §1/§2 restrictions the runtime alone can enforce (chapter-gated
    // static validators can't see values flowing through variables): `==`/`!=`
    // exclude bool and closures entirely (docs/specs/python_typing_middle_12.tex
    // -- mirrors CSE's excludedFromChapter12Equality), and ordering comparisons
    // exclude bool (bool only participates in ordering, as the int it is, from
    // §3/§4 -- mirrors CSE's isOrderable/asIntIfBool gating on variant >= 3).
    wasm
      .if(i32.lt_s(global.get(CHAPTER), i32.const(3)))
      .then(
        wasm
          .if(
            i32.or(
              i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.EQ)),
              i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.NEQ)),
            ),
          )
          .then(
            wasm
              .if(
                i32.or(
                  i32.or(
                    i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.BOOL)),
                    i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.CLOSURE)),
                  ),
                  i32.or(
                    i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.BOOL)),
                    i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.CLOSURE)),
                  ),
                ),
              )
              .then(wasm.call("$_log_bad_operands").args(...BAD_OPERANDS), wasm.unreachable()),
          ),
        wasm
          .if(
            i32.or(
              i32.or(
                i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.LT)),
                i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.LTE)),
              ),
              i32.or(
                i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.GT)),
                i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.GTE)),
              ),
            ),
          )
          .then(
            wasm
              .if(
                i32.or(
                  i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.BOOL)),
                  i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.BOOL)),
                ),
              )
              .then(wasm.call("$_log_bad_operands").args(...BAD_OPERANDS), wasm.unreachable()),
          ),
      ),

    // if both are strings
    wasm
      .if(
        i32.and(
          i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.STRING)),
          i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.STRING)),
        ),
      )
      .then(
        local.set(
          "$x_tag",
          wasm
            .call(STRING_COMPARE_FX)
            .args(
              i32.add(
                i32.wrap_i64(i64.shr_u(local.get("$x_val"), i64.const(32))),
                wasm.select(
                  i32.const(0),
                  i32.const(GC_OBJECT_HEADER_SIZE),
                  i32.lt_u(
                    i32.wrap_i64(i64.shr_u(local.get("$x_val"), i64.const(32))),
                    global.get(DATA_END),
                  ),
                ),
              ),
              i32.wrap_i64(local.get("$x_val")),
              i32.add(
                i32.wrap_i64(i64.shr_u(local.get("$y_val"), i64.const(32))),
                wasm.select(
                  i32.const(0),
                  i32.const(GC_OBJECT_HEADER_SIZE),
                  i32.lt_u(
                    i32.wrap_i64(i64.shr_u(local.get("$y_val"), i64.const(32))),
                    global.get(DATA_END),
                  ),
                ),
              ),
              i32.wrap_i64(local.get("$y_val")),
            ),
        ),

        ...wasm.buildBrTableBlocks(
          wasm.br_table(local.get("$op"), "$eq", "$neq", "$lt", "$lte", "$gt", "$gte"),
          wasm.return(wasm.call(MAKE_BOOL_FX).args(i32.eqz(local.get("$x_tag")))),
          wasm.return(wasm.call(MAKE_BOOL_FX).args(i32.ne(local.get("$x_tag"), i32.const(0)))),
          wasm.return(wasm.call(MAKE_BOOL_FX).args(i32.lt_s(local.get("$x_tag"), i32.const(0)))),
          wasm.return(wasm.call(MAKE_BOOL_FX).args(i32.le_s(local.get("$x_tag"), i32.const(0)))),
          wasm.return(wasm.call(MAKE_BOOL_FX).args(i32.gt_s(local.get("$x_tag"), i32.const(0)))),
          wasm.return(wasm.call(MAKE_BOOL_FX).args(i32.ge_s(local.get("$x_tag"), i32.const(0)))),
        ),
      ),

    // if either are bool, convert to int
    wasm
      .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.BOOL)))
      .then(local.set("$x_tag", i32.const(TYPE_TAG.INT))),
    wasm
      .if(i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.BOOL)))
      .then(local.set("$y_tag", i32.const(TYPE_TAG.INT))),

    // A big int, and an int beyond 2**53 in size against a float (which cannot tell it from its
    // neighbours), are compared by the host, exactly.
    wasm
      .if(
        i32.or(
          i32.or(
            i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.BIGINT)),
            i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.BIGINT)),
          ),
          i32.or(
            i32.and(
              i32.and(
                i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.INT)),
                i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.FLOAT)),
              ),
              i64.ge_u(i64.add(local.get("$x_val"), i64.const(1n << 53n)), i64.const(1n << 54n)),
            ),
            i32.and(
              i32.and(
                i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.INT)),
                i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.FLOAT)),
              ),
              i64.ge_u(i64.add(local.get("$y_val"), i64.const(1n << 53n)), i64.const(1n << 54n)),
            ),
          ),
        ),
      )
      .then(
        local.set(
          "$eq_result",
          wasm
            .call("$_host_compare_ext")
            .args(
              local.get("$op"),
              local.get("$x_tag"),
              local.get("$x_val"),
              local.get("$y_tag"),
              local.get("$y_val"),
            ),
        ),
        wasm
          .if(i32.lt_s(local.get("$eq_result"), i32.const(0)))
          .then(wasm.call("$_log_bad_operands").args(...BAD_OPERANDS), wasm.unreachable()),
        wasm.return(wasm.call(MAKE_BOOL_FX).args(local.get("$eq_result"))),
      ),

    // if both int, use int comparison
    wasm
      .if(
        i32.and(
          i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.INT)),
          i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.INT)),
        ),
      )
      .then(
        ...wasm.buildBrTableBlocks(
          wasm.br_table(local.get("$op"), "$eq", "$neq", "$lt", "$lte", "$gt", "$gte"),
          wasm.return(
            wasm.call(MAKE_BOOL_FX).args(i64.eq(local.get("$x_val"), local.get("$y_val"))),
          ),
          wasm.return(
            wasm.call(MAKE_BOOL_FX).args(i64.ne(local.get("$x_val"), local.get("$y_val"))),
          ),
          wasm.return(
            wasm.call(MAKE_BOOL_FX).args(i64.lt_s(local.get("$x_val"), local.get("$y_val"))),
          ),
          wasm.return(
            wasm.call(MAKE_BOOL_FX).args(i64.le_s(local.get("$x_val"), local.get("$y_val"))),
          ),
          wasm.return(
            wasm.call(MAKE_BOOL_FX).args(i64.gt_s(local.get("$x_val"), local.get("$y_val"))),
          ),
          wasm.return(
            wasm.call(MAKE_BOOL_FX).args(i64.ge_s(local.get("$x_val"), local.get("$y_val"))),
          ),
        ),
      ),

    // else, if either are int, convert to float and set float locals
    wasm
      .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.INT)))
      .then(
        local.set("$a", f64.convert_i64_s(local.get("$x_val"))),
        local.set("$x_tag", i32.const(TYPE_TAG.FLOAT)),
      )
      .else(local.set("$a", f64.reinterpret_i64(local.get("$x_val")))),
    wasm
      .if(i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.INT)))
      .then(
        local.set("$c", f64.convert_i64_s(local.get("$y_val"))),
        local.set("$y_tag", i32.const(TYPE_TAG.FLOAT)),
      )
      .else(local.set("$c", f64.reinterpret_i64(local.get("$y_val")))),

    // if both float, use float comparison
    wasm
      .if(
        i32.and(
          i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.FLOAT)),
          i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.FLOAT)),
        ),
      )
      .then(
        ...wasm.buildBrTableBlocks(
          wasm.br_table(local.get("$op"), "$eq", "$neq", "$lt", "$lte", "$gt", "$gte"),
          wasm.return(wasm.call(MAKE_BOOL_FX).args(f64.eq(local.get("$a"), local.get("$c")))),
          wasm.return(wasm.call(MAKE_BOOL_FX).args(f64.ne(local.get("$a"), local.get("$c")))),
          wasm.return(wasm.call(MAKE_BOOL_FX).args(f64.lt(local.get("$a"), local.get("$c")))),
          wasm.return(wasm.call(MAKE_BOOL_FX).args(f64.le(local.get("$a"), local.get("$c")))),
          wasm.return(wasm.call(MAKE_BOOL_FX).args(f64.gt(local.get("$a"), local.get("$c")))),
          wasm.return(wasm.call(MAKE_BOOL_FX).args(f64.ge(local.get("$a"), local.get("$c")))),
        ),
      ),

    // else, if either are complex, load complex from memory and set float locals (default 0)
    wasm
      .if(i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.FLOAT)))
      .then(local.set("$x_tag", i32.const(TYPE_TAG.COMPLEX)))
      .else(
        local.set("$a", f64.load(i32.wrap_i64(local.get("$x_val")))),
        local.set("$b", f64.load(i32.add(i32.wrap_i64(local.get("$x_val")), i32.const(8)))),
      ),
    wasm
      .if(i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.FLOAT)))
      .then(local.set("$y_tag", i32.const(TYPE_TAG.COMPLEX)))
      .else(
        local.set("$c", f64.load(i32.wrap_i64(local.get("$y_val")))),
        local.set("$d", f64.load(i32.add(i32.wrap_i64(local.get("$y_val")), i32.const(8)))),
      ),

    // if both complex, compare real and imaginary parts. only ==, !=
    wasm
      .if(
        i32.and(
          i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.COMPLEX)),
          i32.eq(local.get("$y_tag"), i32.const(TYPE_TAG.COMPLEX)),
        ),
      )
      .then(
        wasm
          .if(i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.EQ)))
          .then(
            wasm.return(
              wasm
                .call(MAKE_BOOL_FX)
                .args(
                  i32.and(
                    f64.eq(local.get("$a"), local.get("$c")),
                    f64.eq(local.get("$b"), local.get("$d")),
                  ),
                ),
            ),
          )
          .else(
            wasm
              .if(i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.NEQ)))
              .then(
                wasm.return(
                  wasm
                    .call(MAKE_BOOL_FX)
                    .args(
                      i32.or(
                        f64.ne(local.get("$a"), local.get("$c")),
                        f64.ne(local.get("$b"), local.get("$d")),
                      ),
                    ),
                ),
              )
              .else(
                wasm
                  .call("$_log_error")
                  .args(i32.const(getErrorIndex(ERROR_MAP.COMPLEX_COMPARISON))),
                wasm.unreachable(),
              ),
          ),
      ),

    // Remaining types reaching here (None, list/tuple, closures) only support
    // `==`/`!=` -- never ordering. Mismatched tags are simply unequal, as in
    // Python (structuralEquals: "if two types are different, they are not
    // equal"); same-tag list/tuple values compare structurally, recursively,
    // element-by-element (see LIST_STRUCT_EQ_FX); every other same-tag value
    // reaching here (None, closures) compares by its raw representation --
    // None always to itself, closures by their packed representation (the
    // same approximation of object identity `is` uses above).
    wasm
      .if(
        i32.or(
          i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.EQ)),
          i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.NEQ)),
        ),
      )
      .then(
        wasm
          .if(i32.ne(local.get("$x_tag"), local.get("$y_tag")))
          .then(local.set("$eq_result", i32.const(0)))
          .else(
            wasm
              .if(
                i32.or(
                  i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.LIST)),
                  i32.eq(local.get("$x_tag"), i32.const(TYPE_TAG.TUPLE)),
                ),
              )
              .then(
                local.set(
                  "$eq_result",
                  wasm.call("$_list_struct_eq").args(local.get("$x_val"), local.get("$y_val")),
                ),
              )
              .else(local.set("$eq_result", i64.eq(local.get("$x_val"), local.get("$y_val")))),
          ),
        wasm.return(
          wasm
            .call(MAKE_BOOL_FX)
            .args(
              wasm.select(
                i32.eqz(local.get("$eq_result")),
                local.get("$eq_result"),
                i32.eq(local.get("$op"), i32.const(COMPARISON_OP_TAG.NEQ)),
              ),
            ),
        ),
      ),

    // other operators (ordering) on None/list/tuple/closure: unreachable
    wasm.call("$_log_bad_operands").args(...BAD_OPERANDS),
    wasm.unreachable(),
  );

/**
 * Structural equality for list/tuple `==`/`!=` (see COMPARISON_OP_FX's fallback above). The
 * host walks the lists iteratively (a recursive walk would run out of shadow stack on a deeply
 * nested list, and never end on a list that contains itself), and compares every other pair of
 * elements through the exported COMPARISON_OP_FX, so that logic is not repeated.
 */
export const LIST_STRUCT_EQ_FX = wasm
  .func("$_list_struct_eq")
  .params({ $x_val: i64, $y_val: i64 })
  .results(i32)
  .body(wasm.call("$_host_list_eq").args(local.get("$x_val"), local.get("$y_val")));

/**
 * `not`'s sole operand, `and`/`or`'s *left* operand, and an `if`/`elif`
 * condition or conditional-expression (ternary) predicate must all be an
 * actual bool -- see docs/specs/python_typing_back.tex (`and`/`or`/`not` are
 * typed `bool, any -> any` / `bool -> bool`, only the right operand of
 * `and`/`or` is `any`) and the spec docs' "Following if and elif, Python §x
 * only allows boolean expressions." Passes the (tag,val) pair through
 * unchanged so callers can use this as a transparent wrapper around the
 * operand/condition expression, matching CSE's evaluateUnaryExpression /
 * BOOL_OP / BRANCH instruction handlers, which reject a non-bool value here
 * outright (not a truthiness shortcut like BOOLISE_FX, which is for
 * contexts -- `while`'s condition (py-slang#437 leaves this one as-is,
 * deliberately out of scope), and/or's *right* operand's short-circuit test
 * -- that spec any x truthy).
 */
export const CHECK_BOOL_FX = wasm
  .func("$_check_bool")
  .params({ $tag: i32, $val: i64 })
  .results(i32, i64)
  .body(
    wasm
      .if(i32.ne(local.get("$tag"), i32.const(TYPE_TAG.BOOL)))
      .then(
        wasm.call("$_log_error").args(i32.const(getErrorIndex(ERROR_MAP.EXPECTED_BOOL_OPERAND))),
        wasm.unreachable(),
      ),
    local.get("$tag"),
    local.get("$val"),
  );

export const BOOL_NOT_FX = wasm
  .func("$_bool_not")
  .params({ $tag: i32, $val: i64 })
  .results(i32, i64)
  .body(
    i32.const(TYPE_TAG.BOOL),
    i64.extend_i32_u(i64.eqz(wasm.call(BOOLISE_FX).args(local.get("$tag"), local.get("$val")))),
  );
