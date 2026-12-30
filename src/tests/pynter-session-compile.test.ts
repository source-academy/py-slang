import { PYNTER_OPCODE_MAX } from "../engines/pvml/opcodes";
import { assemble } from "../engines/pvml/pvml-assembler";
import { PVMLCompiler } from "../engines/pvml/pvml-compiler";
import { parse } from "../parser/parser-adapter";
import { analyzeWithEnvironments } from "../resolver";
import math from "../stdlib/math";
import misc from "../stdlib/misc";

function compile(script: string, slots: ReadonlyMap<string, number>) {
  const source = script + "\n";
  const ast = parse(source);
  const { errors, environments } = analyzeWithEnvironments(
    ast,
    source,
    3,
    [misc, math],
    [],
    [...slots.keys()],
  );
  expect(errors).toEqual([]);
  const compiler = PVMLCompiler.fromProgram(ast, 3, environments, false, true);
  compiler.useGlobalSlots(slots);
  const program = compiler.compileProgram(ast);
  return { program, slots: compiler.getGlobalSlots() };
}

describe("the global slots of a Pynter session", () => {
  test("a name keeps its slot, and a new name takes a free one", () => {
    const first = compile("x = 1\ny = 2", new Map());
    const second = compile("z = y\ny = x", first.slots);

    expect(second.slots.get("x")).toBe(first.slots.get("x"));
    expect(second.slots.get("y")).toBe(first.slots.get("y"));
    expect(new Set(second.slots.values()).size).toBe(3);
  });

  test("a temporary does not keep its slot", () => {
    const { slots } = compile("for i in range(3):\n    pass", new Map());

    expect([...slots.keys()]).toEqual(["i"]);
  });

  test("more globals than an environment can index is an error", () => {
    const script = Array.from({ length: 256 }, (_, i) => `x${i} = 0`).join("\n");

    expect(() => compile(script, new Map())).toThrow(/Too many variables/);
  });
});

describe("assembling for a place in a session's buffer", () => {
  test("the entry point and the addresses of functions and strings count from the buffer", () => {
    const { program } = compile('def f():\n    return "a"\nf()', new Map());
    const at0 = new DataView(assemble(program, PYNTER_OPCODE_MAX).buffer);
    const at64 = new DataView(assemble(program, PYNTER_OPCODE_MAX, 64).buffer);

    expect(at64.byteLength).toBe(at0.byteLength);
    const entry = (view: DataView) => view.getUint32(8, true);
    expect(entry(at64)).toBe(entry(at0) + 64);
    // Every other difference is an address too: of the function, and of the string.
    const moved = [];
    for (let i = 0; i + 4 <= at0.byteLength; i++) {
      if (at0.getUint8(i) !== at64.getUint8(i)) {
        moved.push(at64.getUint32(i, true) - at0.getUint32(i, true));
        i += 3;
      }
    }
    expect(moved).toEqual([64, 64, 64]);
  });
});
