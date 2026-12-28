import {
  isTypeCheckRequest,
  TYPE_WARNINGS_CHANNEL_ID,
  type TypeCheckRequest,
  type TypeWarningsMessage,
} from "@sourceacademy/common-type-warnings";
import type { IChannel, IConduit, IPlugin } from "@sourceacademy/conductor/conduit";
import type { TypeDiagnostic } from "../../typecheck";

/** Carries the warnings of the type check of Full Python (src/typecheck/full-checker.ts) to the editor. */
export class TypeWarningsPlugin implements IPlugin {
  readonly id: string = "__type_warnings_runner";
  static readonly channelAttach = [TYPE_WARNINGS_CHANNEL_ID];
  private readonly channel: IChannel<TypeWarningsMessage | TypeCheckRequest>;
  private checkHandler?: (source: string) => void;

  constructor(_conduit: IConduit, [channel]: IChannel<TypeWarningsMessage | TypeCheckRequest>[]) {
    this.channel = channel;
    channel.subscribe(message => {
      if (isTypeCheckRequest(message)) {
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
