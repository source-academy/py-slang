import {
  global,
  i32,
  i64,
  local,
  memory,
  wasm,
  type WasmInstruction,
  type WasmNumericFor,
} from "@sourceacademy/wasm-util";
import { IS_TAG_GCABLE, MALLOC_FX } from "./gc";
import {
  CURR_ENV,
  ENV_HEAD_SIZE,
  ERROR_MAP,
  GC_OBJECT_HEADER_SIZE,
  SHADOW_STACK_PTR,
  SHADOW_STACK_SLOT_SIZE,
  SHADOW_STACK_TAG,
  SHADOW_STACK_TOP,
  TYPE_TAG,
  getErrorIndex,
} from "./metadata";
import {
  DISCARD_SHADOW_STACK_FX,
  PEEK_SHADOW_STACK_FX,
  POP_SHADOW_STACK_FX,
  PUSH_SHADOW_STACK_FX,
  SILENT_PUSH_SHADOW_STACK_FX,
} from "./shadowStack";
import { MAKE_NONE_FX } from "./values";

// env layout:
// +0: parent env pointer (i32)
// +4: environment size in bindings (i32)
// +8: first binding (tag i32, value i64)
export const ALLOC_ENV_FX = wasm
  .func("$_alloc_env")
  .params({ $size: i32 })
  .locals({ $env: i32, $i: i32, $parent: i32 })
  .results(i32)
  .body(
    local.set(
      "$env",
      wasm
        .call(MALLOC_FX)
        .args(i32.add(i32.const(ENV_HEAD_SIZE), i32.mul(local.get("$size"), i32.const(12)))),
    ),

    // if there's a callee on the stack, we need to reload the parent from it after MALLOC.
    // if there's no callee, the parent is 0, so this doesn't change anything
    wasm
      .if(i32.lt_u(global.get(SHADOW_STACK_PTR), global.get(SHADOW_STACK_TOP)))
      .then(
        wasm
          .if(i32.eq(i32.load(global.get(SHADOW_STACK_PTR)), i32.const(TYPE_TAG.CLOSURE)))
          .then(
            local.set(
              "$parent",
              i32.wrap_i64(i64.load(i32.add(global.get(SHADOW_STACK_PTR), i32.const(4)))),
            ),
          ),
      ),

    i32.store(local.get("$env"), local.get("$parent")),
    i32.store(i32.add(local.get("$env"), i32.const(4)), local.get("$size")),

    wasm
      .loop("$loop")
      .body(
        wasm
          .if(i32.lt_u(local.get("$i"), local.get("$size")))
          .then(
            i32.store(
              i32.add(
                i32.add(local.get("$env"), i32.const(ENV_HEAD_SIZE)),
                i32.mul(local.get("$i"), i32.const(12)),
              ),
              i32.const(TYPE_TAG.UNBOUND),
            ),
            local.set("$i", i32.add(local.get("$i"), i32.const(1))),
            wasm.br("$loop"),
          ),
      ),

    local.get("$env"),
  );

export const PRE_APPLY_FX = wasm
  .func("$_pre_apply")
  .params({ $tag: i32, $val: i64, $arg_len: i32 })
  .results(i32)
  .body(
    // An imported-module function (see TYPE_TAG.HOSTREF): allocate a plain
    // env of exactly arg_len slots for the arguments (the modules.call host
    // import reads them out of it — see APPLY's hostref branch), and push
    // the callee onto the shadow stack explicitly. A closure callee is
    // already there (GET_LEX_ADDR pushes GCable values), but a hostref is
    // an immediate, so without this push APPLY's callee pop would consume
    // the wrong entry. ALLOC_ENV's parent-reload only matches a CLOSURE
    // shadow-stack entry, so the env's parent stays 0 — correct, a module
    // function has no lexical parent here.
    wasm
      .if(i32.eq(local.get("$tag"), i32.const(TYPE_TAG.HOSTREF)))
      .then(
        wasm.call(SILENT_PUSH_SHADOW_STACK_FX).args(i32.const(TYPE_TAG.HOSTREF), local.get("$val")),
        wasm.return(wasm.call(ALLOC_ENV_FX).args(local.get("$arg_len"))),
      ),

    wasm
      .if(i32.ne(local.get("$tag"), i32.const(TYPE_TAG.CLOSURE)))
      .then(
        wasm.call("$_log_error").args(i32.const(getErrorIndex(ERROR_MAP.CALL_NOT_FX))),
        wasm.unreachable(),
      ),

    wasm
      .call(ALLOC_ENV_FX)
      .args(
        i32.add(
          local.get("$arg_len"),
          i32.sub(
            i32.and(i32.wrap_i64(i64.shr_u(local.get("$val"), i64.const(32))), i32.const(255)),
            i32.and(i32.wrap_i64(i64.shr_u(local.get("$val"), i64.const(40))), i32.const(255)),
          ),
        ),
      ),
  );

