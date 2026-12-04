/**
 * Maps canonical SICPy builtin names (as defined by the CSE machine's stdlib
 * groups, src/stdlib/misc.ts and src/stdlib/math.ts — see VARIANT_GROUPS[1]
 * in src/runner.ts) to PVML primitive opcode indices.
 *
 * These indices are NOT arbitrary: they must match the position of the
 * corresponding function in native Pynter's `sivmfn_primitives[]` dispatch
 * table (pynter/vm/src/primitives.c) exactly, since `CALLP`/`CALLTP` bake
 * this number into the bytecode and the native VM uses it as a raw array
 * index (see `sivmfn_primitives[ifn]` in pynter/vm/include/pynter/vm.h). A
 * name with no native equivalent (e.g. `str`, `input`, complex numbers) is
 * intentionally left out, so calling it surfaces as a clear
 * NameNotFoundError at analysis time rather than silently invoking whatever
 * unrelated native primitive happens to sit at a made-up index.
 *
 * `range` is a special case: for-loops compile it away entirely via the
 * NEWITER opcode (PVMLCompiler.visitForStmt), so this entry only matters for
 * range() called outside a for-loop, and only for this file's own TS-side
 * PVMLInterpreter — native Pynter has no primitive for it at all.
 *
 * `str`/`repr` point at what were originally two of native Pynter's
 * unimplemented stubs (index 90 `stringify`, index 91 `prompt`) — both now
 * have a real, deliberately minimal implementation there (leaf values only:
 * None/bool/int/float/complex/string/function fallback — no recursion into
 * lists at the primitive level, though a prelude that recurses itself, e.g.
 * linked-list.prelude.ts's `llist_to_string`, gets that for free via its own
 * recursion + string concatenation). Neither str()/repr() nor this fact is
 * covered by any native-Pynter test today — see py-slang#308 for the
 * tracking issue on closing that gap. They need genuinely different indices
 * (not both 90, as before this file's own TS-side str()/repr()
 * implementation existed) because this file's `executePrimitive` dispatches
 * on primitive index alone, and str()/repr() differ in one respect a shared
 * index can't distinguish: a *bare* string argument is quoted by repr() but
 * not str() (e.g. `str("a")` -> `a`, `repr("a")` -> `'a'`) — see
 * cse-interop.ts/src/stdlib/utils.ts's toPythonString. `prompt` (index 91,
 * i.e. Python's `input()`) has no PRIMITIVE_FUNCTIONS entry of its own, so
 * borrowing its slot for `repr` doesn't take anything away from a real
 * feature.
 *
 * `is_integer`/`is_float`/`is_complex` have no Source-standard-library
 * equivalent (Source's is_number() doesn't distinguish int/float, and Source
 * has no complex numbers), so they were added as new native primitives
 * appended to the end of Pynter's dispatch table (see
 * SIVMFN_PRIMITIVE_COUNT in pynter/vm/include/pynter/internal_fn.h) rather
 * than reused from an existing slot.
 *
 * `is_list` (list.ts, over Python list literals, which PVML
 * represents as native's raw arrays) are deliberately mapped to native's
 * `is_array`/`array_length`, NOT native's own `is_list`(19)/`length`(26) —
 * those check "is/measure a proper cons-pair chain", which is the concept
 * py-slang's *linked-list* prelude (`is_llist`/`length`) uses instead.
 *
 * `complex`/`real`/`imag` (complex-number construction/decomposition — see
 * cse-interop.ts and PVMLType.COMPLEX) have no Pynter equivalent whatsoever
 * (unlike is_integer/is_float/etc. above, there isn't even an unimplemented
 * stub for them) and native Pynter never will, per this project's explicit
 * split: Pynter targets 32-bit embedded hardware, complex numbers are a
 * "full power of the desktop browser" pathway feature. Their indices
 * (97/98/99) are simply the next free numbers past Pynter's real dispatch
 * table (SIVMFN_PRIMITIVE_COUNT = 97) — safe because op_call_p bounds-checks
 * the primitive index before dispatch (pynter/vm/src/vm.c's
 * do_internal_function) and faults cleanly on an out-of-range one, exactly
 * like calling into a real unimplemented stub would.
 *
 * `parse`/`tokenize`/`apply_in_underlying_python` (the chapter-4 metacircular
 * `parser` stdlib group, see src/stdlib/parser.ts and PyPvmlEvaluator4) are
 * the same story as complex/real/imag: no Pynter equivalent, indices past
 * the real table, safe via the same bounds-check. `parse`/`tokenize` reuse
 * CSE's own `transform()`/lexer directly rather than re-deriving Python's
 * AST-to-parse-tree conversion; `apply_in_underlying_python` is built on
 * PVMLInterpreter's `invokeValue` (see its doc comment) rather than CSE's
 * control/stash step-machine plumbing, which this interpreter has no
 * equivalent of and doesn't need one for this.
 */
