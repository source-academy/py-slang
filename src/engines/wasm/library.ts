import { i32, i64, wasm, WasmCall, WasmInstruction } from "@sourceacademy/wasm-util";
import { Group, GroupName } from "../../stdlib/utils";
import { BRIDGED_BUILTINS, BridgedBuiltin } from "./bridgedBuiltins";
import {
  ARITY_FX,
  BUILTIN_BRIDGE_FX,
  ERROR_MAP,
  GEN_LIST_FX,
  GET_LEX_ADDR_FX,
  GET_LIST_ELEMENT_FX,
  getErrorIndex,
  IS_BOOL_FX,
  IS_COMPLEX_FX,
  IS_FLOAT_FX,
  IS_FUNCTION_FX,
  IS_INT_FX,
  IS_LIST_FX,
  IS_NONE_FX,
  IS_PAIR_FX,
  INPUT_FX,
  IS_STRING_FX,
  LEN_FX,
  PRINT_ARGS_FX,
  PRINT_FX,
  MAKE_INT_FX,
  MAKE_LINKED_LIST_FX,
  MAKE_NONE_FX,
  MAKE_PAIR_FX,
  PARSE_FX,
  SET_LIST_ELEMENT_FX,
  TOKENIZE_FX,
  TO_REPR_FX,
  TO_STR_FX,
} from "./runtime";

type TupleOf<T, N extends number, R extends unknown[] = []> = R["length"] extends N
  ? R
  : TupleOf<T, N, [...R, T]>;

export type LibFuncType = {
  name: string;
  arity: number;
  isVoid: boolean;
  hasVarArgs: boolean;
  body: WasmInstruction[];
};

const funcHelper = <Arity extends number, HasVarArgs extends boolean = false>(
  name: string,
  arity: Arity,
  isVoid?: boolean,
  hasVarArgs?: HasVarArgs,
) => ({
  body: (
    mapper: (
      ...args: HasVarArgs extends true
        ? [...TupleOf<WasmCall, Arity>, WasmCall]
        : TupleOf<WasmCall, Arity>
    ) => WasmInstruction | WasmInstruction[],
  ) => {
    let body = mapper(
      ...([...Array(arity + (hasVarArgs ? 1 : 0)).keys()].map(i =>
        wasm.call(GET_LEX_ADDR_FX).args(i32.const(0), i32.const(i)),
      ) as HasVarArgs extends true
        ? [...TupleOf<WasmCall, Arity>, WasmCall]
        : TupleOf<WasmCall, Arity>),
    );

    body = Array.isArray(body) ? body : [body];
    return { name, arity, isVoid: !!isVoid, hasVarArgs: !!hasVarArgs, body };
  },
});

const miscLib: LibFuncType[] = [
  funcHelper("len", 1).body(x => wasm.call(LEN_FX).args(x)),
  funcHelper("print", 0, true, true).body(rest => wasm.call(PRINT_ARGS_FX).args(rest)),
  funcHelper("str", 1).body(x => wasm.call(TO_STR_FX).args(x)),
  funcHelper("repr", 1).body(x => wasm.call(TO_REPR_FX).args(x)),
  funcHelper("error", 1, true).body(x => [wasm.call(PRINT_FX).args(x), wasm.unreachable()]),
  // Raised by the min/max prelude (wasmPrelude.ts) on a boolean argument.
  funcHelper("_max_bool_error", 0, true).body(() => [
    wasm.call("$_log_error").args(i32.const(getErrorIndex(ERROR_MAP.MAX_BOOL))),
    wasm.unreachable(),
  ]),
  funcHelper("_min_bool_error", 0, true).body(() => [
    wasm.call("$_log_error").args(i32.const(getErrorIndex(ERROR_MAP.MIN_BOOL))),
    wasm.unreachable(),
  ]),
  funcHelper("_gen_list", 1).body(x => wasm.call(GEN_LIST_FX).args(x)),
  funcHelper("arity", 1).body(x => wasm.call(ARITY_FX).args(x)),

  funcHelper("is_int", 1).body(x => wasm.call(IS_INT_FX).args(x)),
  funcHelper("is_float", 1).body(x => wasm.call(IS_FLOAT_FX).args(x)),
  funcHelper("is_complex", 1).body(x => wasm.call(IS_COMPLEX_FX).args(x)),
  funcHelper("is_string", 1).body(x => wasm.call(IS_STRING_FX).args(x)),
  funcHelper("is_boolean", 1).body(x => wasm.call(IS_BOOL_FX).args(x)),
  funcHelper("is_function", 1).body(x => wasm.call(IS_FUNCTION_FX).args(x)),
  funcHelper("is_none", 1).body(x => wasm.call(IS_NONE_FX).args(x)),
];