export const APPLY_FX_NAME = "$_apply";
export const RETURN_ENV_NAME = "$return_env";
export const RETURN_NONVOID_SUFFIX = [
  wasm.raw`(local.set $return_val) (local.set $return_tag)`,
  wasm
    .if(wasm.call(IS_TAG_GCABLE).args(local.get("$return_tag")))
    .results(i32, i64)
    .then(
      wasm.call(DISCARD_SHADOW_STACK_FX),
      local.set(
        RETURN_ENV_NAME,
        i32.wrap_i64(i64.load(i32.add(global.get(SHADOW_STACK_PTR), i32.const(4)))),
      ),
      wasm.call(DISCARD_SHADOW_STACK_FX),

      wasm.call(PUSH_SHADOW_STACK_FX).args(local.get("$return_tag"), local.get("$return_val")),
    )
    .else(
      local.set(
        RETURN_ENV_NAME,
        i32.wrap_i64(i64.load(i32.add(global.get(SHADOW_STACK_PTR), i32.const(4)))),
      ),
      wasm.call(DISCARD_SHADOW_STACK_FX),
      local.get("$return_tag"),
      local.get("$return_val"),
    ),

  global.set(CURR_ENV, local.get(RETURN_ENV_NAME)),
];

export const RETURN_VOID_SUFFIX = [
  local.set(
    RETURN_ENV_NAME,
    i32.wrap_i64(i64.load(i32.add(global.get(SHADOW_STACK_PTR), i32.const(4)))),
  ),
  wasm.call(DISCARD_SHADOW_STACK_FX),
  wasm.call(MAKE_NONE_FX),

  global.set(CURR_ENV, local.get(RETURN_ENV_NAME)),
];

export const APPLY_TABLE_NAME = "$_apply_table";
export const APPLY_TYPE_NAME = "$_apply_type";
/** One slot per possible function tag (15 bits). */
export const APPLY_TABLE_SIZE = 1 << 15;

// wabt's parser overflows its own stack on a few hundred nested blocks, so one br_table with a
// block per function limits a program to about 140 functions. A tree of br_tables with at most
// DISPATCH_FANOUT arms per level keeps the nesting shallow however many functions there are.
const DISPATCH_FANOUT = 32;

const dispatchByTag = (
  selector: () => WasmNumericFor<"i32">,
  bodies: WasmInstruction[][],
): WasmInstruction[] => {
  if (bodies.length <= DISPATCH_FANOUT) {
    return wasm.buildBrTableBlocks(
      wasm.br_table(selector(), ...Array(bodies.length).keys()),
      ...bodies,
    );
  }
  const chunkSize = Math.ceil(bodies.length / DISPATCH_FANOUT);
  const chunks: WasmInstruction[][][] = [];
  for (let start = 0; start < bodies.length; start += chunkSize) {
    chunks.push(bodies.slice(start, start + chunkSize));
  }
  return wasm.buildBrTableBlocks(
    wasm.br_table(i32.div_u(selector(), i32.const(chunkSize)), ...Array(chunks.length).keys()),
    ...chunks.map(chunk =>
      dispatchByTag(
        () =>
          i32.sub(
            selector(),
            i32.mul(i32.div_u(selector(), i32.const(chunkSize)), i32.const(chunkSize)),
          ),
        chunk,
      ),
    ),
  );
};

