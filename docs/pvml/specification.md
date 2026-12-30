# Python Virtual Machine Language

The Python Virtual Machine Language defines a virtual machine with a set of instructions,
and an associated JSON assembly and binary format. It is derived from the
[Source Virtual Machine Language](https://github.com/source-academy/sinter/blob/main/docs/svml-specification.md), which
[Sinter](https://github.com/source-academy/sinter) executes; PVML is executed by the TypeScript interpreter of py-slang and by
[Pynter](https://github.com/source-academy/pynter). See also the [instruction set](instruction-set.md) and the
[compiler and interpreter](compiler.md).

It is intended as a compilation target for SICPy that is suitable
not only for efficient execution on normal PCs, but also low-power machines like
microcontrollers (e.g. Arduino).

## VM structure

### Function definitions

All code in a PVM program exists within functions. A function (distinct from a
function value) consists of

- the stack size for the function (number of entries)
- the environment size for the function (number of entries)
- the number of arguments expected by the function, which must be less than or equal to the environment size for the function
- a rest-parameter flag: if set, the last of the function's arguments is a rest parameter, collecting
  every argument beyond the fixed ones into an array (see the `Function` binary structure below);
  the function then accepts *at least* rather than *exactly* the given number of arguments
- the function's code

### Programs

A PVM program consists of functions. One function is designated as the entry
point of the program.

### Execution

Execution of a program begins by calling the entry point with zero arguments.
The result of the program is then the value returned from the entry point
function. (This avoids having special instructions to start and end a program.)

Instructions are executed sequentially, unless an instruction that transfers
execution to another location in the program is executed.

#### Calling convention

Functions are called using the `call` or `call.t` instructions. When a function
is called,

1. the arguments are popped off the caller's stack, as detailed in the entries for the `call` and `call.t` instructions
1. a new frame is created, based on the information in the function's header
1. the arguments passed by the caller are inserted into the new environment, with the first argument in slot 0 of the environment, the second in slot 1, and so on — unless the function's rest-parameter flag is set (see the `Function` structure below), in which case only the fixed arguments are bound this way, and every argument from that point on is instead collected into a single array bound to the last slot
1. execution is transferred to the first instruction of the function

When a function returns,

1. the function's return value is pushed onto the stack of the caller, as detailed in the entries for the `call` and `call.t` instructions
1. execution returns to the instruction in the caller immediately after the `call` or `call.t` instruction

#### Faults

Some instructions may produce faults. When a fault occurs, execution halts.

Implementations are recommended to track the reason for a fault, and provide
some mechanism for debugging a fault (such as providing a stack trace, etc).

Faults are documented within each instruction's entry.

### Frames

A frame consists of an operand stack (hereafter referred to as just a stack)
and an environment.

A frame is created each time a function is called. When the function returns,
its stack is destroyed; its environment may persist if there are new function
values created that refer to its environment as their parent environment.

#### Values in stacks and environments

All PVM instructions do one of the following:

- load values from an environment onto the executing function's environment
- store values into an environment from the stack
- operate on values on the stack only

All values on stacks and in environments are either booleans, numbers, or boxed
values (which may be any of the 8 PVM types, including booleans or numbers).
Implementations are not required to be able to differentiate booleans, numbers
or boxed values on stacks and in environments, but are required to track the
types of values stored within a boxed value; this is required to implement
instructions such as `add.g` that depend on the actual types of their operands.

#### Stack

A stack is used to store intermediate results and pass operands to
instructions.

When a function is called, an empty stack is created with size as specified in
the function's header.

Stacks are accessed in a strictly LIFO manner; all instructions only push or
pop from the top of the executing function's stack.

#### Environment

An environment is used to store local variables and function arguments.

When a function is called, a environment is created with size as specified in
the function's header. The arguments passed to the function are placed in the
first slots in the environment, with the first argument in slot 0, the second
in slot 1, and so on.

Environments are accessed only by the `ldl`, `ldp`, `stl` and `stp` instruction
families, which load and store values in environments.

### Data types

The PVM recognises these distinct types:

* undefined, a singleton
* null, also a singleton
* boolean, either `true` or `false`
* number
* string
* array
* function
* complex, a `{real, imaginary}` pair (see "Complex numbers" below)

#### Numbers

Implementations are recommended to implement number semantics following the
IEEE 754 double-precision floating point specification where possible. As an
allowance for platforms for which this would be too expensive, implementations
may implement number semantics following the single-precision floating point
specification instead.

#### Complex numbers

A complex value is a heap-allocated `{real, imaginary}` pair, distinct from the plain `number` type
above. The browser pathway (PVMLInterpreter) uses double-precision components, matching the CSE
machine's own complex-number support exactly; native Pynter's components have the precision of its `number` type: double precision by default, single precision
when it is built with `PYNTER_NANBOX32`. See the [instruction set](instruction-set.md)'s `lgc.c` entry for how a
complex literal is encoded on the wire.

#### Strings

Strings are arbitrary sequences of bytes (including the zero byte). PVM defines
no operations on strings other than concatenation, so character encoding does
not affect PVM string semantics.

#### Arrays

PVML arrays back Python's `list`, and follow Python's indexing and assignment.

An array's length is fixed at creation time (see `new.a`'s `<size>` operand in
[PVML Instruction Set](instruction-set.md)) and never auto-grows on assignment.

Valid indexes are `-length` to `length - 1` inclusive. A negative index wraps around
(`array[i] == array[i % length]`, using real modulo, not a sign-preserving one); any other index —
including any index at all into a zero-length array — faults:

- on read, with a "list index out of range" fault
- on write, with a "list assignment index out of range" fault

An index must be an integer; a boolean index faults ("list indices must be integers") even though a
boolean is numerically an int in every other context.

Arrays have a `length` property, accessed by the primitive function `array_length`.

Multiplying an array by an integer (`array * n` / `n * array`) produces a new array of the
original's elements repeated `n` times (or an empty array for `n <= 0`) — a *shallow* copy: each
repetition holds the same element references as the original, not copies of them. Multiplying an
array by a boolean or a non-integer faults.

#### Function values

A function value is a tuple consisting of a pointer to the function's location
in the program, and the environment in which the function value was created.

## Instruction set

See [the instruction set](instruction-set.md).

## Program representations

There are two standard representations of a PVML program. VM implementations
are free to accept the representation that works best for them.

### JSON assembly format

A program is an array consisting of two values:

- the index of the entry point function in the following array
- an array of functions

A function is an array consisting of four values:

- the stack size for the function, as a number
- the environment size for the function, as a number
- the number of arguments expected by the function, as a number
- the function's code, an array of instructions

An instruction is an array consisting of:

- the opcode in position 0
- any arguments which may include numbers, boolean values, or strings

For instructions `new.c` and `jmp` which take `<address>`es, an array consisting of the following is specified instead:

- the index of the function
- the index of the instruction in the function (for `jmp`; ignored and optional for `new.c`)

For instructions `br.t` and `br` which take `<offset>`s, a number specifying the number of _instructions_ to skip is specified instead.

As a TypeScript type definition:


```typescript
type Offset = number; // instructions to skip
type Address = [
    number, // function index
    Offset  // instruction index within function; optional
];
type Instruction = [
    number,                     // opcode
    number | boolean | string | // arguments
        Offset | Address
];
type PVMFunction = [
    number,         // stack size
    number,         // environment size
    number,         // number of arguments
    Instruction[]   // code
];
type Program = [
    number,         // index of entry point function
    PVMFunction[]
];
```

### Binary format

- There is no padding between any values unless explicitly specified.
- All instruction opcodes are one byte long.
- All values are in little-endian.
- We use the integer and float type names from Rust to denote operand types in instruction entries.
  - E.g. `u8` refers to an 8-bit unsigned integer; `i32` refers to a 32-bit signed integer; `f32` refers to a 32-bit (single-precision) floating point.
- An `address` is a 32-bit unsigned integer `u32` that refers to an offset from the start of the program.
- An `offset` is a 32-bit signed integer `i32` that refers to an offset from the start of the _next_ instruction.
- A structure _aligned to N bytes_ means:
  - if `address % N == 0`, then the structure may begin there
  - otherwise, skip `N - address % N` bytes, and then begin the structure

A program is a `Program`.

#### `Program` structure

| Field       | Type          |
| ----------- | ------------- |
| Header      | `Header`      |
| Constant    | `Constant[]`  |
| Alignment   | to 4-bytes    |
| Functions   | `Function[]`  |

Each `Constant` and `Function` is aligned to 4 bytes.

#### `Header` structure

| Field               | Type          |
| ------------------- | ------------- |
| Magic               | `u32`         |
| Major version       | `u16`         |
| Minor version       | `u16`         |
| Entry point         | `address`     |
| Constant pool count | `u32`         |

- Magic is the value `0x5005ACAD`
- The entry point must point to a `Function`

`Header` is 16 bytes.

#### `Constant` structure

Each `Constant` should be aligned to 4 bytes.

| Field               | Type            |
| ------------------- | --------------- |
| Type                | `u16`           |
| Length              | `u32`           |
| Data                | Depends on type |

`Constant` is `6 + Length` bytes.

##### String (type `1`)

| Field               | Type            |
| ------------------- | --------------- |
| Data                | `u8[]`          |

* The length of Data is equal to Length in the constant header.
* Data must be null-terminated; the null terminator should be included in its length.

String is the only constant type with a wire encoding today. A complex literal (`lgc.c`) is *not* a
`Constant` pool entry — its two components are inlined directly in the instruction stream instead
(see [PVML Instruction Set](instruction-set.md)'s `lgc.c` entry); an arbitrary-precision int literal (`lgc.bi`) has no
wire encoding at all, since the assembler refuses to encode that opcode in the first place.

#### `Function` structure

Each `Function` should be aligned to 4 bytes.

| Field               | Type            |
| ------------------- | --------------- |
| Stack size          | `u8`            |
| Environment size    | `u8`            |
| Number of arguments | `u8`            |
| Rest-parameter flag | `u8`            |
| Code                | `Instruction[]` |

The rest-parameter flag repurposes what was originally an always-zero alignment padding byte: `0`
means every argument is fixed (a `call`/`call.t` must supply exactly `Number of arguments`, as
below); `1` means the *last* of `Number of arguments` slots is a rest parameter (`def f(a, *rest)`)
— the caller must supply at least the fixed arguments (`Number of arguments - 1`), and the VM
collects every argument from that point on into a fresh array bound to the last slot. A caller may
supply any number of arguments at or above the fixed count; there is no fixed upper bound, so this
is not a "wider `numargs`" field but a genuinely variable-arity call.

#### `Instruction` structure

An instruction consists of the `u8` opcode plus any arguments. There is no
padding or alignment between arguments. Instructions are concatenated with no
padding or alignment between instructions.

For example, the following instructions

```
ldc.i 123
pop.f
```

should result in the following (hex) bytes:

```
01 7B 00 00 00 10
```
