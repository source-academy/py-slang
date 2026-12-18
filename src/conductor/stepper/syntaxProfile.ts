import type { SyntaxProfile } from "@sourceacademy/common-stepper";

/** Python rendering rules for the shared stepper host. */
export const pythonSyntaxProfile = {
  templates: {
    // Program / statements
    Program: [{ lines: "body" }],
    ExpressionStatement: [{ child: "expression" }],
    VariableDeclaration: [{ list: "declarations", sep: ", " }],
    VariableDeclarator: [{ child: "id" }, " = ", { child: "init" }],
    FunctionDeclaration: [
      { token: "def ", cls: "identifier" },
      // The function name is part of the `def` keyword group, coloured like Source's `function map`.
      { prop: "id.name", cls: "identifier" },
      "(",
      { list: "params", sep: ", " },
      "):",
      { child: "body" },
    ],
    BlockStatement: [{ block: "body" }],
    ReturnStatement: [{ token: "return ", cls: "operator" }, { child: "argument" }],
    IfStatement: [
      { token: "if ", cls: "identifier" },
      { child: "test" },
      { token: ":", cls: "identifier" },
      { child: "consequent" },
      { when: "alternate", parts: [{ token: "else:", cls: "identifier" }, { child: "alternate" }] },
    ],
    PassStatement: [{ token: "pass", cls: "identifier" }],
    // Never reduces (see reduce.ts's "ImportStatement" case) — `raw` is display text reconstructed
    // by translate.ts's `importText`, not something the host interprets structurally.
    ImportStatement: [{ prop: "raw", cls: "identifier" }],

    // Atoms
    Literal: [{ prop: "raw", cls: "literal" }],
    // Plain names are uncoloured (white), like Source — only keywords/operators are coloured. A
    // function name shown as a value collapses to a bold mu-term (see `functionValues` below).
    Identifier: [{ prop: "name" }],
    // A callable imported from a module (see ast.ts's `moduleFunction`) — always just its name, like
    // Identifier; there's no inline/expanded form to collapse from (unlike a bound def/lambda — see
    // `functionValues` below), since it has no Python body. Gets a `Builtin`-style fixed-text hover
    // popover instead (see `hoverText` below, py-slang#406) — its `hoverText` property is already set
    // when the node is built (`ast.ts`'s `moduleFunction`), not relabelled at display time the way a
    // bare built-in `Identifier` is, since it's already a fully-formed value from the moment it's
    // substituted in.
    ModuleFunction: [{ prop: "name" }],
    // A bare Identifier relabelled at display time when its name is a built-in (see `getSteps.ts`'s
    // `serializeStep`) — rendered exactly like Identifier; the only difference is the `hoverText` rule
    // below, which adds a popover on top (py-slang#404).
    Builtin: [{ prop: "name" }],

    // Expressions
    BinaryExpression: [
      { child: "left" },
      " ",
      { prop: "operator", cls: "operator" },
      " ",
      { child: "right", isRight: true },
    ],
    LogicalExpression: [
      { child: "left" },
      " ",
      { prop: "operator", cls: "operator" },
      " ",
      { child: "right", isRight: true },
    ],
    UnaryExpression: [{ prop: "operator", cls: "operator" }, { child: "argument" }],
    ConditionalExpression: [
      { child: "consequent" },
      { token: " if ", cls: "conditional" },
      { child: "test" },
      { token: " else ", cls: "conditional" },
      { child: "alternate" },
    ],
    CallExpression: [{ child: "callee" }, "(", { list: "arguments", sep: ", " }, ")"],
    // Python lambdas never parenthesise their parameters: `lambda x, y: body` / `lambda: body`.
    ArrowFunctionExpression: [
      { token: "lambda", cls: "identifier" },
      { list: "params", sep: ", ", prefix: " " },
      { token: ": ", cls: "identifier" },
      { child: "body" },
    ],
    ArrayExpression: ["[", { list: "elements", sep: ", " }, "]"],
    // Opaque values use a thumbnail when the module supplies one.
    Opaque: [
      { image: "dataUrl", altProp: "label" },
      {
        unless: "dataUrl",
        parts: [{ token: "<", cls: "identifier" }, { prop: "label", cls: "identifier" }, ">"],
      },
    ],
  },

  // Parenthesisation precedence (higher binds tighter). Mirrors Python's grammar; the host wraps a
  // child in parentheses when it binds looser than its parent (e.g. `(1 + 2) * 3`).
  operatorPrecedence: {
    or: 2,
    and: 4,
    "==": 8,
    "!=": 8,
    "<": 9,
    ">": 9,
    "<=": 9,
    ">=": 9,
    "+": 11,
    "-": 11,
    "*": 12,
    "/": 12,
    "//": 12,
    "%": 12,
    "**": 13,
  },
  expressionPrecedence: {
    Identifier: 20,
    ArrayExpression: 20,
    Opaque: 20,
    ModuleFunction: 20,
    Builtin: 20,
    Literal: 18,
    CallExpression: 18,
    UnaryExpression: 15,
    BinaryExpression: 14,
    LogicalExpression: 13,
    ConditionalExpression: 4,
    // Loose: a lambda/def used where a tighter context expects an operand is parenthesised
    // (e.g. an immediately-applied `(lambda x: x)(4)`), but not in a plain binding.
    ArrowFunctionExpression: 1,
    FunctionDeclaration: 1,
  },

  // Function values in the substitution model. A named one (a `def`, or a `lambda` bound to a name)
  // is substituted into the program carrying a `name`; the host then renders it collapsed as that
  // name — a bold mu-term you hover to reveal the body — instead of expanding the whole body inline
  // at every use, exactly like Source. An anonymous `lambda` (no `name`) keeps rendering inline.
  functionValues: [
    { type: "ArrowFunctionExpression", nameProp: "name" },
    { type: "FunctionDeclaration", nameProp: "name" },
  ],

  // A `Builtin` node (see `getSteps.ts`'s display-time relabeling) or a `ModuleFunction` node (see
  // `ast.ts`'s `moduleFunction`) shows a fixed-text hover popover — `built-in function print`- or
  // `module function heart`-style — reading its already-formatted text from the node's own `hoverText`
  // property. Unlike `functionValues` this doesn't collapse or replace the inline rendering (there's no
  // body to collapse to begin with); it's added on top.
  hoverText: [
    { type: "Builtin", textProp: "hoverText" },
    { type: "ModuleFunction", textProp: "hoverText" },
  ],
} satisfies SyntaxProfile;