/**
 * `session` is for REPL sessions, where each chunk is its own module: this module's bodies own
 * tags [tagBase, tagBase + bodies.length). A callee outside that range is forwarded, before
 * anything is consumed from the shadow stack, to the owning chunk's apply through the session's
 * table, which has one slot per tag: so a call is at most one forward away from its body, however
 * many chunks the session has.
 */
export const applyFuncFactory = (bodies: WasmInstruction[][], session?: { tagBase: number }) => {
  const tagBase = session?.tagBase ?? 0;
  const calleeSlot = i32.add(global.get(SHADOW_STACK_PTR), i32.const(SHADOW_STACK_SLOT_SIZE));
  const forwardedArgs = [local.get("$arg_len"), local.get("$call_start"), local.get("$call_end")];
  const forwardPrologue = session
    ? [
        wasm
          .if(i32.eq(i32.load(calleeSlot), i32.const(TYPE_TAG.CLOSURE)))
          .then(
            local.set(
              "$i",
              i32.and(
                i32.wrap_i64(i64.shr_u(i64.load(i32.add(calleeSlot, i32.const(4))), i64.const(48))),
                i32.const(32767),
              ),
            ),
            wasm
              .if(
                i32.or(
                  i32.lt_u(local.get("$i"), i32.const(tagBase)),
                  i32.ge_u(local.get("$i"), i32.const(tagBase + bodies.length)),
                ),
              )
              .then(
                wasm.return(
                  wasm.raw`(call_indirect ${APPLY_TABLE_NAME} (type ${APPLY_TYPE_NAME}) ${forwardedArgs} ${local.get("$i")})`,
                ),
              ),
          ),
        // $i doubles as scratch above, and the rest of apply relies on its initial zero.
        local.set("$i", i32.const(0)),
      ]
    : [];
  return wasm
    .func(APPLY_FX_NAME)
    .params({ $arg_len: i32, $call_start: i32, $call_end: i32 })
    .locals({
      [RETURN_ENV_NAME]: i32,
      $val: i64,
      $callee_tag: i32,
      $additional_args: i32,
      $i: i32,
      $arg_ptr: i32,
      $write_ptr: i32,
      $tuple_ptr: i32,
      $new_env: i32,
      $arity: i32,
      $env_size: i32,
      $has_varargs: i32,
      $return_tag: i32,
      $return_val: i64,
    })
    .results(i32, i64)
    .body(
      ...forwardPrologue,
      // the new env pointer will be rooted in CURR_ENV global, so no need to remain on shadow stack after this point
      global.set(
        CURR_ENV,
        i32.wrap_i64(
          i64.shr_u(i64.load(i32.add(global.get(SHADOW_STACK_PTR), i32.const(4))), i64.const(32)),
        ),
      ),
      wasm.call(DISCARD_SHADOW_STACK_FX),

      // pop callee from shadow stack into locals (tag kept: a hostref callee
      // dispatches to the modules.call host import below, not the br_table)
      wasm.call(POP_SHADOW_STACK_FX),
      wasm.raw`(local.set $val) (local.set $callee_tag)`,

      // return env remains on the shadow stack for the return instruction to use after the call

      // An imported-module function (TYPE_TAG.HOSTREF): the args sit in the
      // env PRE_APPLY allocated (CURR_ENV, arg_len slots) — hand the handle
      // index, the env pointer and the arg count to the modules.call host
      // import, which reads/converts the args, runs the (async, JSPI-
      // suspended) module function, materialises the result as a wasm value
      // and returns it. RETURN_NONVOID_SUFFIX then restores the caller env
      // with the exact same shadow-stack discipline as a normal function
      // return. Arity/starred handling is host-side, except the starred bit
      // itself, which must be rejected here: the unpacking machinery below
      // is closure-specific.
      wasm
        .if(i32.eq(local.get("$callee_tag"), i32.const(TYPE_TAG.HOSTREF)))
        .then(
          local.set("$i", i32.const(0)),
          wasm
            .loop("$hostref_star_check")
            .body(
              wasm
                .if(i32.lt_s(local.get("$i"), local.get("$arg_len")))
                .then(
                  wasm
                    .if(
                      i32.shr_u(
                        i32.load(
                          i32.add(
                            i32.add(global.get(CURR_ENV), i32.mul(local.get("$i"), i32.const(12))),
                            i32.const(ENV_HEAD_SIZE),
                          ),
                        ),
                        i32.const(31),
                      ),
                    )
                    .then(
                      wasm
                        .call("$_log_error")
                        .args(i32.const(getErrorIndex(ERROR_MAP.HOSTREF_STARRED))),
                      wasm.unreachable(),
                    ),
                  local.set("$i", i32.add(local.get("$i"), i32.const(1))),
                  wasm.br("$hostref_star_check"),
                ),
            ),
          wasm
            .call("$_host_module_call")
            .args(
              i32.wrap_i64(local.get("$val")),
              global.get(CURR_ENV),
              local.get("$arg_len"),
              local.get("$call_start"),
              local.get("$call_end"),
            ),
          wasm.return(...RETURN_NONVOID_SUFFIX),
        ),

      local.set(
        "$arity",
        i32.and(i32.wrap_i64(i64.shr_u(local.get("$val"), i64.const(40))), i32.const(255)),
      ),
      local.set(
        "$env_size",
        i32.and(i32.wrap_i64(i64.shr_u(local.get("$val"), i64.const(32))), i32.const(255)),
      ),
      local.set(
        "$has_varargs",
        i32.and(i32.wrap_i64(i64.shr_u(local.get("$val"), i64.const(63))), i32.const(1)),
      ),

      // check if args have any starred arguments (unpack). if so, we need to construct a new env
      wasm.loop("$loop").body(
        wasm.if(i32.lt_s(local.get("$i"), local.get("$arg_len"))).then(
          local.set(
            "$arg_ptr",
            i32.add(
              i32.add(global.get(CURR_ENV), i32.mul(local.get("$i"), i32.const(12))),
              i32.const(ENV_HEAD_SIZE),
            ),
          ),
          wasm.if(i32.shr_u(i32.load(local.get("$arg_ptr")), i32.const(31))).then(
            // check if it's a list, if not error (only lists can be unpacked)
            wasm
              .if(
                i32.ne(
                  i32.and(i32.load(local.get("$arg_ptr")), i32.const(0x7fffffff)),
                  i32.const(TYPE_TAG.LIST),
                ),
              )
              .then(
                wasm.call("$_log_error").args(i32.const(getErrorIndex(ERROR_MAP.STARRED_NOT_LIST))),
                wasm.unreachable(),
              ),
            local.set(
              "$additional_args",
              i32.add(
                local.get("$additional_args"),
                i32.sub(
                  i32.wrap_i64(i64.load(i32.add(local.get("$arg_ptr"), i32.const(4)))),
                  i32.const(1),
                ),
              ),
            ),
          ),

          local.set("$i", i32.add(local.get("$i"), i32.const(1))),
          wasm.br("$loop"),
        ),
      ),

      wasm.if(local.get("$additional_args")).then(
        // ALLOC a new environment with size = old env length + additional args from unpacking
        // push the callee back onto the stack for ALLOC_ENV to use as the parent env, then discard it after
        wasm.call(SILENT_PUSH_SHADOW_STACK_FX).args(i32.const(TYPE_TAG.CLOSURE), local.get("$val")),
        local.set(
          "$new_env",
          wasm
            .call(ALLOC_ENV_FX)
            .args(
              i32.add(
                i32.load(i32.add(global.get(CURR_ENV), i32.const(4))),
                local.get("$additional_args"),
              ),
            ),
        ),
        wasm.call(DISCARD_SHADOW_STACK_FX),

        local.set("$arg_len", i32.add(local.get("$arg_len"), local.get("$additional_args"))),
        local.set("$write_ptr", i32.add(local.get("$new_env"), i32.const(ENV_HEAD_SIZE))),

        // loop over the entire old environment, which = old env length
        local.set("$i", i32.const(0)),
        wasm.loop("$unpack_loop").body(
          wasm
            .if(i32.lt_s(local.get("$i"), i32.load(i32.add(global.get(CURR_ENV), i32.const(4)))))
            .then(
              local.set(
                "$arg_ptr",
                i32.add(
                  i32.add(global.get(CURR_ENV), i32.mul(local.get("$i"), i32.const(12))),
                  i32.const(ENV_HEAD_SIZE),
                ),
              ),

              // if starred, remove the starred bit and prepare to unpack
              wasm
                .if(i32.shr_u(i32.load(local.get("$arg_ptr")), i32.const(31)))
                .then(
                  i32.store(
                    local.get("$arg_ptr"),
                    i32.and(i32.load(local.get("$arg_ptr")), i32.const(0x7fffffff)),
                  ),
                  // copy over the list
                  memory.copy(
                    local.get("$write_ptr"),
                    i32.add(
                      i32.wrap_i64(
                        i64.shr_u(
                          i64.load(i32.add(local.get("$arg_ptr"), i32.const(4))),
                          i64.const(32),
                        ),
                      ),
                      i32.const(GC_OBJECT_HEADER_SIZE),
                    ),
                    i32.mul(
                      i32.wrap_i64(i64.load(i32.add(local.get("$arg_ptr"), i32.const(4)))),
                      i32.const(12),
                    ),
                  ),
                  local.set(
                    "$write_ptr",
                    i32.add(
                      local.get("$write_ptr"),
                      i32.mul(
                        i32.wrap_i64(i64.load(i32.add(local.get("$arg_ptr"), i32.const(4)))),
                        i32.const(12),
                      ),
                    ),
                  ),
                )
                .else(
                  // else not starred: just copy the element over
                  memory.copy(local.get("$write_ptr"), local.get("$arg_ptr"), i32.const(12)),
                  local.set("$write_ptr", i32.add(local.get("$write_ptr"), i32.const(12))),
                ),
              local.set("$i", i32.add(local.get("$i"), i32.const(1))),
              wasm.br("$unpack_loop"),
            ),
        ),

        global.set(CURR_ENV, local.get("$new_env")),
      ),

      // if varargs bit is true AND arity is greater than argument length, error
      // if not varargs AND arity doesn't equal argument length, error
      wasm
        .if(
          i32.or(
            i32.and(
              local.get("$has_varargs"),
              i32.gt_u(local.get("$arity"), local.get("$arg_len")),
            ),
            i32.and(
              i32.eqz(local.get("$has_varargs")),
              i32.ne(local.get("$arity"), local.get("$arg_len")),
            ),
          ),
        )
        .then(
          wasm.call("$_log_error").args(i32.const(getErrorIndex(ERROR_MAP.FUNC_WRONG_ARITY))),
          wasm.unreachable(),
        ),

      // if has varargs
      wasm.if(local.get("$has_varargs")).then(
        local.set(
          "$tuple_ptr",
          wasm
            .call(MALLOC_FX)
            .args(
              i32.add(
                i32.mul(i32.sub(local.get("$arg_len"), local.get("$arity")), i32.const(12)),
                i32.const(GC_OBJECT_HEADER_SIZE),
              ),
            ),
        ),
        i64.store(local.get("$tuple_ptr"), i64.const(0)),

        memory.copy(
          i32.add(local.get("$tuple_ptr"), i32.const(GC_OBJECT_HEADER_SIZE)),
          i32.add(
            i32.add(global.get(CURR_ENV), i32.const(ENV_HEAD_SIZE)),
            i32.mul(local.get("$arity"), i32.const(12)),
          ),
          i32.mul(i32.sub(local.get("$arg_len"), local.get("$arity")), i32.const(12)),
        ),

        // create tuple manually with pointer to start of the copied list, and store it in the env where the varargs would be,
        // which is right after the fixed arguments and before local declarations
        i32.store(
          i32.add(
            i32.add(global.get(CURR_ENV), i32.const(ENV_HEAD_SIZE)),
            i32.mul(local.get("$arity"), i32.const(12)),
          ),
          i32.const(TYPE_TAG.TUPLE),
        ),
        i64.store(
          i32.add(
            i32.add(
              i32.add(global.get(CURR_ENV), i32.const(ENV_HEAD_SIZE)),
              i32.mul(local.get("$arity"), i32.const(12)),
            ),
            i32.const(4),
          ),
          i64.or(
            i64.shl(i64.extend_i32_u(local.get("$tuple_ptr")), i64.const(32)),
            i64.extend_i32_u(i32.sub(local.get("$arg_len"), local.get("$arity"))),
          ),
        ),

        // need to re-UNBOUND the local variables
        local.set("$i", i32.const(0)),
        wasm
          .loop("$reunbound_loop")
          .body(
            wasm
              .if(
                i32.lt_s(
                  local.get("$i"),
                  i32.sub(i32.sub(local.get("$env_size"), local.get("$arity")), i32.const(1)),
                ),
              )
              .then(
                i32.store(
                  i32.add(
                    i32.add(global.get(CURR_ENV), i32.const(ENV_HEAD_SIZE)),
                    i32.mul(
                      i32.add(i32.add(local.get("$arity"), i32.const(1)), local.get("$i")),
                      i32.const(12),
                    ),
                  ),
                  i32.const(TYPE_TAG.UNBOUND),
                ),
                local.set("$i", i32.add(local.get("$i"), i32.const(1))),
                wasm.br("$reunbound_loop"),
              ),
          ),
      ),

      // A session chunk that defines no function owns no tags, so nothing can dispatch here.
      ...(bodies.length === 0
        ? [wasm.unreachable()]
        : dispatchByTag(
            () =>
              i32.sub(
                i32.and(
                  i32.wrap_i64(i64.shr_u(local.get("$val"), i64.const(48))),
                  i32.const(32767),
                ),
                i32.const(tagBase),
              ),
            bodies.map(body => [...body, wasm.return(...RETURN_VOID_SUFFIX)]),
          )),
    );
};

