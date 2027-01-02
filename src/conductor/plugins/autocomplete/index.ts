import { parser } from "@lezer/python";
import { WEB_PLUGIN_ID } from "@sourceacademy/common-autocomplete";
import type {
  AnalysisHover,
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
  private readonly concurrent: boolean;

  constructor(
    _conduit: IConduit,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    channels: IChannel<any>[],
    variant: number,
    concurrent = false,
  ) {
    super(_conduit, channels);
    this.variant = variant;
    this.concurrent = concurrent;
  }

  get mode(): SyntaxHighlightData {
    return pythonMode(this.variant, this.concurrent);
  }

  autocomplete(code: string, row: number, column: number): AutoCompleteEntry[] {
    const tree = parser.parse(code);

    const entries = getNames(tree, code, row, column, this.variant, this.concurrent);
    return entries;
  }

  // The analysis uses the same tolerant tree as the completions, and is the same for every variant.

  override occurrences(code: string, position: AnalysisPosition): AnalysisRange[] {
    return occurrencesAt(code, position);
  }

  override definition(code: string, position: AnalysisPosition): AnalysisRange | null {
    return definitionAt(code, position);
  }

  override hover(code: string, position: AnalysisPosition): AnalysisHover | null {
    const found = undeclaredNameAt(code, position);
    const docHTML = found && getDocumentation(found.name, this.variant, this.concurrent);
    return docHTML ? { range: found.range, docHTML } : null;
  }

  override scope(code: string, position: AnalysisPosition): AnalysisRange[] {
    return scopeAt(code, position);
  }
}

export function registerAutoCompletePlugin(
  conductor: IRunnerPlugin,
  variant: number,
  concurrent = false,
): void {
  conductor.registerPlugin(AutoCompletePlugin, variant, concurrent);
  void conductor.hostLoadPlugin(WEB_PLUGIN_ID);
}