/** Builtins run host-side through the `builtin.call` import (see bridgedBuiltins.ts). */
const bridgedLib: (LibFuncType & { group: BridgedBuiltin["group"] })[] = BRIDGED_BUILTINS.map(
  ({ name, arity, variadic, group }, id) => ({
    group,
    ...funcHelper(name, arity as number, false, variadic).body((...args: WasmCall[]) => {
      // The bridge takes exactly three argument slots; unused ones are None.
      const slots = Array.from({ length: 3 }, (_, i) => args[i] ?? wasm.call(MAKE_NONE_FX));
      const call = wasm.call(BUILTIN_BRIDGE_FX).args(i32.const(id), ...slots);
      // The bridge only returns numbers and None, so draw_data returns its first argument itself.
      return name === "draw_data" ? [wasm.raw`${call} (drop) (drop)`, args[0]] : call;
    }),
  }),
);

// input() takes at most one argument; the host checks that and reads the rest list.
const inputLib = {
  group: "misc" as const,
  ...funcHelper("input", 0, false, true).body(rest => wasm.call(INPUT_FX).args(rest)),
};

const linkedListLib: LibFuncType[] = [
  funcHelper("pair", 2).body((x, y) => wasm.call(MAKE_PAIR_FX).args(x, y)),
  funcHelper("is_pair", 1).body(x => wasm.call(IS_PAIR_FX).args(x)),
  funcHelper("head", 1).body(x => [
    wasm
      .if(i32.eqz(wasm.raw`${wasm.call(IS_PAIR_FX).args(x)} (i32.wrap_i64)`))
      .then(
        wasm.call("$_log_error").args(i32.const(getErrorIndex(ERROR_MAP.HEAD_NOT_PAIR))),
        wasm.unreachable(),
      ),

    wasm.call(GET_LIST_ELEMENT_FX).args(x, wasm.call(MAKE_INT_FX).args(i64.const(0))),
  ]),
  funcHelper("tail", 1).body(x => [
    wasm
      .if(i32.eqz(wasm.raw`${wasm.call(IS_PAIR_FX).args(x)} (i32.wrap_i64)`))
      .then(
        wasm.call("$_log_error").args(i32.const(getErrorIndex(ERROR_MAP.TAIL_NOT_PAIR))),
        wasm.unreachable(),
      ),

    wasm.call(GET_LIST_ELEMENT_FX).args(x, wasm.call(MAKE_INT_FX).args(i64.const(1))),
  ]),
  funcHelper("llist", 0, false, true).body(x => wasm.call(MAKE_LINKED_LIST_FX).args(x)),
];

const pairMutatorLib: LibFuncType[] = [
  funcHelper("set_head", 2, true).body((x, y) =>
    wasm.call(SET_LIST_ELEMENT_FX).args(x, wasm.call(MAKE_INT_FX).args(i64.const(0)), y),
  ),
  funcHelper("set_tail", 2, true).body((x, y) =>
    wasm.call(SET_LIST_ELEMENT_FX).args(x, wasm.call(MAKE_INT_FX).args(i64.const(1)), y),
  ),
];

const listLib: LibFuncType[] = [funcHelper("is_list", 1).body(x => wasm.call(IS_LIST_FX).args(x))];

const mceLib: LibFuncType[] = [
  funcHelper("tokenize", 1).body(x => wasm.call(TOKENIZE_FX).args(x)),
  funcHelper("parse", 1).body(x => wasm.call(PARSE_FX).args(x)),
];

/**
 * `script` is the full program text (prelude included). The bridged builtins
 * are only compiled in when the script mentions them: the engine currently
 * breaks down once a program has about 140 functions (builtins + prelude +
 * user code), and the ~55 numeric builtins would use most of that headroom
 * for programs that never call them.
 *
 * A REPL session's later chunks (`known` = the names it already has) get only the bridged
 * builtins they mention that aren't bound yet, since the rest of the library is in the first
 * chunk's global frame already.
 */
export function makeLibraryFunctions(
  groups: Group[],
  script: string,
  known?: ReadonlySet<string>,
): LibFuncType[] {
  const mentioned = new Set(script.match(/[A-Za-z_][A-Za-z_0-9]*/g));
  const hasLinkedLists = groups.some(group => group.name === GroupName.LINKED_LISTS);
  const hasDataVisualizer = groups.some(group => group.name === GroupName.DATA_VISUALIZER);
  const bridged = [...bridgedLib, inputLib].filter(
    f =>
      mentioned.has(f.name) &&
      (f.group !== "linked-list" || hasLinkedLists) &&
      (f.group !== "data-visualizer" || hasDataVisualizer),
  );
  if (known) {
    return groups.some(group => group.name === GroupName.MISC)
      ? bridged.filter(f => !known.has(f.name))
      : [];
  }
  return [
    ...(groups.some(group => group.name === GroupName.MISC) ? [...miscLib, ...bridged] : []),
    ...(hasLinkedLists ? linkedListLib : []),
    ...(groups.some(group => group.name === GroupName.PAIRMUTATORS) ? pairMutatorLib : []),
    ...(groups.some(group => group.name === GroupName.LIST) ? listLib : []),
    ...(groups.some(group => group.name === GroupName.MCE) ? mceLib : []),
  ];
}