export const GET_LEX_ADDR_FX = wasm
  .func("$_get_lex_addr")
  .params({ $depth: i32, $index: i32 })
  .results(i32, i64)
  .locals({ $env: i32, $tag: i32, $value: i64 })
  .body(
    local.set("$env", global.get(CURR_ENV)),

    wasm.loop("$loop").body(
      wasm.if(i32.eqz(local.get("$depth"))).then(
        local.set(
          "$tag",
          i32.load(
            i32.add(
              i32.add(local.get("$env"), i32.const(ENV_HEAD_SIZE)),
              i32.mul(local.get("$index"), i32.const(12)),
            ),
          ),
        ),

        wasm.if(i32.eq(local.get("$tag"), i32.const(TYPE_TAG.UNBOUND))).then(
          // A parentless owner is the module frame, including across REPL chunks.
          wasm
            .if(i32.eqz(i32.load(local.get("$env"))))
            .then(wasm.call("$_log_error").args(i32.const(getErrorIndex(ERROR_MAP.UNBOUND_GLOBAL))))
            .else(wasm.call("$_log_error").args(i32.const(getErrorIndex(ERROR_MAP.UNBOUND)))),
          wasm.unreachable(),
        ),

        local.tee(
          "$value",
          i64.load(
            i32.add(
              i32.add(i32.add(local.get("$env"), i32.const(ENV_HEAD_SIZE)), i32.const(4)),
              i32.mul(local.get("$index"), i32.const(12)),
            ),
          ),
        ),

        wasm
          .if(wasm.call(IS_TAG_GCABLE).args(local.get("$tag")))
          .then(
            wasm.call(SILENT_PUSH_SHADOW_STACK_FX).args(local.get("$tag"), local.get("$value")),
          ),

        wasm.return(local.get("$tag"), local.get("$value")),
      ),

      local.set("$env", i32.load(local.get("$env"))),
      local.set("$depth", i32.sub(local.get("$depth"), i32.const(1))),
      wasm.br("$loop"),
    ),

    wasm.unreachable(),
  );

