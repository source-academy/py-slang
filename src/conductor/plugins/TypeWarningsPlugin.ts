import type { IChannel, IConduit, IPlugin } from "@sourceacademy/conductor/conduit";
import type { TypeDiagnostic } from "../../typecheck";

/** The channel that the editor listens on: a host that does not attach to it never sees the warnings. */
export const TYPE_WARNINGS_CHANNEL_ID = "__type_warnings_channel__";

/** The web plugin that the runner asks the host to load, to receive the warnings. */
export const TYPE_WARNINGS_WEB_PLUGIN_ID = "__type_warnings_plugin_web";

/**
 * What the runner sends: the type warnings of the latest chunk (an empty list clears the earlier
 * ones), and the chunk. Lines count from 1, columns from 0, and a position is a position in that
 * chunk: an editor shows the warnings only while its text is `source`.
 */
export interface TypeWarningsMessage {
  type: "warnings";
  source: string;
  warnings: TypeDiagnostic[];
}

/**
 * What the editor may send: the text of the program, to be checked now without running it (while the
 * student types). The answer is a `TypeWarningsMessage` for that text.
 */
export interface TypeCheckRequest {
  type: "check";
  source: string;
}

/** Carries the warnings of the type check of Full Python (src/typecheck/full-checker.ts) to the editor. */
export class TypeWarningsPlugin implements IPlugin {
  readonly id: string = "__type_warnings_runner";
  static readonly channelAttach = [TYPE_WARNINGS_CHANNEL_ID];
  private readonly channel: IChannel<TypeWarningsMessage | TypeCheckRequest>;
  private checkHandler?: (source: string) => void;

  constructor(_conduit: IConduit, [channel]: IChannel<TypeWarningsMessage | TypeCheckRequest>[]) {
    this.channel = channel;
    channel.subscribe(message => {
      if (message.type === "check" && typeof message.source === "string") {
        this.checkHandler?.(message.source);
      }
    });
  }

  /** Sets what happens when the editor asks for a check of its text. */
  onCheck(handler: (source: string) => void): void {
    this.checkHandler = handler;
  }

  publish(source: string, warnings: TypeDiagnostic[]): void {
    this.channel.send({ type: "warnings", source, warnings });
  }
}