export const PRIMITIVE_FUNCTIONS: Map<string, number> = new Map([
  ["print", 5],
  ["display", 5], // Alias for print
  ["arity", 96],
  ["error", 10],
  ["head", 14],
  ["is_list", 16], // Python list literal check; see note above.
  ["is_pair", 22],
  ["is_function", 18],
  ["is_boolean", 17],
  ["is_number", 21],
  ["is_string", 24],
  ["is_none", 20],
  ["len", 2],
  ["llist", 27], // Native `list(...)` builds an identical null-terminated cons chain.
  // 131, not the alphabetically-natural-looking 30: native Pynter's own
  // sivmfn_primitives[] array (a plain C array indexed positionally) never
  // had a "range" slot at all until pynter's for-loop-support work added
  // one — and 30 is already `list_to_string` there. Every other primitive
  // index in this table happens to already match native's real array
  // position (a long-established, if undocumented, convention), so range()
  // needs a genuinely free number instead of reusing 30 — see native's
  // primitives.c for the corresponding padded array slot.
  ["range", 131],
  ["set_head", 74],
  ["set_tail", 75],
  ["stream", 76], // Variadic lazy-stream constructor; identical semantics to native's.
  ["str", 90], // Native "stringify" slot, now implemented (leaf values only); see comment above.
  ["repr", 91], // Native "prompt" slot, borrowed and now implemented (leaf values only); see comment above.
  ["tail", 89],
  ["pair", 68],
  ["is_integer", 92],
  ["is_float", 93],
  ["is_complex", 94],
  ["real", 97],
  ["imag", 98],
  ["complex", 99],
  // 100 is _concat_arrays, compiler-internal only (see PVMLCompiler's
  // compileSpreadCall) — deliberately no name entry here.
  ["parse", 101],
  ["tokenize", 102],
  ["apply_in_underlying_python", 103],
  ["abs", 32],
  ["math_acos", 33],
  ["math_acosh", 34],
  ["math_asin", 35],
  ["math_asinh", 36],
  ["math_atan", 37],
  ["math_atan2", 38],
  ["math_atanh", 39],
  ["math_cbrt", 40],
  ["math_ceil", 41],
  ["math_cos", 43],
  ["math_cosh", 44],
  ["math_exp", 45],
  ["math_expm1", 46],
  ["math_floor", 47],
  ["math_log", 51],
  ["math_log1p", 52],
  ["math_log2", 53],
  ["math_log10", 54],
  ["max", 55],
  ["min", 56],
  ["math_pow", 57],
  ["random_random", 58],
  ["round", 59],
  ["math_sin", 61],
  ["math_sinh", 62],
  ["math_sqrt", 63],
  ["math_tan", 64],
  ["math_tanh", 65],
  ["math_trunc", 66],
  // The Python `math` module functions below have no Source/native-Pynter
  // equivalent at all (Pynter's real math_* table is Source's — i.e.
  // JS Math.* — subset, matching what's mapped above this comment); same
  // "no native counterpart" situation as is_integer/is_float/real/imag/
  // complex/parse/tokenize above, so browser-pathway-only indices
  // past Pynter's real dispatch table, no native Pynter C-side change.
  ["math_degrees", 104],
  ["math_erf", 105],
  ["math_erfc", 106],
  ["math_comb", 107],
  ["math_factorial", 108],
  ["math_gcd", 109],
  ["math_isqrt", 110],
  ["math_lcm", 111],
  ["math_perm", 112],
  ["math_fabs", 113],
  ["math_fma", 114],
  ["math_fmod", 115],
  ["math_remainder", 116],
  ["math_copysign", 117],
  ["math_isfinite", 118],
  ["math_isinf", 119],
  ["math_isnan", 120],
  ["math_ldexp", 121],
  ["math_exp2", 122],
  ["math_gamma", 123],
  ["math_lgamma", 124],
  ["math_radians", 125],
  ["time_time", 126],
  // print_llist now has a matching native primitive in the pynter repo (see pynter#5) — every other
  // name in this stretch (parse/tokenize/the math_* additions above) is still browser/CSE-only, this
  // only backs py-slang's own local TS PVMLInterpreter.
  ["print_llist", 127],
  // `math_nextafter`/`math_ulp` are implemented (src/stdlib/floatSteps.ts, as on the CSE side).
  // `input()` is a genuine, working CSE feature but needs real
  // async stdin plumbing (Context.streams — see input.test.ts) this
  // synchronous TS interpreter has no equivalent of: registered for
  // arity() introspection only, and it throws a clear "not supported" error
  // below if ever actually called, rather than silently misdispatching.
  ["math_nextafter", 128],
  ["math_ulp", 129],
  ["input", 130],
  // 132-134: py-slang additions just past the end of native Pynter's original table, where pynter now
  // has matching entries too. `breakpoint`, `set_timeout` and `clear_all_timeout` are deliberate no-ops:
  // a headless run has no debugger to stop in, and this synchronous interpreter has no event loop to
  // schedule a callback on, so set_timeout's callback is never run.
  ["breakpoint", 132],
  ["set_timeout", 133],
  ["clear_all_timeout", 134],
  // `draw_data` is native Pynter's own slot 6 (inherited from Sinter, where it was a stub): it returns
  // its first argument, like Source's, and draws only when a data visualizer is attached (the
  // PVML-in-browser evaluators); headless runs have no canvas.
  ["draw_data", 6],
]);