export const SET_LEX_ADDR_FX = wasm
  .func("$_set_lex_addr")
  .params({ $depth: i32, $index: i32, $tag: i32, $value: i64 })
  .locals({ $env: i32 })
  .body(
    local.set("$env", global.get(CURR_ENV)),

    wasm
      .if(wasm.call(IS_TAG_GCABLE).args(local.get("$tag")))
      .then(wasm.call(POP_SHADOW_STACK_FX), wasm.raw`(local.set $value) (local.set $tag)`),

    wasm.loop("$loop").body(
      wasm
        .if(i32.eqz(local.get("$depth")))
        .then(
          i32.store(
            i32.add(
              i32.add(local.get("$env"), i32.const(ENV_HEAD_SIZE)),
              i32.mul(local.get("$index"), i32.const(12)),
            ),
            local.get("$tag"),
          ),
          i64.store(
            i32.add(
              i32.add(i32.add(local.get("$env"), i32.const(ENV_HEAD_SIZE)), i32.const(4)),
              i32.mul(local.get("$index"), i32.const(12)),
            ),
            local.get("$value"),
          ),
          wasm.return(),
        ),

      local.set("$env", i32.load(local.get("$env"))),
      local.set("$depth", i32.sub(local.get("$depth"), i32.const(1))),
      wasm.br("$loop"),
    ),

    wasm.unreachable(),
  );

