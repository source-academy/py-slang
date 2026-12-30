import type { AnalysisPosition, AnalysisRange } from "@sourceacademy/common-autocomplete";
import { ScopeAnalysis } from "./scopes";

class Text {
  private readonly lineStarts = [0];

  constructor(private readonly code: string) {
    for (let i = code.indexOf("\n"); i !== -1; i = code.indexOf("\n", i + 1)) {
      this.lineStarts.push(i + 1);
    }
  }

  offset({ line, character }: AnalysisPosition): number | undefined {
    const start = this.lineStarts[line];
    if (start === undefined || character < 0) return undefined;
    const end =
      this.lineStarts[line + 1] === undefined ? this.code.length : this.lineStarts[line + 1] - 1;
    return Math.min(start + character, end);
  }

  position(offset: number): AnalysisPosition {
    let line = this.lineStarts.length - 1;
    while (this.lineStarts[line] > offset) line--;
    return { line, character: offset - this.lineStarts[line] };
  }

  range({ from, to }: { from: number; to: number }): AnalysisRange {
    return { start: this.position(from), end: this.position(to) };
  }
}

function analyse(code: string, position: AnalysisPosition) {
  const text = new Text(code);
  const offset = text.offset(position);
  const analysis = new ScopeAnalysis(code);
  const name = offset === undefined ? undefined : analysis.nameAt(offset);
  return { text, analysis, name };
}

/** Every occurrence, within its scope, of the name at `position`, including its declaration. */
export function occurrencesAt(code: string, position: AnalysisPosition): AnalysisRange[] {
  const { text, analysis, name } = analyse(code, position);
  return name ? analysis.occurrences(name.node).map(node => text.range(node)) : [];
}

/** Where the name at `position` is declared; `null` if there is no name, or it is not declared in the code. */
export function definitionAt(code: string, position: AnalysisPosition): AnalysisRange | null {
  const { text, analysis, name } = analyse(code, position);
  const declaration = name && analysis.declaration(name.node);
  return declaration ? text.range(declaration) : null;
}

/** The scope of the name that is declared at `position`; none for a use. */
export function scopeAt(code: string, position: AnalysisPosition): AnalysisRange[] {
  const { text, analysis, name } = analyse(code, position);
  return ((name && analysis.scopeDeclaredAt(name.node)) ?? []).map(span => text.range(span));
}

/**
 * The name at `position` if the code does not declare it, so that it can only be a name of the
 * library. A position just after the name is not on it.
 */
export function undeclaredNameAt(
  code: string,
  position: AnalysisPosition,
): { name: string; range: AnalysisRange } | null {
  const { text, analysis, name } = analyse(code, position);
  if (!name || name.node.to === text.offset(position) || analysis.declaration(name.node)) {
    return null;
  }
  return { name: name.name, range: text.range(name.node) };
}

/** The name at `position`, or that ends there: not text of a string or a comment, nor an attribute (`x.print`). */
export function nameAtPosition(code: string, position: AnalysisPosition): string | undefined {
  return analyse(code, position).name?.name;
}
