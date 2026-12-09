# Comment-only report

Compare the current commit with the target branch from the root of the checkout:

```sh
yarn tsx scripts/comment-only-report.ts origin/main
```

In pull requests, the Node.js workflow runs this command against the base commit and writes the result to the job summary. A code change produces a report without failing the check. Local runs compare commits and ignore working tree edits.

For TypeScript and JavaScript, the checker compares the TypeScript printer output with comments removed. It also compares source text around the comments so it can detect edits that the printer normalizes. It allows comment-only lines to be added or removed, including their indentation, and allows the gap before a trailing comment to change. It preserves JSDoc, license headers, shebangs and known tool directives. Some valid comment edits may need manual review if they also move adjacent whitespace.

The same checker supports Elixir source files when `elixir` is on PATH. It compares the parsed syntax trees without location information and checks source text and known directive comments separately.

Additions, deletions, renames, unsupported file types and file mode changes cannot produce a positive result. Review the diff for project-specific directives and the accuracy of the edited comments.