export const SET_CONTIGUOUS_BLOCK_FX = wasm
  .func("$_set_contiguous_block")
  .params({ $index: i32, $tag: i32, $value: i64, $offset: i32, $is_starred: i32 })
  .locals({ $addr: i32, $state_val: i64 })
  .body(
    wasm
      .if(wasm.call(IS_TAG_GCABLE).args(local.get("$tag")))
      .then(wasm.call(POP_SHADOW_STACK_FX), wasm.raw`(local.set $value) (local.set $tag)`),

    wasm.call(PEEK_SHADOW_STACK_FX).args(i32.const(0)),
    wasm.raw`(local.set $state_val) (drop)`,

    // state payload stores pointer in upper 32 bits for both CALL_NEW_ENV and LIST_STATE
    local.set("$addr", i32.wrap_i64(i64.shr_u(local.get("$state_val"), i64.const(32)))),

    i32.store(
      i32.add(
        i32.add(local.get("$addr"), local.get("$offset")),
        i32.mul(local.get("$index"), i32.const(12)),
      ),
      i32.or(local.get("$tag"), i32.shl(local.get("$is_starred"), i32.const(31))),
    ),
    i64.store(
      i32.add(
        i32.add(i32.add(local.get("$addr"), local.get("$offset")), i32.const(4)),
        i32.mul(local.get("$index"), i32.const(12)),
      ),
      local.get("$value"),
    ),
  );

