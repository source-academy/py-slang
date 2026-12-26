import type { MappedSource, OriginalPosition } from "../modules/mappedSource";

/** A diagnostic's semantic message and either character offsets or line/column coordinates. */
export type RawSourceDiagnostic =
  | { message: string; start: number; end: number }
  | { message: string; line: number; column: number; endLine?: number; endColumn?: number };

/** The source retained by a compiled chunk or a file that failed before bundling. */
export interface DiagnosticSource {
  map: MappedSource;
  bundled: boolean;
  originalFileName?: string;
  generatedFailure?: true;
}

/** Original-file diagnostic data; editor coordinates are absent when that editor contains a different file. */
export interface SourceDiagnostic {
  name: string;
  message: string;
  origin: "original" | "generated" | "unavailable";
  fileName?: string;
  line?: number;
  column?: number;
  editorLine?: number;
  editorColumn?: number;
}

interface ErrorSource {
  source: DiagnosticSource;
  fallback?: { start: number; end: number };
}

const sources = new WeakMap<object, ErrorSource>();

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

/** Keeps the closest exception context without changing the exception or retaining it after release. */
export function rememberDiagnosticSource(
  error: unknown,
  source: DiagnosticSource,
  fallback?: { start: number; end: number },
): void {
  if (record(error) && !sources.has(error)) sources.set(error, { source, fallback });
}

function rawDiagnostic(
  error: Record<string, unknown>,
  fallback?: ErrorSource["fallback"],
): RawSourceDiagnostic | undefined {
  const diagnostic = error.diagnostic;
  if (record(diagnostic) && typeof diagnostic.message === "string") {
    if (typeof diagnostic.start === "number" && typeof diagnostic.end === "number") {
      return { message: diagnostic.message, start: diagnostic.start, end: diagnostic.end };
    }
    if (typeof diagnostic.line === "number" && typeof diagnostic.column === "number") {
      return {
        message: diagnostic.message,
        line: diagnostic.line,
        column: diagnostic.column,
        endLine: typeof diagnostic.endLine === "number" ? diagnostic.endLine : undefined,
        endColumn: typeof diagnostic.endColumn === "number" ? diagnostic.endColumn : undefined,
      };
    }
  }
  if (fallback && typeof error.message === "string") return { message: error.message, ...fallback };
  return undefined;
}

function unavailable(name: string, message: string): SourceDiagnostic {
  return {
    name,
    message: `Original-file location is unavailable.\n${message}`,
    origin: "unavailable",
  };
}

function projected(
  name: string,
  message: string,
  start: OriginalPosition,
  end: OriginalPosition | undefined,
  activeFile: { fileName: string; source: string } | undefined,
): SourceDiagnostic {
  const line = start.source.split("\n")[start.line - 1] ?? "";
  const width =
    end?.fileName === start.fileName && end.line === start.line
      ? end.column - start.column
      : line.length - start.column;
  const hint =
    " ".repeat(start.column) + "^".repeat(Math.max(1, Math.min(width, line.length - start.column)));
  const detail = message.startsWith(`${name}: `) ? message.slice(name.length + 2) : message;
  return {
    name,
    message: `${name}: ${detail}\nFile ${JSON.stringify(start.fileName)}, line ${start.line}, column ${start.column + 1}\n${line}\n${hint}`,
    origin: "original",
    fileName: start.fileName,
    line: start.line,
    column: start.column,
    editorLine:
      start.fileName === activeFile?.fileName && start.source === activeFile.source
        ? start.line
        : undefined,
    editorColumn:
      start.fileName === activeFile?.fileName && start.source === activeFile.source
        ? start.column
        : undefined,
  };
}

/** Projects a recorded error for display. Unlocated failures stay unlocated; generated support code has no editor position. */
export function projectSourceDiagnostic(
  error: unknown,
  activeFile?: { fileName: string; source: string },
  owner: unknown = error,
): SourceDiagnostic | undefined {
  if (!record(error)) return undefined;
  const context = sources.get(error) ?? (record(owner) ? sources.get(owner) : undefined);
  if (!context?.source.bundled) return undefined;
  const name = typeof error.name === "string" ? error.name : "Error";
  if (context.source.generatedFailure) {
    return {
      name,
      message: `Local-import support code could not be parsed: ${typeof error.message === "string" ? error.message : String(error)}`,
      origin: "generated",
    };
  }
  const raw = rawDiagnostic(error, context.fallback);
  if (!raw) {
    if (!context.source.originalFileName)
      return unavailable(name, typeof error.message === "string" ? error.message : String(error));
    const message = typeof error.message === "string" ? error.message : String(error);
    return {
      name,
      message: `File ${JSON.stringify(context.source.originalFileName)}\n${message}`,
      origin: "original",
      fileName: context.source.originalFileName,
      line:
        typeof error.line === "number" && Number.isInteger(error.line) && error.line > 0
          ? error.line
          : undefined,
    };
  }
  const map = context.source.map;
  let start: OriginalPosition | undefined;
  let end: OriginalPosition | undefined;
  let line: number;
  if ("start" in raw) {
    if (
      !Number.isInteger(raw.start) ||
      !Number.isInteger(raw.end) ||
      raw.start < 0 ||
      raw.end < raw.start ||
      raw.end > map.text.length
    )
      return unavailable(name, raw.message);
    start = map.positionAt(raw.start);
    end = map.positionAt(raw.end, "end");
    line = map.text.slice(0, raw.start).split("\n").length;
  } else {
    const lines = map.text.split("\n");
    if (
      !Number.isInteger(raw.line) ||
      !Number.isInteger(raw.column) ||
      raw.line < 1 ||
      raw.line > lines.length ||
      raw.column < 0 ||
      raw.column > lines[raw.line - 1].length
    )
      return unavailable(name, raw.message);
    start = map.locate(raw.line, raw.column);
    end = map.locate(raw.endLine ?? raw.line, raw.endColumn ?? raw.column, "end");
    line = raw.line;
  }
  return start
    ? projected(name, raw.message, start, end, activeFile)
    : {
        name,
        message: `Local-import support code (generated line ${line}): ${name}: ${raw.message}`,
        origin: "generated",
      };
}
