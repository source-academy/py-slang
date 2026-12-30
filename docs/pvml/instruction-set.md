# PVML instruction set

The instructions of the [PVML Specification](specification.md). Opcodes `0x00` to `0x54` follow those of the Source Virtual Machine Language, with the differences noted in their entries; the higher opcodes are PVML's own.

## Faults

Faults specific to particular instructions are documented in the entries below. In general, such faults are due to:

- type errors, for instructions that operate on boxed values
- invalid array indexes (negative or non-integral)
- incorrect function arity

Aside from those, the following faults can be raised by any instruction; however, these faults are indicative of bugs in the compiler. A correct compiler should not produce programs that result in the following faults.

- Pushing onto a full stack
- Popping from an empty stack
- Loading from or storing into an invalid index in an environment
- Running out of memory

## Mnemonic conventions

For instructions that operate on values, the type of the operand(s) is represented in the instruction mnemonic by a letter:

- `u` undefined
- `n` null
- `b` boolean
- `i` integer
- `f` number (float)
- `s` string
- `a` array
- `c` function
- `g` boxed value

## Instruction entry format

### `mnemonic`: instruction name

Format: `opcode <argument1: type> <argument2: type>` (N bytes)

The binary format byte count is omitted for instructions with no arguments. They are 1 byte long.

Stack before: …, `value1: type`, `value2: type` ■

Stack after: …, `value3: type` ■

■ represents the top of the stack.

The rest of the entry details what the opcode does, and any possible faults.

## Instructions

### `nop`: no-op

Format: `0x00`

Does not modify the stack.

Does nothing.

### `ldc.i`: load constant integer

Format: `0x01 <value: i32>` (5 bytes)

Stack before: … ■

Stack after: …, `<value>: number` ■

Pushes an integer with value equal to `<value>` onto the stack.

### `lgc.i`: load boxed constant integer

Format: `0x02 <value: i32>` (5 bytes)

Stack before: … ■

Stack after: …, `<value>: boxed (number)` ■

Pushes a boxed integer with value equal to `<value>` onto the stack.

### `ldc.f32`: load constant number (single-precision)

Format: `0x03 <number: f32>` (5 bytes)

Stack before: … ■

Stack after: …, `<number>: number` ■

Pushes a number with value equal to `<number>` onto the stack.

### `lgc.f32`: load boxed constant number (single-precision)

Format: `0x04 <number: f32>` (5 bytes)

Stack before: … ■

Stack after: …, `<number>: boxed (number)` ■

Pushes a boxed number with value equal to `<number>` onto the stack.

### `ldc.f64`: load constant number (double-precision)

Format: `0x05 <number: f64>` (9 bytes)

Stack before: … ■

Stack after: …, `<number>: number` ■

Pushes a number with value equal to `<number>` onto the stack.

### `lgc.f64`: load boxed constant number (double-precision)

Format: `0x06 <number: f64>` (9 bytes)

Stack before: … ■

Stack after: …, `<number>: boxed (number)` ■

Pushes a boxed number with value equal to `<number>` onto the stack.

### `ldc.b.0`: load constant false

Format: `0x07`

Stack before: … ■

Stack after: …, `false: boolean` ■

Pushes the boolean `false` onto the stack.

### `ldc.b.1`: load constant true

Format: `0x08`

Stack before: … ■

Stack after: …, `true: boolean` ■

Pushes the boolean `true` onto the stack.

### `lgc.b.0`: load boxed constant false

Format: `0x09`

Stack before: … ■

Stack after: …, `false: boxed (boolean)` ■

Pushes a boxed boolean `false` onto the stack.

### `lgc.b.1`: load boxed constant true

Format: `0x0A`

Stack before: … ■

Stack after: …, `true: boxed (boolean)` ■

Pushes a boxed boolean `true` onto the stack.

### `lgc.u`: load boxed constant undefined

Format: `0x0B`

Stack before: … ■

Stack after: …, `undefined: boxed (undefined)` ■

Pushes a boxed `undefined` onto the stack.

### `lgc.n`: load boxed constant null

Format: `0x0C`

Stack before: … ■

Stack after: …, `null: boxed (null)` ■

Pushes a boxed `null` onto the stack.

### `lgc.s`: load constant string

Format: `0x0D <address>` (5 bytes)

In the JSON format, the string literal is specified directly instead.

Stack before: … ■

Stack after: …, `<string>: boxed (string)` ■

Pushes the string at the given address onto the stack.

The string at the given address should be null-terminated.

### `pop.g`: pop boxed value from stack

Format: `0x0E`

Stack before: …, `<value>: boxed` ■

Stack after: … ■

Pops a boxed value off the stack.

Behaviour is undefined if `<value>` is not a boxed value.

### `pop.b`: pop boolean from stack

Format: `0x0F`

Stack before: …, `<value>: boolean` ■

Stack after: … ■

Pops a boolean off the stack.

Behaviour is undefined if `<value>` is not a boolean.

### `pop.f`: pop number from stack

Format: `0x10`

Stack before: …, `<value>: number` ■

Stack after: … ■

Pops a number off the stack.

Behaviour is undefined if `<value>` is not a number.

### `add.g`: add boxed values

