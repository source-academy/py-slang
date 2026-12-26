import type { IChannel, IConduit } from "@sourceacademy/conductor/conduit";
import {
  TYPE_WARNINGS_CHANNEL_ID,
  TypeWarningsPlugin,
} from "../conductor/plugins/TypeWarningsPlugin";

describe("TypeWarningsPlugin", () => {
  test("sends the warnings of a chunk over its channel, and an empty list to clear them", () => {
    const sent: unknown[] = [];
    const channel = { send: (m: unknown) => sent.push(m) } as unknown as IChannel<never>;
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
});
