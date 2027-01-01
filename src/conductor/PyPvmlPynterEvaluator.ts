import { BasicEvaluator, type IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { PYNTER_OPCODE_MAX } from "../engines/pvml/opcodes";
import { assemble, lineAt, LineStart } from "../engines/pvml/pvml-assembler";
import { PVMLCompiler } from "../engines/pvml/pvml-compiler";
import initPynter, { PynterSession, PynterValue } from "../engines/pvml/pynter/pynter-wasm";
import { parse } from "../parser/parser-adapter";
import { analyzeWithEnvironments } from "../resolver";
import { CHAPTER_GROUPS } from "../stdlib/groups";
import { EvaluatorError } from "./errors";
import { registerAutoCompletePlugin } from "./plugins/autocomplete";
import { registerEditorCommandsPlugin } from "./plugins/editorCommands";

// The names of §3. The data visualiser's are left out, as Pynter cannot draw.
const GROUPS = CHAPTER_GROUPS[3];
// The part of the library that is written in Python.
const PRELUDE = GROUPS.map(group => group.prelude ?? "").join("\n");

// siwasm_run (Pynter's devices/wasm/wasm/lib.c) printf's one of these two
// trailers to stdout on every run, as a debugging aid for the WASM demo,
// which has no other way to surface the return value:
//
//   - success: "Program exited with result type <type>: <value>" — pure
//     noise for us, since evaluateChunk already reads that value directly
//     off siwasm_run's return pointer (readReturnValue in pynter-wasm.ts).
//   - fault: "Program exited unsuccessfully: <fault name>" (e.g. "divide by
//     zero", "program called error()") — the ONLY place the fault name
//     appears. On a fault, wasm_result is left zeroed (type 0), so
//     readReturnValue's switch falls into its `default` case and throws a
//     generic "Unknown return type: 0" — the fault name would otherwise be
//     lost entirely rather than merely mislabeled as program output.
const RESULT_TRAILER_RE = /^Program exited with result type /;
const FAULT_TRAILER_RE = /^Program exited unsuccessfully: (.+)$/;

/** Fault name captured out of a matching FAULT_TRAILER_RE line, e.g. "divide by zero". */
export function matchPynterWasmFaultTrailer(text: string): string | undefined {
  return FAULT_TRAILER_RE.exec(text)?.[1];
}

export function isPynterWasmResultTrailer(text: string): boolean {
  return RESULT_TRAILER_RE.test(text);
}

function pynterValueToNative(value: PynterValue): unknown {
  switch (value.type) {
    case "int":
    case "float":
    case "bool":
    case "string":
      return value.value;
    case "NoneType":
    case "undefined":
      return undefined;
    default:
      throw new Error(`Unsupported Pynter value type: ${(value as { type: string }).type}`);
  }
}

/**
 * Compiles Python to PVML bytecode and runs it on Pynter, Source Academy's
 * native C bytecode VM, compiled to WebAssembly (see
 * src/engines/pvml/pynter/pynter-wasm.ts) — no CPython runtime, no
 * TypeScript interpreter loop.
 *
 * The chunks of one evaluator form a session: Pynter keeps the globals and the
 * heap from one to the next. The library's Python definitions are its first chunk.
 */
export class PyPvmlPynterEvaluator extends BasicEvaluator {
  private session: PynterSession | null = null;
  // The slot of every global that a chunk of this session has declared.
  private globalSlots = new Map<string, number>();
  // Set by the print callback below when the current run's fault trailer
  // goes by; read (and reset) by the catch block once the run rejects.
  private lastFault: string | undefined;
  // Of every chunk of the session, as a function can fault long after its own chunk. The library's
  // are left out, so that a fault there is placed at the program's call.
  private lineStarts: LineStart[] = [];

  constructor(conductor: IRunnerPlugin) {
    super(conductor);
    registerAutoCompletePlugin(conductor, 3);
    registerEditorCommandsPlugin(conductor, 3);
  }

  private preludeLoaded = false;

  private async runChunk(chunk: string): Promise<PynterValue> {
    const script = chunk + "\n";
    const ast = parse(script);
    // Pynter's target is Python (SICPy) §3 specifically (see pynter/README.md).
    const { errors, environments } = analyzeWithEnvironments(
      ast,
      script,
      3,
      GROUPS,
      [],
      [...this.globalSlots.keys()],
    );
    if (errors.length > 0) {
      throw errors[0];
    }
    const compiler = PVMLCompiler.fromProgram(ast, 3, environments, false, true);
    compiler.useGlobalSlots(this.globalSlots);
    const program = compiler.compileProgram(ast);

    if (!this.session) {
      const pynter = await initPynter({
        print: (text: string) => {
          const fault = matchPynterWasmFaultTrailer(text);
          if (fault !== undefined) {
            this.lastFault = fault;
            return;
          }
          if (isPynterWasmResultTrailer(text)) return;
          this.conductor.sendOutput(text);
        },
      });
      this.session = pynter.createSession();
    }
    const base = this.session.nextOffset();
    const lineStarts: LineStart[] = [];
    const binary = assemble(program, PYNTER_OPCODE_MAX, base, lineStarts);
    if (this.preludeLoaded) {
      // A chunk that did not fit was not loaded, and left its address to this one.
      this.lineStarts = this.lineStarts.filter(([offset]) => offset < base).concat(lineStarts);
    }
    // Before the run: after a fault the session goes on, with what the chunk had assigned.
    this.globalSlots = compiler.getGlobalSlots();
    this.lastFault = undefined;
    return this.session.run(binary);
  }

  async evaluateChunk(chunk: string): Promise<void> {
    try {
      if (!this.preludeLoaded) {
        await this.runChunk(PRELUDE);
        this.preludeLoaded = true;
      }
      const result = await this.runChunk(chunk);
      this.conductor.sendResult(pynterValueToNative(result));
    } catch (e) {
      const error = this.lastFault !== undefined ? this.faultError(this.lastFault) : e;
      this.conductor.sendError(new EvaluatorError(error));
    }
  }

  private faultError(fault: string): Error {
    const line = this.session
      ?.faultOffsets()
      .map(offset => lineAt(this.lineStarts, offset))
      .find(found => found !== undefined);
    return Object.assign(new Error(`Pynter fault: ${fault}`), { line });
  }
}