Format: `0x11`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boxed` ■

Pops `<a>` and `<b>` off the stack.

If `<a>` and `<b>` are not boxed values, behaviour is undefined.

If `<a>` and `<b>` are strings, pushes their concatenation `<c> = <a> + <b>` onto the stack.

If `<a>` and `<b>` are numbers, pushes their sum `<c> = <a> + <b>` onto the stack.

Otherwise, a fault occurs.

### `add.f`: add numbers

Format: `0x12`

Stack before: …, `<a>: number`, `<b>: number` ■

Stack after: …, `<c>: number` ■

Pops `<a>` and `<b>` off the stack, then pushes their sum `<c> = <a> + <b>` onto the stack.

If `<a>` and `<b>` are not numbers, behaviour is undefined.

### `sub.g`: subtract boxed values

Format: `0x13`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boxed` ■

Pops `<a>` and `<b>` off the stack.

If `<a>` and `<b>` are not boxed values, behaviour is undefined.

If `<a>` and `<b>` are numbers, pushes their difference `<c> = <a> - <b>` onto the stack.

Otherwise, a fault occurs.

### `sub.f`: subtract numbers

Format: `0x14`

Stack before: …, `<a>: number`, `<b>: number` ■

Stack after: …, `<c>: number` ■

Pops `<a>` and `<b>` off the stack, then pushes their difference `<c> = <a> - <b>` onto the stack.

If `<a>` and `<b>` are not numbers, behaviour is undefined.

### `mul.g`: multiply boxed values

Format: `0x15`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boxed` ■

Pops `<a>` and `<b>` off the stack.

If `<a>` and `<b>` are not boxed values, behaviour is undefined.

If `<a>` and `<b>` are numbers, pushes their product `<c> = <a> * <b>` onto the stack.

If one of `<a>`/`<b>` is an array and the other a (non-boolean) integer `n`, pushes a new array — the original's elements repeated `n` times as a *shallow* copy (or empty, for `n <= 0`); see [PVML Specification](specification.md)'s "Arrays" section. An array times a boolean, or an array times another array, faults rather than falling through to this case.

Otherwise, a fault occurs.

### `mul.f`: multiply numbers

Format: `0x16`

Stack before: …, `<a>: number`, `<b>: number` ■

Stack after: …, `<c>: number` ■

Pops `<a>` and `<b>` off the stack, then pushes their product `<c> = <a> * <b>` onto the stack.

If `<a>` and `<b>` are not numbers, behaviour is undefined.

### `div.g`: divide boxed values

Format: `0x17`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boxed` ■

Pops `<a>` and `<b>` off the stack.

If `<a>` and `<b>` are not boxed values, behaviour is undefined.

If `<a>` and `<b>` are numbers, pushes their quotient `<c> = <a> / <b>` onto the stack.

Otherwise, a fault occurs.

### `div.f`: divide numbers

Format: `0x18`

Stack before: …, `<a>: number`, `<b>: number` ■

Stack after: …, `<c>: number` ■

Pops `<a>` and `<b>` off the stack, then pushes their quotient `<c> = <a> / <b>` onto the stack.

If `<a>` and `<b>` are not numbers, behaviour is undefined.

A fault occurs if `<b>` is zero.

### `mod.g`: modulo boxed values

