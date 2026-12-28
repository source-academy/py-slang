import { DataType } from "@sourceacademy/conductor/types";
import { GenericDataHandler } from "../modules/dataHandler";
import { InvalidIndexError } from "../modules/errors";

test("compiled module diagnostics keep the source line and column", async () => {
  const handler = new GenericDataHandler(4);
  const source = "x = 1\n    out_of_bounds()\n";
  const start = source.indexOf("out_of_bounds");
  handler.setCurrentSource(source);
  handler.setCurrentCallLocation(start, source.indexOf(")") + 1);
  const array = await handler.array_make(DataType.NUMBER, 0, { type: DataType.NUMBER, value: 0 });
  try {
    await handler.array_get(array, 1);
    throw new Error("expected a module index error");
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidIndexError);
    expect(error).toMatchObject({ location: { start: { line: 2, column: 4 } } });
    expect((error as InvalidIndexError).message).toContain("out_of_bounds()");
  }
});

test.each([
  [NaN, 1],
  [0, Infinity],
  [0.5, 1],
  [0, 1.5],
  [-1, 1],
  [2, 1],
  [0, 100],
])("invalid offsets clear the previous module location: %p, %p", async (start, end) => {
  const handler = new GenericDataHandler(4);
  handler.setCurrentSource("out_of_bounds()\n");
  handler.setCurrentCallLocation(0, 15);
  handler.setCurrentCallLocation(start, end);
  const array = await handler.array_make(DataType.NUMBER, 0, { type: DataType.NUMBER, value: 0 });
  try {
    await handler.array_get(array, 1);
  } catch (error) {
    expect(error).toMatchObject({ location: { start: { line: -1, column: -1 } } });
    return;
  }
  throw new Error("expected a module index error");
});
