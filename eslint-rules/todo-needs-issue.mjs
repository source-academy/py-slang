// Every TODO or FIXME comment names an issue: `TODO(#123): ...`. ESLint's own
// no-warning-comments cannot tell `TODO(#123)` apart from a bare `TODO`.
const bareAtLineStart = /^\s*\*?\s*(TODO|FIXME)\b(?!\(#\d+\))/;
const bareWithColon = /\b(TODO|FIXME):/;

export default {
  meta: {
    type: "suggestion",
    docs: { description: "require an issue number in TODO and FIXME comments" },
    messages: {
      missingIssue: "{{tag}} without an issue number; write it as {{tag}}(#123): ...",
    },
    schema: [],
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          for (const line of comment.value.split("\n")) {
            const match = line.match(bareAtLineStart) ?? line.match(bareWithColon);
            if (match) {
              context.report({
                loc: comment.loc,
                messageId: "missingIssue",
                data: { tag: match[1] },
              });
              break;
            }
          }
        }
      },
    };
  },
};