Format: `0x19`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boxed` ■

Pops `<a>` and `<b>` off the stack.

If `<a>` and `<b>` are not boxed values, behaviour is undefined.

If `<a>` and `<b>` are numbers, pushes `<c> = <a> % <b>` onto the stack.

Otherwise, a fault occurs.

### `mod.f`: modulo numbers

Format: `0x1A`

Stack before: …, `<a>: number`, `<b>: number` ■

Stack after: …, `<c>: number` ■

Pops `<a>` and `<b>` off the stack, then pushes `<c> = <a> % <b>` onto the stack.

If `<a>` and `<b>` are not numbers, behaviour is undefined.

A fault occurs if `<b>` is zero.

### `neg.g`: negate boxed value

Format: `0x50`

Stack before: …, `<a>: boxed` ■

Stack after: …, `<b>: boxed` ■

Pops `<a>` off the stack.

If `<a>` is not a boxed value, behaviour is undefined.

If `<a>` is a number, pushes `<b> = -<a>` onto the stack.

Otherwise, a fault occurs.

### `neg.f`: negate number

Format: `0x51`

Stack before: …, `<a>: number` ■

Stack after: …, `<b>: number` ■

Pops `<a>` off the stack, then pushes `<b> = -<a>` onto the stack.

If `<a>` is not a number, behaviour is undefined.

### `not.g`: negate boxed value

Format: `0x1B`

Stack before: …, `<a>: boxed` ■

Stack after: …, `<b>: boxed` ■

Pops `<a>` off the stack.

If `<a>` is a boolean, pushes its negation `<b>` onto the stack.

Otherwise, a fault occurs.

### `not.b`: negate boolean

Format: `0x1C`

Stack before: …, `<a>: boolean` ■

Stack after: …, `<b>: boolean` ■

Pops `<a>` off the stack, then pushes its negation `<b>` onto the stack.

If `<a>` is not a boolean, behaviour is undefined.

### `lt.g`: less than, boxed operands

Format: `0x1D`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack.

If `<a>` and `<b>` are not boxed values, behaviour is undefined.

If `<a>` and `<b>` are both strings or both numbers, pushes `<c> = <a> < <b>`, with the obvious meaning if both operands are numbers, and comparing the operands by lexicographical order if they are strings.

A boolean operand counts as the integer 0 or 1. Otherwise, a fault occurs.

### `lt.f`: less than, number operands

Format: `0x1E`

Stack before: …, `<a>: number`, `<b>: number` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack, then pushes `<c> = <a> < <b>` onto the stack.

If `<a>` and `<b>` are not numbers, behaviour is undefined.

### `gt.g`: greater than, boxed operands

Format: `0x1F`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack.

If `<a>` and `<b>` are not boxed values, behaviour is undefined.

If `<a>` and `<b>` are both strings or both numbers, pushes `<c> = <a> > <b>`, with the obvious meaning if both operands are numbers, and comparing the operands by lexicographical order if they are strings.

A boolean operand counts as the integer 0 or 1. Otherwise, a fault occurs.

### `gt.f`: greater than, number operands

Format: `0x20`

Stack before: …, `<a>: number`, `<b>: number` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack, then pushes `<c> = <a> > <b>` onto the stack.

If `<a>` and `<b>` are not numbers, behaviour is undefined.

### `le.g`: less than or equal to, boxed operands

Format: `0x21`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack.

If `<a>` and `<b>` are not boxed values, behaviour is undefined.

If `<a>` and `<b>` are both strings or both numbers, pushes `<c> = <a> <= <b>`, with the obvious meaning if both operands are numbers, and comparing the operands by lexicographical order if they are strings.

A boolean operand counts as the integer 0 or 1. Otherwise, a fault occurs.

### `le.f`: less than or equal to, number operands

Format: `0x22`

Stack before: …, `<a>: number`, `<b>: number` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack, then pushes `<c> = <a> <= <b>` onto the stack.

If `<a>` and `<b>` are not numbers, behaviour is undefined.

### `ge.g`: greater than or equal to, boxed operands

Format: `0x23`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack.

If `<a>` and `<b>` are not boxed values, behaviour is undefined.

If `<a>` and `<b>` are both strings or both numbers, pushes `<c> = <a> >= <b>`, with the obvious meaning if both operands are numbers, and comparing the operands by lexicographical order if they are strings.

A boolean operand counts as the integer 0 or 1. Otherwise, a fault occurs.

### `ge.f`: greater than or equal to, number operands

Format: `0x24`

Stack before: …, `<a>: number`, `<b>: number` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack, then pushes `<c> = <a> >= <b>` onto the stack.

If `<a>` and `<b>` are not numbers, behaviour is undefined.

### `eq.g`: equal, boxed operands

Format: `0x25`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack.

If `<a>` and `<b>` are not boxed values, behaviour is undefined.

Pushes `true` if `<a>` and `<b>` are equal in the sense of Python's `==`, and `false` otherwise:

- A boolean counts as the integer 0 or 1.
- Numbers (int, float, complex) are compared by value, so `1` equals `1.0`; NaN equals nothing.
- Strings are equal if they have the same characters.
- Arrays are equal if they have the same length and equal elements, compared recursively.
- Functions are equal only to themselves, and `undefined` and `null` only to themselves.
- Values of other different types are unequal.

For identity (`is`), see `eq.p` and `neq.p`.

### `eq.f`: equal, number operands

Format: `0x26`

Stack before: …, `<a>: number`, `<b>: number` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack, then pushes `<c> = <a> == <b>` onto the stack.

If `<a>` and `<b>` are not numbers, behaviour is undefined.

### `eq.b`: equal, boolean operands

Format: `0x27`

Stack before: …, `<a>: boolean`, `<b>: boolean` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack, then pushes `<c> = <a> == <b>` onto the stack.

If `<a>` and `<b>` are not booleans, behaviour is undefined.

### `neq.g`: not equal, boxed operands

Format: `0x52`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack.

If `<a>` and `<b>` are not boxed values, behaviour is undefined.

Pushes `false` if `<a>` and `<b>` are equal in the sense of Python's `==`, and `true` otherwise:

- A boolean counts as the integer 0 or 1.
- Numbers (int, float, complex) are compared by value, so `1` equals `1.0`; NaN equals nothing.
- Strings are equal if they have the same characters.
- Arrays are equal if they have the same length and equal elements, compared recursively.
- Functions are equal only to themselves, and `undefined` and `null` only to themselves.
- Values of other different types are unequal.

For identity (`is`), see `eq.p` and `neq.p`.

### `neq.f`: not equal, number operands

Format: `0x53`

Stack before: …, `<a>: number`, `<b>: number` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack, then pushes `<c> = <a> != <b>` onto the stack.

If `<a>` and `<b>` are not numbers, behaviour is undefined.

### `neq.b`: not equal, boolean operands

Format: `0x54`

Stack before: …, `<a>: boolean`, `<b>: boolean` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack, then pushes `<c> = <a> != <b>` onto the stack.

If `<a>` and `<b>` are not booleans, behaviour is undefined.

### `new.c`: create function

Format: `0x28 <address>` (5 bytes)

Stack before: … ■

Stack after: …, `<c>: boxed (function)` ■

Pushes a new function object `<c>` onto the stack referring to the function at the given address.

### `new.c.p`: create function object for primitive function

Format: `0x4E <id: u8>` (2 bytes)

Stack before: … ■

Stack after: …, `<c>: boxed (function)` ■

Pushes a new function object `<c>` onto the stack that represents the primitive function with the given `<id>`.

### `new.c.v`: create function object for VM-internal function

Format: `0x4F <id: u8>` (2 bytes)

Stack before: … ■

Stack after: …, `<c>: boxed (function)` ■

Pushes a new function object `<c>` onto the stack that represents the VM-internal function with the given `<id>`.

`PVMLInterpreter` does not implement this instruction: it serves the functions of a device, such as an EV3, on native Pynter.

### `new.a`: create array

Format: `0x29 <size: u8>` (2 bytes)

Stack before: … ■

Stack after: …, `<a>: boxed (array)` ■

Pushes a new array of length `size` onto the stack, every slot initially unassigned. The
array's length is fixed at this point and does not grow — see [PVML Specification](specification.md)'s "Arrays"
section for why (this diverges from the original SVML/Sinter semantics this opcode was forked
from, which created an empty, auto-growing array; `size` is a genuine wire-format
`u8`, so a Python list literal with more than 255 elements can't be represented and is
rejected at compile time instead — see `PVMLCompiler.visitListExpr`).

### `ldl.g`: load boxed value from current environment

Format: `0x2A <index: u8>` (2 bytes)

Stack before: … ■

Stack after: …, `<a>: boxed` ■

Pushes the value `<a>` at index `index` in the current environment onto the stack.

If the value at index `index` in the current environment is not a boxed value, behaviour is undefined.

### `ldl.f`: load number from current environment

Format: `0x2B <index: u8>` (2 bytes)

Stack before: … ■

Stack after: …, `<a>: number` ■

Pushes the value `<a>` at index `index` in the current environment onto the stack.

If the value at index `index` in the current environment is not a number, behaviour is undefined.

### `ldl.b`: load boolean from current environment

Format: `0x2C <index: u8>` (2 bytes)

Stack before: … ■

Stack after: …, `<a>: boolean` ■

Pushes the value `<a>` at index `index` in the current environment onto the stack.

If the value at index `index` in the current environment is not a boolean, behaviour is undefined.

### `stl.g`: store boxed value into current environment

Format: `0x2D <index: u8>` (2 bytes)

Stack before: …, `<a>: boxed` ■

Stack after: … ■

Pops `<a>` off the stack and stores it in index `index` in the current environment.

If `<a>` is not a boxed value, behaviour is undefined.

### `stl.b`: store boolean into current environment

Format: `0x2E <index: u8>` (2 bytes)

Stack before: …, `<a>: boolean` ■

Stack after: … ■

Pops `<a>` off the stack and stores it in index `index` in the current environment.

If `<a>` is not a boolean, behaviour is undefined.

### `stl.f`: store number into current environment

Format: `0x2F <index: u8>` (2 bytes)

Stack before: …, `<a>: number` ■

Stack after: … ■

Pops `<a>` off the stack and stores it in index `index` in the current environment.

If `<a>` is not a number, behaviour is undefined.

### `ldp.g`: load boxed value from (parent) environment

Format: `0x30 <index: u8> <envindex: u8>` (3 bytes)

Stack before: … ■

Stack after: …, `<a>: boxed` ■

Pushes the value at index `index` in the `envindex`th parent of the current environment onto the stack. If `envindex` is `0`, this is equivalent to `ldl.g`.

If the value is not a boxed value, behaviour is undefined.

### `ldp.f`: load number from (parent) environment

Format: `0x31 <index: u8> <envindex: u8>` (3 bytes)

Stack before: … ■

Stack after: …, `<a>: number` ■

Pushes the value at index `index` in the `envindex`th parent of the current environment onto the stack. If `envindex` is `0`, this is equivalent to `ldl.f`.

If the value is not a number, behaviour is undefined.

### `ldp.b`: load boolean from (parent) environment

Format: `0x32 <index: u8> <envindex: u8>` (3 bytes)

Stack before: … ■

Stack after: …, `<a>: boolean` ■

Pushes the value at index `index` in the `envindex`th parent of the current environment onto the stack. If `envindex` is `0`, this is equivalent to `ldl.f`.

If the value is not a boolean, behaviour is undefined.

### `stp.g`: store boxed value into (parent) environment

Format: `0x33 <index: u8> <envindex: u8>` (3 bytes)

Stack before: …, `<a>: boxed` ■

Stack after: … ■

Pops `<a>` off the stack, and stores `<a>` into index `index` in the `envindex`th parent of the current environment.

If `<a>` is not a boxed value, behaviour is undefined.

### `stp.b`: store boolean into (parent) environment

Format: `0x34 <index: u8> <envindex: u8>` (3 bytes)

Stack before: …, `<a>: boolean` ■

Stack after: … ■

Pops `<a>` off the stack, and stores `<a>` into index `index` in the `envindex`th parent of the current environment.

If `<a>` is not a boolean, behaviour is undefined.

### `stp.f`: store number into (parent) environment

Format: `0x35 <index: u8> <envindex: u8>` (3 bytes)

Stack before: …, `<a>: number` ■

Stack after: … ■

Pops `<a>` off the stack, and stores `<a>` into index `index` in the `envindex`th parent of the current environment.

If `<a>` is not a number, behaviour is undefined.

### `lda.g`: load boxed value from array

Format: `0x36`

Stack before: …, `<array>: boxed (array)`, `<index>: number` ■

Stack after: …, `<value>: boxed` ■

Pops `index` and `array` off the stack.

If `index` is a (non-boolean) integer in range (see [PVML Specification](specification.md)'s "Arrays"
section for the exact range and negative-index wraparound rule), pushes the value at that index in
`array` onto the stack.

Otherwise, a fault occurs — a boolean or non-integer index, or an out-of-range one, faults rather
than reading back `undefined` or auto-growing.

Behaviour is undefined if the value at index `index` in array is not a boxed value.

`array` may also be a string, in which case this indexes by Unicode code point (not UTF-8
byte or UTF-16 code unit) and pushes back a single-code-point string.

### `lda.b`: load boolean from array

Format: `0x37`

Stack before: …, `<array>: boxed (array)`, `<index>: number` ■

Stack after: …, `<value>: boolean` ■

Pops `index` and `array` off the stack.

If `index` is a valid in-range integer index (see `lda.g` above), pushes the value at that index in `array` onto the stack.

Otherwise, a fault occurs.

Behaviour is undefined if the value at index `index` in array is not a boolean.

### `lda.f`: load number from array

Format: `0x38`

Stack before: …, `<array>: boxed (array)`, `<index>: number` ■

Stack after: …, `<value>: number` ■

Pops `index` and `array` off the stack.

If `index` is a valid in-range integer index (see `lda.g` above), pushes the value at that index in `array` onto the stack.

Otherwise, a fault occurs.

Behaviour is undefined if the value at index `index` in array is not a number.

### `sta.g`: store boxed value into array

Format: `0x39`

Stack before: …, `<array>: boxed (array)`, `<index>: number`, `<value>: boxed` ■

Stack after: … ■

Pops `value`, `index` and `array` off the stack.

If `index` is a valid in-range integer index (see `lda.g` above), stores `value` into that index in `array`.

Otherwise, a fault occurs — including for an index one-past-the-end or beyond, with the assignment-specific "list assignment index out of range" fault (distinct from `lda.g`'s read-side wording); assignment never auto-grows the array.

Behaviour is undefined if `value` is not a boxed value.

### `sta.b`: store boolean into array

Format: `0x3A`

Stack before: …, `<array>: boxed (array)`, `<index>: number`, `<value>: boolean` ■

Stack after: … ■

Pops `value`, `index` and `array` off the stack.

If `index` is a valid in-range integer index (see `lda.g` above), stores `value` into that index in `array`.

Otherwise, a fault occurs — see `sta.g` above for the assignment-specific out-of-range wording; assignment never auto-grows the array.

Behaviour is undefined if `value` is not a boolean.

### `sta.f`: store number into array

Format: `0x3B`

Stack before: …, `<array>: boxed (array)`, `<index>: number`, `<value>: number` ■

Stack after: … ■

Pops `value`, `index` and `array` off the stack.

If `index` is a valid in-range integer index (see `lda.g` above), stores `value` into that index in `array`.

Otherwise, a fault occurs — see `sta.g` above for the assignment-specific out-of-range wording; assignment never auto-grows the array.

Behaviour is undefined if `value` is not a number.

### `br.t`: branch if true

Format: `0x3C <offset>` (5 bytes)

Stack before: …, `<condition>: boolean` ■

Stack after: … ■

Pops `condition` off the stack.

If `condition` is a boolean and is true, skips `offset` bytes starting from after the current instruction. That is, `br.t 0` is a no-op.

Note that `offset` can be negative.

If `condition` is a boolean and is false, does nothing.

Otherwise, a fault occurs.

### `br.f`: branch if false

Format: `0x3D <offset>` (5 bytes)

Stack before: …, `<condition>: boolean` ■

Stack after: … ■

Pops `condition` off the stack.

If `condition` is a boolean and is false, skips `offset` bytes starting from after the current instruction. That is, `br.f 0` is a no-op.

Note that `offset` can be negative.

If `condition` is a boolean and is true, does nothing.

Otherwise, a fault occurs.

### `br`: branch

Format: `0x3E <offset>` (5 bytes)

Does not modify the stack.

Skips `offset` bytes starting from after the current instruction. That is, `br 0` is a no-op.

Note that `offset` can be negative.

### `jmp`: jump

Format: `0x3F <address>` (5 bytes)

Jumps to `address`. Note: the current environment and stack are unchanged.

The py-slang compiler does not emit this instruction, and neither its assembler nor `PVMLInterpreter` implements it.

### `call`: call function

Format: `0x40 <numargs: u8>` (2 bytes)

Stack before: …, `<f>: boxed (function)`, `<a1>`, `<a2>`, …, `<aN>` ■

Stack after: …, `<r>` ■

Pops the arguments to be passed to the function off the stack in reverse order, followed by the function to be called. That is, pop the last argument, followed by the second last, and so on, until the first argument, then the function.

Calls the function, and then pushes the return value of the function onto the stack.

The type of arguments to be popped, and the type of the return value, is determined by the function header as referred to by the function object.

Behaviour is undefined if arguments on the stack are of different types compared to the types specified in the function header.

If the function header's rest-parameter flag is unset (see [PVML Specification](specification.md)'s \`Function\`
structure), a fault occurs if `<numargs>` is different from the number of arguments
expected by the function. If the flag *is* set, a fault occurs only if `<numargs>` is
*less than* the function's fixed argument count — any number of arguments at or above that count
is accepted, with every argument beyond the fixed ones collected into an array bound to the
function's last argument slot (see "Rest parameters" below).

### `call.t`: tail call function

Format: `0x41 <numargs: u8>` (2 bytes)

Stack before: …, `<f>: boxed (function)`, `<a1>`, `<a2>`, …, `<aN>` ■

Stack after: (the stack is destroyed)

Pops the arguments to be passed to the function off the stack in reverse order, followed by the function to be called. That is, pop the last argument, followed by the second last, and so on, until the first argument, then the function.

Calls the function. The return value of the callee function will become the return value of the current function, and execution returns to the caller of the current function.

The type of arguments to be popped, and the type of the return value, is determined by the function header as referred to by the function object.

Behaviour is undefined if arguments on the stack are of different types compared to the types specified in the function header.

The arity-fault condition is identical to `call`'s above, including the rest-parameter
case.

### `call.p`: call primitive function

Format: `0x42 <id: u8> <numargs: u8>` (3 bytes)

Stack before: …, `<a1>`, `<a2>`, …, `<aN>` ■

Stack after: …, `<r>` ■

Pops the arguments to be passed to the function off the stack in reverse order. That is, pop the last argument, followed by the second last, and so on, until the first argument.

Calls the primitive function with the given `id`, and then pushes the return value of the function onto the stack.

The types of the arguments are as specified in the list of primitive functions.

Behaviour is undefined if arguments on the stack are of different types compared to the specified types.

### `call.t.p`: tail call primitive function

Format: `0x43 <id: u8> <numargs: u8>` (3 bytes)

Stack before: …, `<a1>`, `<a2>`, …, `<aN>` ■

Stack after: (the stack is destroyed)

Pops the arguments to be passed to the function off the stack in reverse order. That is, pop the last argument, followed by the second last, and so on, until the first argument.

Calls the primitive function with the given `id`. The return value of the primitive function will become the return value of the current function, and execution returns to the caller of the current function.

The types of the arguments are as specified in the list of primitive functions.

Behaviour is undefined if arguments on the stack are of different types compared to the specified types.

### `call.v`: call VM-internal function/native function

Format: `0x44 <id: u8> <numargs: u8>` (3 bytes)

Stack before: …, `<a1>`, `<a2>`, …, `<aN>` ■

Stack after: …, `<r>` ■

Pops the arguments to be passed to the function off the stack in reverse order. That is, pop the last argument, followed by the second last, and so on, until the first argument.

Calls the VM-internal function with the given `id`, and then pushes the return value of the function onto the stack.

VM-internal functions are specified by the VM implementation.

Behaviour is undefined if arguments on the stack are of different types compared to the specified types.

`PVMLInterpreter` does not implement this instruction: it serves the functions of a device, such as an EV3, on native Pynter.

### `call.t.v`: tail call VM-internal function/native function

Format: `0x45 <id: u8> <numargs: u8>` (3 bytes)

Stack before: …, `<a1>`, `<a2>`, …, `<aN>` ■

Stack after: (the stack is destroyed)

Pops the arguments to be passed to the function off the stack in reverse order. That is, pop the last argument, followed by the second last, and so on, until the first argument.

Calls the VM-internal function with the given `id`. The return value of the VM-internal function will become the return value of the current function, and execution returns to the caller of the current function.

VM-internal functions are specified by the VM implementation.

Behaviour is undefined if arguments on the stack are of different types compared to the specified types.

`PVMLInterpreter` does not implement this instruction: it serves the functions of a device, such as an EV3, on native Pynter.

### `ret.g`: return boxed value

Format: `0x46`

Stack before: …, `<retval>: boxed` ■

Stack after: (the stack is destroyed)

Pops `retval` off the stack. Makes `retval` the return value of the current function, and returns execution to the caller of the current function.

Behaviour is undefined if `retval` is not a boxed value.

### `ret.f`: return number

Format: `0x47`

Stack before: …, `<retval>: number` ■

Stack after: (the stack is destroyed)

Pops `retval` off the stack. Makes `retval` the return value of the current function, and returns execution to the caller of the current function.

Behaviour is undefined if `retval` is not a number.

### `ret.b`: return boolean

Format: `0x48`

Stack before: …, `<retval>: boolean` ■

Stack after: (the stack is destroyed)

Pops `retval` off the stack. Makes `retval` the return value of the current function, and returns execution to the caller of the current function.

Behaviour is undefined if `retval` is not a boolean.

### `ret.u`: return undefined

Format: `0x49`

Stack before: … ■

Stack after: (the stack is destroyed)

Makes `undefined` the return value of the current function, and returns execution to the caller of the current function.

### `ret.n`: return null

Format: `0x4A`

Stack before: … ■

Stack after: (the stack is destroyed)

Makes `null` the return value of the current function, and returns execution to the caller of the current function.

### `dup`: duplicate top of stack

Format: `0x4B`

Stack before: … `<value>` ■

Stack after: … `<value>`, `<value>` ■

Pushes a copy of the topmost value on the stack onto the stack.

A fault occurs if the stack is full, or the stack is empty.

### `newenv`: create new environment

Format: `0x4C <size: u8>` (2 bytes)

Does not modify the stack.

Creates a new environment whose parent is the current environment and with `size` entries. Sets the current environment to the new environment.

The py-slang compiler does not emit this instruction, and `PVMLInterpreter` ignores it.

### `popenv`: pop environment

Format: `0x4D`

Does not modify the stack.

Sets the current environment to be the parent of the current environment.

The py-slang compiler does not emit this instruction, and `PVMLInterpreter` ignores it.

## PVML-specific extensions

These instructions serve features of Python that the Source Virtual Machine Language has no equivalent for. Native Pynter, which supports SICPy §3 only, implements the opcodes up to `PYNTER_OPCODE_MAX` (`0x56`) and those listed in `PYNTER_ADDITIONAL_SUPPORTED_OPCODES` (both in `src/engines/pvml/opcodes.ts`): `floordiv.g`, `floordiv.f`, `newiter`, `for.iter`, `pow.g` and `lgc.c`. The other opcodes are executed only by py-slang's TypeScript `PVMLInterpreter`, and the assembler (`src/engines/pvml/pvml-assembler.ts`) refuses to encode those that have no native representation.

Two further boxed value types appear below: an arbitrary-precision **int** (a bigint, distinct from the boxed integer and number types above), which only the TypeScript interpreter has, and a **complex** number (a pair of a real and an imaginary part), which both have.

### `eq.p`: identity equality (`is`)

Format: `0x55`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack, then pushes `<c> = <a> is <b>` — JS reference/value identity (`===`) on the interpreter's own value representation, *not* the same comparison as `eq.g`/`eq.f`/`eq.b` (which compare by value for numbers/strings/booleans). Implemented natively by Pynter.

### `neq.p`: identity inequality (`is not`)

Format: `0x56`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boolean` ■

