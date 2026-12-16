# The editor commands of Python

Python declares three editor commands, keyboard shortcuts of the Source Academy editor that look at the name under the cursor. This note is for people who work on them. The learner's document is [`specs/python_editor_shortcuts.tex`](specs/python_editor_shortcuts.tex), published at <https://docs.sourceacademy.org/python/python_editor_shortcuts.pdf> and linked from the welcome texts of Python §1 to §4 and §4 Typed in the language directory. The keys in the two have to say the same. How any language declares editor commands is in the [guide](https://docs.sourceacademy.org/developer/declaring-editor-commands).

| Id                     | Keys (`Mod` is Ctrl, or Command on a Mac) | What it does                                                                                 |
| ---------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------- |
| `bring-to-declaration` | `Mod-B`                                   | Moves the cursor to the declaration; for a name of the library, opens its documentation.     |
| `modify-occurrences`   | `Mod-M`                                   | Selects every occurrence of the name in its scope, in the order of the code.                 |
| `highlight-scope`      | `Mod-Shift-H`                             | Marks the scope of the name that is declared under the cursor.                               |

The host decides the keys; these are suggestions.

## Where it is

- The plugin is `src/conductor/plugins/editorCommands/index.ts`. The evaluators that register the autocomplete plugin (py2js, PVML, the PVML with Pynter, WASM, CPython, the CSE machine, the stepper and the E-Stepper) register it next to it, with the variant.
- It uses the scope analysis of the autocomplete plugin (`src/conductor/plugins/autocomplete/analysis`), which has Python's rules for scopes (`global`, `nonlocal`, lambdas, comprehensions).
- The autocomplete plugin still answers the older analysis requests, so that a host that does not know the editor commands keeps working. A host that does prefers the declared commands.

## What bring to declaration opens

The name at the cursor comes from the analysis, which reads names only where the code has one: not in a string, a comment or an attribute (`x.print`). If the program declares the name, the cursor moves there, also for a name of the library that the program redefines. Otherwise a function of the library at the variant opens its entry in the documentation of the variant, through the `openDocumentation` effect with the name. The functions are `builtinFunctionNames(variant)` in `highlight-rules.ts`, the list that the editor colors as `support.function`: the built-ins of the standard library, the linked-list library from §2, the list, pair-mutator and stream libraries and `range` from §3. Python has no keyword that the editor colors as `storage.type`, so no keyword opens a page. Anything else does nothing.

The host opens a tab ahead of the answer only for the names that it colors that way, so the plugin has to answer `openDocumentation` for those and no others. Change the two together.

## Tests

`src/tests/editor-commands-plugin.test.ts` connects the plugin to the real `EditorCommandsWebPlugin` over a pair of channels and calls the commands, so the declaration, the keys and the effects are tested as the host receives them. It does not test the binding in the editor.

## Trying it in the app

Run `bash scripts/autocomplete.sh` once (it generates the library data that the plugin uses), then build the evaluator that you want to try, for example `EVALUATOR=Py2JsEvaluator1 yarn rollup -c rollup.config.mjs`, and serve `dist` with CORS. Copy the language directory's `directory.json`, change the `path` of that evaluator to your server, and start the frontend with `REACT_APP_LANGUAGE_DIRECTORY_URL` set to your copy. The shortcuts list of the Playground then shows the descriptions of this plugin.

## What has been tried

Pressing the keys in Chrome on a Mac, with the plugin built locally as above: Python §1 with py2js, including that nothing opens for a library name in a string or a comment. The other evaluators and variants register the same plugin and have not been run in the browser, and neither have the rules for `global`, `nonlocal`, lambdas and comprehensions through the commands. Windows and Linux keys have not been tried.