/**
 * Invokes an arbitrary closure value from outside any compiled call site —
 * the host-callable counterpart to visitCallExpr's compiled CALL sequence
 * (builderGenerator.ts), for a module function that received one of the
 * student's closures as an argument and calls it back (see
 * moduleInterop.ts's readWasmValue TYPE_TAG.CLOSURE case).
 *
 * Split into three exports — begin/setArg/finish — rather than one
 * combined call, so the JS caller can convert each argument (via
 * moduleInterop.ts's typedToHostValue/materialize, which may themselves
 * allocate and trigger GC) *between* wasm calls, with the callee's new
 * environment already rooted via the shadow stack the whole time (see
 * ApplyHostClosureBeginFX below) — exactly as safe as a compiled call site,
 * where each argument sub-expression's own evaluation (and possible
 * allocation) likewise happens between the PRE_APPLY_FX env allocation and
 * each SET_CONTIGUOUS_BLOCK_FX write (see visitCallExpr). Materialising
 * every argument into a plain scratch buffer *before* any of these calls
 * would not be safe: an untracked buffer's raw (tag, val) bytes are never
 * updated by a moving GC, so an earlier argument's pointer could go stale
 * the moment materialising a *later* one triggers a collection.
 */
export const APPLY_HOST_CLOSURE_BEGIN_FX = wasm
  .func("$_apply_host_closure_begin")
  .params({ $tag: i32, $val: i64, $arg_count: i32 })
  .body(
    // Mirrors visitCallExpr's first three steps: push the return address,
    // push the callee itself (PRE_APPLY_FX's closure branch expects it
    // already on the shadow stack — normally left there by the callee
    // sub-expression's own compiled evaluation), then allocate the new env
    // via PRE_APPLY_FX and push its CALL_NEW_ENV shadow-stack entry (which
    // is what keeps this env's slots correctly relocated by the GC while
    // setArgFx below fills them one at a time).
    wasm
      .call(SILENT_PUSH_SHADOW_STACK_FX)
      .args(i32.const(SHADOW_STACK_TAG.CALL_RETURN_ADDR), i64.extend_i32_u(global.get(CURR_ENV))),

    wasm.call(SILENT_PUSH_SHADOW_STACK_FX).args(local.get("$tag"), local.get("$val")),

    wasm
      .call(SILENT_PUSH_SHADOW_STACK_FX)
      .args(
        i32.const(SHADOW_STACK_TAG.CALL_NEW_ENV),
        i64.shl(
          i64.extend_i32_u(
            wasm
              .call(PRE_APPLY_FX)
              .args(local.get("$tag"), local.get("$val"), local.get("$arg_count")),
          ),
          i64.const(32),
        ),
      ),
  );

