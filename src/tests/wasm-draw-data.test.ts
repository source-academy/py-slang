// draw_data on the WASM engine: the arguments reach the data visualizer as py2js values, with
// shared and cyclic structure kept, and the call returns its first argument.
import { createRefIdAllocator } from "@sourceacademy/runner-data-visualizer";
import { GenericDataHandler } from "../conductor/GenericDataHandler";
import { toDataVisualizerNodePy2Js } from "../conductor/dataVisualizer/toDataVisualizerNodePy2Js";
import { compileToWasmAndRun } from "../engines/wasm";
import { WASM_GROUPS } from "../engines/wasm/groups";
import type { PyValue } from "../engines/py2js/runtime";
import { WasmSession } from "../engines/wasm/session";

async function draw(code: string, chapter = 4) {
  const drawings: PyValue[][] = [];
  const session = new WasmSession(chapter, WASM_GROUPS[chapter], {
    dh: new GenericDataHandler(chapter),
    onCallLocation: () => undefined,
    setSource: () => undefined,
    dataVisualizer: { sendDrawing: values => drawings.push(values) },
  });
  const { prints, errors } = await session.runChunk(code, false, undefined);
  return { drawings, prints, errors };
}

test("draws every argument and returns the first", async () => {
  const { drawings, prints, errors } = await draw(
    "x = draw_data(llist(1, 'a'), 2.5, None, True, 3 + 4j)\nprint(head(x))\n",
  );
  expect(errors).toEqual([]);
  expect(prints).toEqual(["1"]);
  expect(drawings).toHaveLength(1);
  expect(drawings[0]).toEqual([[1n, ["a", null]], 2.5, null, true, expect.anything()]);
});

test("keeps shared structure and cycles as one object", async () => {
  const { drawings, errors } = await draw(
    "s = llist(1)\np = pair(s, s)\nc = pair(1, None)\nset_tail(c, c)\ndraw_data(p)\ndraw_data(c)\n",
  );
  expect(errors).toEqual([]);
  const [[shared], [cyclic]] = drawings as [PyValue[][], PyValue[][]];
  expect((shared as unknown[])[0]).toBe((shared as unknown[])[1]);
  expect((cyclic as unknown[])[1]).toBe(cyclic);
  const node = toDataVisualizerNodePy2Js(cyclic, createRefIdAllocator());
  expect(JSON.stringify(node)).toContain('"type":"ref"');
});

test("draws a closure as a function", async () => {
  const { drawings, errors } = await draw("draw_data(lambda x: x)\n");
  expect(errors).toEqual([]);
  expect(typeof drawings[0][0]).toBe("function");
});

test("headless, it returns its first argument and draws nothing", async () => {
  const { prints, errors } = await compileToWasmAndRun(
    "print(draw_data(llist(1, 2), 3))\nprint(is_pair(draw_data(pair(1, 2))))\n",
    false,
    { chapter: 2, groups: WASM_GROUPS[2] },
  );
  expect(errors).toEqual([]);
  expect(prints).toEqual(["[1, [2, None]]", "True"]);
});

test("is not defined in chapter 1", async () => {
  const { errors } = await compileToWasmAndRun("draw_data(1)\n", false, {
    chapter: 1,
    groups: WASM_GROUPS[1],
  });
  expect(errors).not.toEqual([]);
});
