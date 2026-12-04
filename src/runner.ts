/**
 * Core headless runner for py-slang.
 *
 * Evaluates a SICPy program through the CSE machine, captures all output
 * written by print() calls, and returns it as a string.  Errors (parse,
 * analysis, runtime) are thrown as RunError so callers can distinguish them
 * from evaluation output.
 */

import { ErrorType } from "@sourceacademy/conductor/common";
import { Context } from "./engines/cse/context";
import { Control } from "./engines/cse/control";
import { runCSEMachine } from "./engines/cse/interpreter";
import { Stash } from "./engines/cse/stash";
import { destroyStreams, displayError } from "./engines/cse/streams";
import { parse } from "./parser";
import { analyze } from "./resolver/analysis";
import { RunError } from "./errors/run";
import { VARIANT_GROUPS } from "./stdlib/groups";

export { RunError } from "./errors/run";
export { VARIANT_GROUPS } from "./stdlib/groups";

export interface RunOptions {
  /** Hard step limit (-1 = unlimited). Default: -1. */
  stepLimit?: number;
}

/**
 * Build a set of in-memory streams.
 *
 * `onOutput` is called for every string the program writes (each print() call).
 * `onError`  is called for every error the evaluator surfaces.
 */
function makeMemoryStreams(onOutput: (s: string) => void, onError: (s: string) => void) {
  const stdoutStream = new WritableStream<string>({ write: onOutput });
  const stderrStream = new WritableStream<unknown>({
    write(chunk) {
      onError(
        typeof chunk === "string"
          ? chunk
          : ((chunk as { message?: string })?.message ?? String(chunk)),
      );
    },
  });
  const stdinStream = new ReadableStream<string>({
    start(controller) {
      controller.close();
    },
  });
  return {
    initialised: true as const,
    stdout: { stream: stdoutStream, writer: stdoutStream.getWriter() },
    stderr: { stream: stderrStream, writer: stderrStream.getWriter() },
    stdin: { stream: stdinStream, reader: stdinStream.getReader(), setNextPrompt: () => {} },
  };
}

/**
 * Evaluate `code` as a SICPy program at the given `variant` (1–4).
 *
 * Returns all output produced by print() calls, concatenated.
 * Throws `RunError` on any parse, analysis, or runtime error.
 */
export async function runCode(
  code: string,
  variant: number,
  options: RunOptions = {},
): Promise<string> {
  const { stepLimit = -1 } = options;

  const groups = VARIANT_GROUPS[variant];
  if (!groups) throw new RunError("parse", `Invalid variant: ${variant}. Expected 1–4.`);

  const script = code.endsWith("\n") ? code : code + "\n";

  const context = new Context();
  for (const group of groups) {
    for (const [name, value] of group.builtins) {
      context.nativeStorage.builtins.set(name, value);
    }
  }

  // Load group preludes (e.g. list, stream definitions written in SICPy itself).
  const preludeText = groups.map(g => g.prelude ?? "").join("\n");
  if (preludeText.trim()) {
    const preludeErrors: string[] = [];
    context.streams = makeMemoryStreams(
      () => {},
      e => preludeErrors.push(e),
    );
    try {
      const preludeAst = parse(preludeText + "\n");
      await runCSEMachine(
        preludeText + "\n",
        context,
        new Control(preludeAst),
        new Stash(),
        stepLimit,
        1024,
        variant,
      );
    } finally {
      await destroyStreams(context);
    }
    if (context.errors.length > 0 || preludeErrors.length > 0) {
      throw new RunError(
        "runtime",
        preludeErrors.join("\n") ||
          context.errors.map(e => e.message).join("\n") ||
          "Prelude failed",
      );
    }
  }

  const output: string[] = [];
  const errors: string[] = [];

  try {
    context.streams = makeMemoryStreams(
      s => output.push(s),
      e => errors.push(e),
    );

    let ast;
    try {
      ast = parse(script);
    } catch (e: unknown) {
      throw new RunError("parse", String((e as { message?: string })?.message ?? e));
    }

    const analysisErrors = analyze(
      ast,
      script,
      variant,
      groups,
      Object.keys(context.runtime.environments[0].head),
    );
    if (analysisErrors.length > 0) {
      await Promise.all(
        analysisErrors.map(e => displayError(context, e, ErrorType.EVALUATOR_SYNTAX)),
      );
      throw new RunError("analysis", errors.join("\n"));
    }

    const control = new Control(ast);
    const stash = new Stash();
    context.control = control;
    context.stash = stash;

    try {
      await runCSEMachine(script, context, control, stash, stepLimit, 1024, variant);
    } catch (e: unknown) {
      // Runtime errors can be both recorded in the context and thrown.
      if (context.errors.length === 0) {
        throw new RunError(
          "runtime",
          String((e as { message?: string })?.message ?? e),
          output.join(""),
        );
      }
    }

    if (context.errors.length > 0 || errors.length > 0) {
      throw new RunError(
        "runtime",
        errors.join("\n") ||
          context.errors.map(e => e.message).join("\n") ||
          "Unknown runtime error",
        output.join(""),
      );
    }
  } finally {
    await destroyStreams(context);
  }

  return output.join("");
}