Pops `<a>` and `<b>` off the stack, then pushes `<c> = <a> is not <b>`. Implemented natively by Pynter.

### `floordiv.g`: floor divide, boxed operands (`//`)

Format: `0x57`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boxed` ■

Pops `<a>` and `<b>` off the stack. If both are numeric, pushes their floor-divided quotient `<c> = <a> // <b>`. Otherwise, a fault occurs. Implemented natively by Pynter.

### `floordiv.f`: floor divide, number operands (`//`)

Format: `0x58`

Stack before: …, `<a>: number`, `<b>: number` ■

Stack after: …, `<c>: number` ■

Pops `<a>` and `<b>` off the stack, then pushes `<c> = floor(<a> / <b>)`. A fault occurs if `<b>` is zero (division by zero). Implemented natively by Pynter — see `floordiv.g` above.

### `newiter`: create iterator

Format: `0x59`

Stack before: …, `<iterable>: boxed (array or iterator)` ■

Stack after: …, `<iter>: iterator` ■

Pops `<iterable>` off the stack. If it is an array, pushes a new list iterator over it. If it is already an iterator (e.g. one produced by `range()`), pushes it back unchanged. Otherwise, a fault occurs. Used to set up a `for` loop; paired with `for.iter` below. Iterators are an interpreter-internal value with no boxed/unboxed distinction of their own. Implemented natively by Pynter (`op_new_iter`), alongside `range()`'s own native primitive.

