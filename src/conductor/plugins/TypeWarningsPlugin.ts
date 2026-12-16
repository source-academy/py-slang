import type { IChannel, IConduit, IPlugin } from "@sourceacademy/conductor/conduit";
import type { TypeDiagnostic } from "../../typecheck";

/** The channel that the editor listens on: a host that does not attach to it never sees the warnings. */
export const TYPE_WARNINGS_CHANNEL_ID = "__type_warnings_channel__";

/**
 * What the runner sends: the type warnings of the latest chunk (an empty list clears the earlier
 * ones). Lines count from 1, columns from 0, and a position is a position in that chunk.
 */
export interface TypeWarningsMessage {
  type: "warnings";
  warnings: TypeDiagnostic[];
}

/** Carries the warnings of the type check of Full Python (src/typecheck/full-checker.ts) to the editor. */
export class TypeWarningsPlugin implements IPlugin {
  readonly id: string = "__type_warnings_runner";
  static readonly channelAttach = [TYPE_WARNINGS_CHANNEL_ID];
  private readonly channel: IChannel<TypeWarningsMessage>;

  constructor(_conduit: IConduit, [channel]: IChannel<TypeWarningsMessage>[]) {
    this.channel = channel;
  }

  publish(warnings: TypeDiagnostic[]): void {
    this.channel.send({ type: "warnings", warnings });
  }
}
