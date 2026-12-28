import type { IChannel, IConduit } from "@sourceacademy/conductor/conduit";
import { TYPE_WARNINGS_CHANNEL_ID } from "@sourceacademy/common-type-warnings";
import { TypeWarningsPlugin } from "../conductor/plugins/TypeWarningsPlugin";

describe("TypeWarningsPlugin", () => {
  test("sends the warnings of a chunk over its channel, and an empty list to clear them", () => {
    const sent: unknown[] = [];
    const channel = {
      send: (m: unknown) => sent.push(m),
      subscribe: () => undefined,
    } as unknown as IChannel<never>;
    const plugin = new TypeWarningsPlugin({} as IConduit, [channel]);
    const warning = {
      severity: "warning" as const,
      message: "Type warning: x",
      original: "x",
      line: 2,
      column: 0,
      endLine: 2,
      endColumn: 1,
    };

    plugin.publish("x = 1\n", [warning]);
    plugin.publish("x = 2\n", []);

    expect(TypeWarningsPlugin.channelAttach).toEqual([TYPE_WARNINGS_CHANNEL_ID]);
    expect(sent).toEqual([
      { type: "warnings", source: "x = 1\n", warnings: [warning] },
      { type: "warnings", source: "x = 2\n", warnings: [] },
    ]);
  });

  test("hands the text that the editor asks to check to the handler, and ignores other messages", () => {
    let listener: (message: unknown) => void = () => undefined;
    const channel = {
      send: () => undefined,
      subscribe: (fn: (message: unknown) => void) => {
        listener = fn;
      },
    } as unknown as IChannel<never>;
    const plugin = new TypeWarningsPlugin({} as IConduit, [channel]);
    const asked: string[] = [];
    listener({ type: "check", source: "before a handler\n" });
    plugin.onCheck(source => asked.push(source));
    listener({ type: "check", source: "x = 1\n" });
    listener({ type: "check", source: 5 });
    listener({ type: "warnings", source: "x = 1\n", warnings: [] });
    expect(asked).toEqual(["x = 1\n"]);
  });
});
