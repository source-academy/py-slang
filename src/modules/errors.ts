import type { RawSourceDiagnostic } from "../errors/sourceDiagnostics";
import type { Identifier } from "@sourceacademy/conductor/types";
import type { Locatable } from "../errors";
import { createErrorIndicator, getFullLine, RuntimeSourceError } from "../errors";

export abstract class ModuleInterfaceError extends RuntimeSourceError {
  public readonly name: string;
  public readonly diagnostic?: RawSourceDiagnostic;

  public readonly expectedBehavior: boolean;

  constructor(
    name: string,
    node: Locatable | undefined,
    source: string | undefined,
    message: string,
    expectedBehavior: boolean,
  ) {
    super(node);
    this.name = name;
    this.expectedBehavior = expectedBehavior;
    const hint =
      `${name}: ${message}` +
      (this.expectedBehavior
        ? ""
        : "\nPlease report this error (along with the code sample) on EdStem.");
    if (node)
      this.diagnostic = {
        message: hint,
        start: node.startToken.indexInSource,
        end: node.endToken.indexInSource + node.endToken.lexeme.length,
      };
    if (!node || !source) {
      this.message = hint;
      return;
    }
    const index = node.startToken.indexInSource;
    const { lineIndex, fullLine } = getFullLine(source, index);
    const snippet = source.substring(
      node.startToken.indexInSource,
      node.endToken.indexInSource + node.endToken.lexeme.length,
    );
    const lineStart = source.lastIndexOf("\n", index - 1) + 1;
    const adjustedOffset = index >= lineStart ? index - lineStart : 0;
    const errorPos = node.endToken.indexInSource - node.startToken.indexInSource;
    const indicator = createErrorIndicator(snippet, errorPos);

    this.message =
      name +
      " at line " +
      lineIndex +
      "\n\n    " +
      fullLine +
      "\n    " +
      " ".repeat(adjustedOffset) +
      indicator +
      "\n" +
      hint;
  }
}

export class InvalidIdentifierError extends ModuleInterfaceError {
  constructor(
    node: Locatable | undefined,
    source: string | undefined,
    public readonly identifier: Identifier,
    public readonly identifierType: "array" | "pair" | "closure" | "opaque",
  ) {
    super(
      "InternalModuleError",
      node,
      source,
      `Invalid ${identifierType} identifier: ${identifier}`,
      false,
    );
  }
}

export class InvalidTypeError extends ModuleInterfaceError {
  constructor(
    node: Locatable | undefined,
    source: string | undefined,
    public readonly noun: string,
    public readonly expected: string,
    public readonly actual: string,
  ) {
    const message =
      noun === "a list"
        ? `Expected a list, got type ${actual}`
        : noun.endsWith(" of")
          ? `Expected ${noun} type ${expected}, got ${actual}`
          : `Expected ${noun} to have type ${expected}, got ${actual}`;
    super("TypeError", node, source, message, true);
  }
}

export class InvalidLengthError extends ModuleInterfaceError {
  constructor(
    node: Locatable | undefined,
    source: string | undefined,
    public readonly noun: string,
    public readonly expected: number,
    public readonly actual: number,
  ) {
    super(
      "ValueError",
      node,
      source,
      `Expected ${noun} length of ${expected}, got ${actual}`,
      true,
    );
  }
}

export class InvalidIndexError extends ModuleInterfaceError {
  constructor(
    node: Locatable | undefined,
    source: string | undefined,
    public readonly index: number,
    public readonly length: number,
    public readonly isAssignment = false,
  ) {
    super(
      "IndexError",
      node,
      source,
      `${isAssignment ? "list assignment index out of range" : "list index out of range"}. You tried to ${isAssignment ? "assign to" : "access"} index ${index} but the list only has ${length} elements.`,
      true,
    );
  }
}

export class InvalidArityError extends ModuleInterfaceError {
  constructor(
    node: Locatable | undefined,
    source: string | undefined,
    public readonly expected: number,
    public readonly actual: number,
  ) {
    super("TypeError", node, source, `Expected ${expected} arguments, got ${actual}`, true);
  }
}

export class InvalidOpaqueUpdateError extends ModuleInterfaceError {
  constructor(
    node: Locatable | undefined,
    source: string | undefined,
    public readonly identifier: Identifier,
  ) {
    super("InternalModuleError", node, source, `Immutable opaque value: ${identifier}`, false);
  }
}

export class InvalidArrayCreationError extends ModuleInterfaceError {
  constructor(node: Locatable | undefined, source: string | undefined, type: string) {
    super(
      "InternalModuleError",
      node,
      source,
      `Cannot create an array of ${type} without specifying a default value`,
      false,
    );
  }
}