### `for.iter`: advance iterator or branch

Format: `0x5A <offset>` (5 bytes)

Stack before: …, `<iter>: iterator` ■

Stack after (more elements): …, `<iter>: iterator`, `<value>: boxed` ■

Stack after (exhausted): … ■

Peeks (does not pop) the iterator on top of the stack. If it has a next element, pushes that element on top of the (still-present) iterator and continues to the next instruction. If it is exhausted, pops the iterator off the stack and skips `offset` bytes starting from after the current instruction (same offset convention as `br`). Implemented natively by Pynter (`op_for_iter`) — see `newiter` above.

### `eq.g12` / `neq.g12` / `lt.g12` / `gt.g12` / `le.g12` / `ge.g12`: §1/§2 comparisons

Format: `eq.g12 0x5B`, `neq.g12 0x5C`, `lt.g12 0x5D`, `gt.g12 0x5E`, `le.g12 0x5F`, `ge.g12 0x60`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boolean` ■

The SICPy §1/§2-restricted counterparts of `eq.g`/`neq.g`/`lt.g`/`gt.g`/`le.g`/`ge.g` above: boolean operands (and, for `eq.g12`/`neq.g12` specifically, function operands too) are rejected with a fault outright, rather than the unqualified opcodes' §3/§4 behaviour of letting a boolean participate as the integer it is. The PVML compiler picks between the qualified and unqualified opcode at compile time based on which SICPy chapter it's compiling for, so the interpreter never needs a runtime "which chapter is this" check. Otherwise behaves exactly like the corresponding unqualified opcode (numeric operands compare by value, strings by lexicographic order). Browser-pathway only — the native Pynter pathway is permanently restricted to §3, so it never needs these.

### `ldgg`: load boxed value from global (name-indexed) environment

Format: `0x61 <address>` (5 bytes)

Stack before: … ■

Stack after: …, `<a>: boxed` ■

Pushes the value bound to the name at the given string-table `<address>` in the interpreter's global environment. Unlike `ldl.g`/`ldp.g`, which read a fixed-size, index-addressed environment slot known entirely at compile time, this looks the name up in a dynamically-growable, name-keyed store (`PVMLInterpreter`'s `globalEnv`) — needed because SICPy's module/global scope can gain new names at any time (a `global x` declaration with no top-level assignment; a later REPL chunk defining a name an earlier compilation had no slot for). Opt-in at the compiler level (`PVMLCompiler`'s `useGlobalMap`, off by default); only `PyPvmlEvaluator1..4`'s incremental/persistent browser-REPL use case turns it on — every other consumer, including native Pynter, keeps using the plain slot-based `ldl.g`/`ldp.g` module environment. Browser-pathway only; the assembler refuses to encode it even for a browser-only binary, since it has no native representation at all.

### `stgg`: store boxed value into global (name-indexed) environment

Format: `0x62 <address>` (5 bytes)

Stack before: …, `<a>: boxed` ■

Stack after: … ■

Pops `<a>` off the stack and binds it to the name at the given string-table `<address>` in the interpreter's global environment, creating the binding if it doesn't already exist. See `ldgg` above. Browser-pathway only; the assembler refuses to encode it.

### `lgc.bi`: load boxed constant arbitrary-precision integer

Format: `0x63 <address>` (5 bytes)

Stack before: … ■

Stack after: …, `<value>: boxed (int)` ■

Pushes the arbitrary-precision integer literal at the given bigint-constant-pool `<address>` onto the stack (same encoding pattern as `lgc.s`'s string-table address). Distinguishes Python's genuine, unbounded `int` from the boxed `number`/`lgc.i` family above, which are ordinary JS doubles and lose precision beyond 2^53. Browser-pathway only; the assembler refuses to encode it, since native Pynter has no arbitrary-precision integers: its ints have 32 bits, or 21 when it is built with `PYNTER_NANBOX32`.

### `lgc.c`: load boxed constant complex number

Format: `0x64 <real: f64> <imag: f64>` (17 bytes)

Stack before: … ■

Stack after: …, `<value>: boxed (complex)` ■

Pushes the complex-number literal `<real> + <imag>j` onto the stack. Implemented natively
by Pynter, which allocates a `{real, imag}` object on the heap (see [PVML Specification](specification.md)'s "Complex numbers" section). Unlike the operand of `lgc.bi` and `lgc.s`, which is a constant-pool `<address>`, the two float64 components are inlined in the instruction stream, as for `lgc.f64`. Pynter built with `PYNTER_NANBOX32` keeps them in single precision.

### `pow.g`: exponentiate, boxed operands (`**`)

Format: `0x65`

Stack before: …, `<a>: boxed`, `<b>: boxed` ■

Stack after: …, `<c>: boxed` ■

Pops `<a>` and `<b>` off the stack. If both are numeric (int, float, or complex), pushes `<c> = <a> ** <b>`. Otherwise, a fault occurs. Unlike the `*.g12` comparison family above, there is no chapter-restricted variant: `**` has no boolean-exclusion rule distinguishing §1/§2 from §3/§4. Implemented natively by Pynter for int, float and complex operands alike.

### `call.a`: call function with runtime-length argument array

Format: `0x66`

Stack before: …, `<f>: boxed (function)`, `<args>: boxed (array)` ■

Stack after: …, `<r>` ■

Pops `<args>`, then `<f>`, off the stack. Calls `<f>` with `<args>`'s elements as its argument list, in order, then pushes the return value. Unlike `call`, whose argument count is a fixed operand byte baked in at compile time, `call.a` takes its argument list from an already-constructed runtime array — needed for call-site argument spreading (`f(*xs)`), where the number of arguments isn't known until runtime. The compiler builds `<args>` immediately before this instruction by concatenating each call argument (spread or plain) into one array; see `PVMLCompiler.compileSpreadCall`. Deliberately not a "dynamic-count mode" on `call` itself, since that opcode is shared with native Pynter and its semantics can't change. Nullary: unlike every other `call*` opcode, it has no operand at all, since both the callee and the full argument list are already runtime stack values by the time it executes. Browser-pathway only; the assembler refuses to encode it, since native Pynter has no representation for a runtime-variable-arity call.

### `call.t.a`: tail call function with runtime-length argument array

Format: `0x67`

Stack before: …, `<f>: boxed (function)`, `<args>: boxed (array)` ■

Stack after: (the stack is destroyed)

Tail-call counterpart of `call.a`, exactly as `call.t` is to `call`: the callee's return value becomes the return value of the current function, reusing the current call frame instead of growing the call stack. See `call.a` above and "Tail-call optimization" below. Browser-pathway only; the assembler refuses to encode it.

### Tail-call optimization

`call.t`/`call.t.p` (and, for the browser pathway, `call.t.a`) are chosen by the compiler, not detected at runtime: `PVMLCompiler.compileTail` emits the tail-call opcode instead of the ordinary one exactly when compiling the direct, unwrapped value of a `return` statement (recursively through both branches of a ternary, since whichever branch actually executes is equally the last thing the function does) — never for a call that merely *appears inside* a tail-position expression, e.g. `g(x)` in `return f(g(x))`, or `f(x)` in `return f(x) + 1`, neither of which are themselves in tail position. This is unlike the CSE machine, which has no separate compile pass and instead detects tail position dynamically, at run time, from the shape of its control stack.

Native Pynter's own VM (`vm.c`'s `op_call`/`op_call_t` handler) implements `call.t`/`call.t.p`: on a tail call, it destroys the caller's stack frame *before* creating the callee's, so a tail-recursive SICPy program runs in constant stack space regardless of recursion depth, on every PVML pathway (`PyPvmlEvaluator1..4`, `PyPvmlPynterEvaluator`, and both the `--engine pvml`/`--engine pynter` CLI paths).

### Rest parameters

`def f(a, *rest): ...` needs no new opcode — it's represented entirely by a flag in the
callee's function header (see [PVML Specification](specification.md)'s \`Function\` structure) and handled by the
existing `new.c`/`call`/`call.t` machinery: the compiler emits the
same `NEWA`/`STAG`-based construction on both the browser pathway and native
Pynter, and the callee's own arity check (see `call` above) changes from "exactly
`numargs`" to "at least the fixed argument count." This is implemented identically on
`PVMLInterpreter` and native Pynter, unlike call-site argument *spreading*
(`call.a`/`call.t.a` below), which remains browser-pathway-only — a rest
**parameter** (the callee side) and a spread **argument** (the caller side, \`f(\*xs)\`) are
different features that happen to share the \`\*\` syntax.

## Primitive functions

`call.p` and `call.t.p` name a primitive function by its index. The indices are in `PRIMITIVE_FUNCTIONS`
(`src/engines/pvml/primitives.ts`); those that native Pynter has match its `sivmfn_primitives[]` table.
