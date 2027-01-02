import { ErrorType } from "@sourceacademy/conductor/common";
import type { StmtNS } from "./ast-types";
import { Context } from "./engines/cse/context";
import { Control } from "./engines/cse/control";
import { runCSEMachine } from "./engines/cse/interpreter";
import { Scheduler } from "./engines/cse/scheduler";
import { Stash } from "./engines/cse/stash";
import { destroyStreams, displayError } from "./engines/cse/streams";
import { parse } from "./parser";
import { analyze } from "./resolver/analysis";
import { RunError } from "./errors/run";
import { CONCURRENT_GROUPS_3, VARIANT_GROUPS } from "./stdlib/groups";
import type { Group } from "./stdlib/utils";

export { RunError } from "./errors/run";
export { VARIANT_GROUPS } from "./stdlib/groups";

export interface RunOptions {
  /** Maximum execution steps; -1 means unlimited. */
  stepLimit?: number;
  /** Runs Python §3 Concurrent, for which the variant must be 3. */
  concurrent?: boolean;
}

interface RunSession {
  context: Context;
  groups: Group[];
  variant: number;
  stepLimit: number;
  output: string[];
  errors: string[];
}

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

/** Runs a SICPy program at chapter 1-4, returning printed output or throwing RunError. */
export async function runCode(
  code: string,
  variant: number,
  options: RunOptions = {},
): Promise<string> {
  const session = createSession(variant, options.stepLimit ?? -1, options.concurrent ?? false);
  await loadPrelude(session);
  await runProgram(session, code.endsWith("\n") ? code : code + "\n");
  return session.output.join("");
}

function createSession(variant: number, stepLimit: number, concurrent: boolean): RunSession {
  if (concurrent && variant !== 3) {
    throw new RunError("parse", `Invalid variant: ${variant}. Only §3 has a concurrent language.`);
  }
  const groups = concurrent ? CONCURRENT_GROUPS_3 : VARIANT_GROUPS[variant];
  if (!groups) throw new RunError("parse", `Invalid variant: ${variant}. Expected 1–4.`);
  const context = new Context();
  if (concurrent) context.scheduler = new Scheduler();
  for (const group of groups) {
    for (const [name, value] of group.builtins) {
      context.nativeStorage.builtins.set(name, value);
    }
  }
  return { context, groups, variant, stepLimit, output: [], errors: [] };
}

async function loadPrelude({ context, groups, variant, stepLimit }: RunSession): Promise<void> {
  const preludeText = groups.map(g => g.prelude ?? "").join("\n");
  if (!preludeText.trim()) return;
  const errors: string[] = [];
  const script = preludeText + "\n";
  await withStreams(
    context,
    () => {},
    error => errors.push(error),
    async () => {
      await runCSEMachine(
        script,
        context,
        new Control(parse(script)),
        new Stash(),
        stepLimit,
        1024,
        variant,
      );
    },
  );
  if (context.errors.length > 0 || errors.length > 0) {
    throw new RunError("runtime", runtimeMessage(context, errors, "Prelude failed"));
  }
}

async function runProgram(session: RunSession, script: string): Promise<void> {
  await withStreams(
    session.context,
    output => session.output.push(output),
    error => session.errors.push(error),
    async () => {
      const ast = await parseAndValidate(session, script);
      await executeProgram(session, script, ast);
    },
  );
}

async function parseAndValidate(session: RunSession, script: string): Promise<StmtNS.FileInput> {
  const { context, groups, variant, errors } = session;
  let ast: StmtNS.FileInput;
  try {
    ast = parse(script);
  } catch (error) {
    throw new RunError("parse", messageOf(error));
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
      analysisErrors.map(error => displayError(context, error, ErrorType.EVALUATOR_SYNTAX)),
    );
    throw new RunError("analysis", errors.join("\n"));
  }
  return ast;
}

async function executeProgram(
  { context, variant, stepLimit, errors, output }: RunSession,
  script: string,
  ast: StmtNS.FileInput,
): Promise<void> {
  context.control = new Control(ast);
  context.stash = new Stash();
  try {
    await runCSEMachine(script, context, context.control, context.stash, stepLimit, 1024, variant);
  } catch (error) {
    // Runtime errors can be both recorded in the context and thrown.
    if (context.errors.length === 0) {
      throw new RunError("runtime", messageOf(error), output.join(""));
    }
  }
  if (context.errors.length > 0 || errors.length > 0) {
    throw new RunError(
      "runtime",
      runtimeMessage(context, errors, "Unknown runtime error"),
      output.join(""),
    );
  }
}

async function withStreams(
  context: Context,
  onOutput: (output: string) => void,
  onError: (error: string) => void,
  run: () => Promise<void>,
): Promise<void> {
  context.streams = makeMemoryStreams(onOutput, onError);
  try {
    await run();
  } finally {
    await destroyStreams(context);
  }
}

function runtimeMessage(context: Context, errors: string[], fallback: string): string {
  return errors.join("\n") || context.errors.map(error => error.message).join("\n") || fallback;
}

function messageOf(error: unknown): string {
  return String((error as { message?: unknown })?.message ?? error);
}