/** Fills one argument slot in the env APPLY_HOST_CLOSURE_BEGIN_FX allocated
 * — call once per argument, in order, after BEGIN and before FINISH.
 * Argument unpacking (starred/varargs) never applies here: a module
 * callback always calls with a fixed, already-flat argument list. */
export const APPLY_HOST_CLOSURE_SET_ARG_FX = wasm
  .func("$_apply_host_closure_set_arg")
  .params({ $index: i32, $tag: i32, $val: i64 })
  .body(
    // SET_CONTIGUOUS_BLOCK_FX expects a GCable argument freshly pushed on
    // top of the shadow stack, popping it right back off to do the write —
    // the same push-then-immediately-consume choreography visitCallExpr
    // uses inline for each compiled argument.
    wasm
      .if(wasm.call(IS_TAG_GCABLE).args(local.get("$tag")))
      .then(wasm.call(SILENT_PUSH_SHADOW_STACK_FX).args(local.get("$tag"), local.get("$val"))),
    wasm
      .call(SET_CONTIGUOUS_BLOCK_FX)
      .args(
        local.get("$index"),
        local.get("$tag"),
        local.get("$val"),
        i32.const(ENV_HEAD_SIZE),
        i32.const(0),
      ),
  );

/** Dispatches the call BEGIN set up and every SET_ARG call filled — call
 * once, last, after every argument has been set. */
export const APPLY_HOST_CLOSURE_FINISH_FX = wasm
  .func("$_apply_host_closure_finish")
  .params({ $arg_count: i32 })
  .results(i32, i64)
  .body(wasm.call(APPLY_FX_NAME).args(local.get("$arg_count"), i32.const(-1), i32.const(-1)));

// Helper function for interactive mode: takes (tag, value) and returns either
// the shadow stack value (if tag is gcable) or the original (tag, value)
export const GET_LAST_EXPR_RESULT_FX = wasm
  .func("$_get_last_expr_result")
  .params({ $tag: i32, $value: i64 })
  .results(i32, i64)
  .body(
    wasm
      .if(wasm.call(IS_TAG_GCABLE).args(local.get("$tag")))
      .results(i32, i64)
      .then(wasm.call(PEEK_SHADOW_STACK_FX).args(i32.const(0)))
      .else(local.get("$tag"), local.get("$value")),
  );
