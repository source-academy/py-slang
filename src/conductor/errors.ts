import type { SourceDiagnostic } from "../errors/sourceDiagnostics";
import { ConductorError } from "@sourceacademy/conductor/common";

/** Adapts runtime and resolver errors without losing their source locations. */
export class EvaluatorError extends ConductorError {
  line?: number;
  column?: number;
  fileName?: string;
  originalLine?: number;
  originalColumn?: number;

  constructor(e: unknown, diagnostic?: SourceDiagnostic) {
    const errorLike =
      typeof e === "object" && e !== null
        ? (e as { name?: unknown; message?: unknown })
        : undefined;
    super(
      diagnostic?.message ??
        (typeof errorLike?.message === "string" ? errorLike.message : String(e)),
    );
    this.name = typeof errorLike?.name === "string" ? errorLike.name : "Error";
    if (diagnostic) {
      this.name = diagnostic.name;
      this.fileName = diagnostic.fileName;
      this.originalLine = diagnostic.line;
      this.originalColumn = diagnostic.column;
      this.line = diagnostic.editorLine;
      this.column = diagnostic.editorColumn;
      return;
    }
    if (!errorLike) return;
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

  /** Returns plain data so worker transport keeps diagnostic fields and error classification. */
  toData(): ConductorError & {
    line?: number;
    column?: number;
    fileName?: string;
    originalLine?: number;
    originalColumn?: number;
  } {
    return {
      name: this.name,
      message: this.message,
      errorType: this.errorType,
      stack: this.stack,
      line: this.line,
      column: this.column,
      fileName: this.fileName,
      originalLine: this.originalLine,
      originalColumn: this.originalColumn,
    };
  }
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
