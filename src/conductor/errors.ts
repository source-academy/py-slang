import { ConductorError } from "@sourceacademy/conductor/common";

/** Adapts runtime and resolver errors without losing their source locations. */
export class EvaluatorError extends ConductorError {
  line?: number;
  column?: number;

  constructor(e: unknown) {
    const errorLike =
      typeof e === "object" && e !== null
        ? (e as { name?: unknown; message?: unknown })
        : undefined;
    super(typeof errorLike?.message === "string" ? errorLike.message : String(e));
    this.name = typeof errorLike?.name === "string" ? errorLike.name : "Error";
    const se = errorLike as {
      location?: { start?: { line: number; column: number } };
      line?: unknown;
      col?: unknown;
    };
    if (se.location?.start) {
      this.line = se.location.start.line;
      this.column = se.location.start.column;
    } else if (typeof se.line === "number") {
      this.line = se.line;
      if (typeof se.col === "number") {
        this.column = se.col;
      }
    }
  }
}

/** `reported`, at the position of the error it stands for. */
export function atPositionOf<T extends ConductorError>(reported: T, cause: unknown): T {
  const { line, column } = new EvaluatorError(cause);
  return Object.assign(reported, { line, column });
}

export {
  ModuleInterfaceError,
  InvalidIdentifierError,
  InvalidTypeError,
  InvalidLengthError,
  InvalidIndexError,
  InvalidArityError,
  InvalidOpaqueUpdateError,
  InvalidArrayCreationError,
} from "../modules/errors";
