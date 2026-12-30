import { parser } from "@lezer/python";
import { WEB_PLUGIN_ID } from "@sourceacademy/common-autocomplete";
import type {
  AnalysisPosition,
  AnalysisRange,
  AutoCompleteEntry,
  SyntaxHighlightData,
} from "@sourceacademy/common-autocomplete";
import type { IChannel, IConduit } from "@sourceacademy/conductor/conduit";
import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { BaseAutoCompleteRunnerPlugin } from "@sourceacademy/runner-autocomplete";
import { definitionAt, occurrencesAt, scopeAt, undeclaredNameAt } from "./analysis";
import pythonMode from "./mode";
import { getDocumentation, getNames } from "./resolver";

export default class AutoCompletePlugin extends BaseAutoCompleteRunnerPlugin {
  private readonly variant: number;

  constructor(
    _conduit: IConduit,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    channels: IChannel<any>[],
    variant: number,
  ) {
    super(_conduit, channels);
    this.variant = variant;
  }

  get mode(): SyntaxHighlightData {
    return pythonMode(this.variant);
  }

  autocomplete(code: string, row: number, column: number): AutoCompleteEntry[] {
    const tree = parser.parse(code);

    const entries = getNames(tree, code, row, column, this.variant);
    return entries;
  }

  // The analysis uses the same tolerant tree as the completions, and is the same for every variant.

  override occurrences(code: string, position: AnalysisPosition): AnalysisRange[] {
    return occurrencesAt(code, position);
  }

  override definition(code: string, position: AnalysisPosition): AnalysisRange | null {
    return definitionAt(code, position);
  }

  hover(
    code: string,
    position: AnalysisPosition,
  ): { range: AnalysisRange; docHTML: string } | null {
    const found = undeclaredNameAt(code, position);
    const docHTML = found && getDocumentation(found.name, this.variant);
    return docHTML ? { range: found.range, docHTML } : null;
  }

  override scope(code: string, position: AnalysisPosition): AnalysisRange[] {
    return scopeAt(code, position);
  }
}

export function registerAutoCompletePlugin(conductor: IRunnerPlugin, variant: number): void {
  conductor.registerPlugin(AutoCompletePlugin, variant);
  void conductor.hostLoadPlugin(WEB_PLUGIN_ID);
}
