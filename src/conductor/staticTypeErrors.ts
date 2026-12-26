import type { SourceDiagnostic } from "../errors/sourceDiagnostics";
import { ErrorType } from "@sourceacademy/conductor/common";
import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import type { StaticTypeError } from "../typecheck/errors";
import { EvaluatorError } from "./errors";

class StaticTypeConductorError extends EvaluatorError {
  override readonly errorType = ErrorType.EVALUATOR_TYPE;
}

export function staticTypeConductorError(
  error: StaticTypeError,
  diagnostic?: SourceDiagnostic,
): EvaluatorError {
  return new StaticTypeConductorError(error, diagnostic);
}

export function sendStaticTypeErrors(
  conductor: IRunnerPlugin,
  errors: readonly StaticTypeError[],
  project?: (error: StaticTypeError) => SourceDiagnostic | undefined,
): void {
  for (const error of errors)
    conductor.sendError(staticTypeConductorError(error, project?.(error)).toData());
}
