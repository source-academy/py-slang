import {
  type EditorCommandDescriptor,
  type EditorCommandEffect,
  WEB_PLUGIN_ID,
} from "@sourceacademy/common-editor-commands";
import type { IChannel, IConduit } from "@sourceacademy/conductor/conduit";
import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import {
  BaseEditorCommandsRunnerPlugin,
  type EditorCommandContext,
} from "@sourceacademy/runner-editor-commands";
import { definitionAt, nameAtPosition, occurrencesAt, scopeAt } from "../autocomplete/analysis";
import { builtinFunctionNames } from "../autocomplete/highlight-rules";

export const BRING_TO_DECLARATION = "bring-to-declaration";
export const MODIFY_OCCURRENCES = "modify-occurrences";
export const HIGHLIGHT_SCOPE = "highlight-scope";

// The keys are in `docs/specs/python_editor_shortcuts.tex`, which has to say the same.
const COMMANDS: EditorCommandDescriptor[] = [
  {
    id: BRING_TO_DECLARATION,
    title: "Bring to declaration",
    description:
      "Move the cursor to where the name under it is declared. For a name of the library of the language, open its documentation.",
    keys: ["Mod-B"],
    opensDocumentation: true,
  },
  {
    id: MODIFY_OCCURRENCES,
    title: "Modify occurrences",
    description: "Select every occurrence of the name under the cursor, to change them together.",
    keys: ["Mod-M"],
  },
  {
    id: HIGHLIGHT_SCOPE,
    title: "Highlight scope",
    description: "Mark the scope of the name that is declared under the cursor.",
    keys: ["Mod-Shift-H"],
  },
];

/** Declares the editor commands of Python, and runs them with the scope analysis of `autocomplete/analysis`. */
export default class PythonEditorCommandsPlugin extends BaseEditorCommandsRunnerPlugin {
  private readonly libraryFunctions: ReadonlySet<string>;

  constructor(
    _conduit: IConduit,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    channels: IChannel<any>[],
    variant: number,
  ) {
    super(_conduit, channels);
    this.libraryFunctions = new Set(builtinFunctionNames(variant));
  }

  get commands(): EditorCommandDescriptor[] {
    return COMMANDS;
  }

  run(commandId: string, { code, cursor }: EditorCommandContext): EditorCommandEffect[] {
    switch (commandId) {
      case BRING_TO_DECLARATION: {
        const declaration = definitionAt(code, cursor);
        if (declaration) {
          return [{ type: "moveCursor", position: declaration.start }];
        }
        // The analysis reads a name only where the code has one: not in a string, a comment or an
        // attribute (`x.print`).
        const name = nameAtPosition(code, cursor);
        return name !== undefined && this.libraryFunctions.has(name)
          ? [{ type: "openDocumentation", name }]
          : [];
      }
      case MODIFY_OCCURRENCES:
        return [{ type: "select", ranges: occurrencesAt(code, cursor) }];
      case HIGHLIGHT_SCOPE:
        return [{ type: "highlight", ranges: scopeAt(code, cursor) }];
      default:
        throw new Error(`The command "${commandId}" is not offered.`);
    }
  }
}

export function registerEditorCommandsPlugin(conductor: IRunnerPlugin, variant: number): void {
  conductor.registerPlugin(PythonEditorCommandsPlugin, variant);
  void conductor.hostLoadPlugin(WEB_PLUGIN_ID);
}
