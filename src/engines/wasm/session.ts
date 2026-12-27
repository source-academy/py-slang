import math from "../../stdlib/math";
import misc from "../../stdlib/misc";
import type { GenericDataHandler } from "../../conductor/GenericDataHandler";
import type { Group } from "../../stdlib/utils";
import type { PyValue } from "../py2js/runtime";
import { compileScriptToWasmBinary } from "./compiler";
import { createHostImports, type HostRuntimeState } from "./hostImports";
import {
  importedNames,
  omitDefinitions,
  splitLeadingImports,
  type WasmRuntimeError,
} from "./index";
import {
  createModuleCall,
  createModuleGet,
  getJspi,
  hostrefDisplay,
  type ModuleHandle,
  type PreparedModuleBindings,
} from "./moduleInterop";
import {
  CURR_ENV,
  SHADOW_STACK_PTR,
  SHADOW_STACK_RESERVED_SIZE,
  SHADOW_STACK_SLOT_SIZE,
  SHADOW_STACK_TAG,
  SHARED_STATE_GLOBALS,
  APPLY_TABLE_SIZE,
  HEAP_PTR,
  FROM_SPACE_START_PTR,
  FROM_SPACE_END_PTR,
  TO_SPACE_START_PTR,
  TO_SPACE_END_PTR,
} from "./runtime";
import { WasmTimers, type WasmTimerHooks } from "./timers";
import { wasmMiscPrelude } from "./wasmPrelude";
import {
  PARSE_TREE_STRINGS,
  SESSION_PAGE_COUNT,
  SESSION_STRING_REGION_SIZE,
  createCompileFailureResult,
  type WasmExports,
  type WasmInteractiveRunResult,
  type WasmRunResult,
  type WasmSessionBuildState,
} from "./types";

const PAGE_SIZE = 64 * 1024;

/**
 * A REPL on the WASM engine: one linear memory and one set of runtime-state globals for the
 * whole session, with each chunk compiled to its own module on top of them.
 *
 * What makes earlier chunks' values usable by later modules:
 * - heap, shadow stack, and GC state are shared (the state globals are imports, see
 *   compiler.ts), so every module allocates into and collects the same heap;
 * - the global environment frame is allocated once at a fixed size by the first chunk, so
 *   closure parent pointers into it stay valid while later chunks bind more names in it;
 * - string literals live in a reserved region, appended to by each chunk;
 * - function tags are session-wide, and a module's `$_apply` forwards tags that aren't its own
 *   (see applyFuncFactory).
 */
export class WasmSession {
  private readonly memory = new WebAssembly.Memory({ initial: SESSION_PAGE_COUNT });
  private readonly stateGlobals = new Map<string, WebAssembly.Global>();
  private readonly applyTable = new WebAssembly.Table({
    element: "anyfunc",
    initial: APPLY_TABLE_SIZE,
  });
  private readonly runtimeState: HostRuntimeState = {
    output: [],
    rawOutputs: [],
    wasmExports: null,
  };
  private readonly memoryEnd = SESSION_PAGE_COUNT * PAGE_SIZE;
  private build: WasmSessionBuildState = {
    first: true,
    tagBase: 0,
    globalNames: [],
    strings: [...PARSE_TREE_STRINGS],
  };

  /** The HOSTREF handle table of every chunk: values from earlier chunks live on in globals, so an
   * index must resolve the same way whichever chunk's code uses it. Pass it to
   * prepareModuleBindings. */
  readonly handles: ModuleHandle[] = [];

  constructor(
    private readonly chapter: number,
    private readonly groups: Group[],
    private readonly host: {
      dh: GenericDataHandler;
      onCallLocation: (start: number, end: number) => void;
      setSource: (source: string) => void;
      /** Receives what set_timeout callbacks print, their errors and their pending work. Without
       * it, set_timeout is not available. */
      timers?: WasmTimerHooks;
      /** Where draw_data sends what it draws; without it draw_data draws nothing. */
      dataVisualizer?: { sendDrawing(values: PyValue[]): unknown };
      /** Answers input(); see CompileOptions.requestInput. */
      requestInput?: (prompt?: string) => Promise<string>;
      /** Receives the output printed so far before each input(). */
      flushOutput?: (prints: string[]) => void;
    },
  ) {
    // Same layout as BuilderGenerator's non-session module globals.
    const semispaceEnd = this.memoryEnd - SHADOW_STACK_RESERVED_SIZE;
    const fromSpaceEnd = Math.floor(semispaceEnd / 2);
    const initial: Record<(typeof SHARED_STATE_GLOBALS)[number], number> = {
      [HEAP_PTR]: SESSION_STRING_REGION_SIZE,
      [FROM_SPACE_START_PTR]: SESSION_STRING_REGION_SIZE,
      [FROM_SPACE_END_PTR]: fromSpaceEnd,
      [TO_SPACE_START_PTR]: fromSpaceEnd,
      [TO_SPACE_END_PTR]: semispaceEnd,
      [SHADOW_STACK_PTR]: this.memoryEnd,
      [CURR_ENV]: 0,
    };
    for (const name of SHARED_STATE_GLOBALS) {
      this.stateGlobals.set(
        name,
        new WebAssembly.Global({ value: "i32", mutable: true }, initial[name]),
      );
    }
    this.runtimeState.requestInput = host.requestInput;
    this.runtimeState.flushOutput = host.flushOutput;
    const visualizer = host.dataVisualizer;
    if (visualizer) this.runtimeState.drawData = values => void visualizer.sendDrawing(values);
    if (host.timers) {
      this.timers = new WasmTimers(
        this.memory,
        this.memoryEnd,
        {
          getExports: () => this.runtimeState.wasmExports,
          exclusive: task => this.exclusive(task),
          enter: fn => {
            const jspi = getJspi();
            return jspi ? jspi.promising(fn) : fn;
          },
          saveState: () => {
            const stack = this.global(SHADOW_STACK_PTR).value as number;
            return () => {
              // Read from the stack the collector updates, not from an address saved before the
              // call, which a collection may have made stale.
              this.global(CURR_ENV).value = this.globalFrame();
              this.global(SHADOW_STACK_PTR).value = stack;
            };
          },
          startOutput: () => {
            this.runtimeState.output = [];
          },
          takeOutput: () => this.runtimeState.output,
        },
        host.timers,
      );
      this.runtimeState.timers = this.timers;
    }
  }

  private readonly timers?: WasmTimers;
  private idle: Promise<unknown> = Promise.resolve();

  // Chunks and timer callbacks share one heap and one stack, so they run one at a time.
  private exclusive(task: () => Promise<void>): Promise<void> {
    const result = this.idle.then(task);
    this.idle = result.catch(() => undefined);
    return result;
  }

  private global(name: (typeof SHARED_STATE_GLOBALS)[number]): WebAssembly.Global {
    return this.stateGlobals.get(name)!;
  }

  // After a trap the current environment can be a function's, or an imported call's argument
  // frame (no parent), so it can't be followed up to the global frame. The outermost call's saved
  // return environment, at the bottom of the shadow stack, is the global frame at top level, and
  // the GC keeps it up to date; with no call in progress, the current environment is it.
  private globalFrame(): number {
    const view = new DataView(this.memory.buffer);
    const top = this.global(SHADOW_STACK_PTR).value as number;
    for (let p = this.memoryEnd - SHADOW_STACK_SLOT_SIZE; p >= top; p -= SHADOW_STACK_SLOT_SIZE) {
      if (view.getInt32(p, true) === SHADOW_STACK_TAG.CALL_RETURN_ADDR) {
        return view.getUint32(p + 4, true);
      }
    }
    return this.global(CURR_ENV).value as number;
  }

  private buildScript(code: string): { script: string; prelude: string } {
    const { imports, rest } = splitLeadingImports(code);
    let prelude = "";
    if (this.build.first) {
      const groups = [...this.groups, misc, math];
      const fullPrelude = [...groups.map(g => g.prelude), wasmMiscPrelude(this.chapter)].join("\n");
      prelude = omitDefinitions(fullPrelude, importedNames(imports));
    }
    return { script: imports + "\n" + prelude + "\n" + rest + "\n", prelude };
  }

  /** Compiles `code` as the next chunk and runs it. Like compileToWasmAndRun: compile failures
   * come back as `errors`; in interactive mode a runtime error is thrown, carrying what was
   * printed before it. */
  runChunk(
    code: string,
    interactive: boolean,
    prepared?: PreparedModuleBindings,
  ): Promise<WasmRunResult | WasmInteractiveRunResult> {
    let result: Promise<WasmRunResult | WasmInteractiveRunResult> | undefined;
    return this.exclusive(async () => {
      result = this.runChunkNow(code, interactive, prepared);
      await result;
    }).then(() => result!);
  }

  private async runChunkNow(
    code: string,
    interactive: boolean,
    prepared?: PreparedModuleBindings,
  ): Promise<WasmRunResult | WasmInteractiveRunResult> {
    const groups = [...this.groups, misc, math];
    const { script, prelude } = this.buildScript(code);
    // Any chunk can end up running an imported function (one bound by an earlier chunk, or passed
    // to a function an earlier chunk defined), so every chunk gets the call machinery over the
    // shared handle table, and main is always entered through JSPI where it exists.
    const moduleContext: PreparedModuleBindings = prepared ?? {
      names: [],
      values: [],
      handles: this.handles,
      dh: this.host.dh,
      onCallLocation: this.host.onCallLocation,
    };
    moduleContext.sourceOffset = prelude.length + 1;
    // Diagnostics are located against the source of the chunk whose code makes the call, which for
    // a function retained from an earlier chunk is not the one being run now.
    const source = code.endsWith("\n") ? code : code + "\n";
    moduleContext.onCallLocation = (start, end) => {
      this.host.setSource(source);
      this.host.onCallLocation(start, end);
    };
    const jspi = getJspi();
    const callsModules = jspi;

    let wasmExports: WasmExports;
    let nextBuild: WasmSessionBuildState;
    try {
      const compiled = await compileScriptToWasmBinary(
        script,
        interactive,
        {
          chapter: this.chapter,
          groups: this.groups,
          moduleBindings: prepared,
          pageCount: SESSION_PAGE_COUNT,
          session: this.build,
        },
        groups,
      );
      if (!compiled.ok) return createCompileFailureResult(compiled.errors);
      nextBuild = compiled.nextSession!;

      const getExports = () => this.runtimeState.wasmExports;
      const moduleImports = {
        get: prepared
          ? createModuleGet(this.memory, getExports, prepared)
          : () => {
              throw new Error(
                "Module imports are not supported here (no module bindings were supplied)",
              );
            },
        call: callsModules
          ? new jspi.Suspending(
              createModuleCall(this.memory, getExports, compiled.dataEnd, moduleContext),
            )
          : () => {
              throw new Error(
                "Calling an imported module function requires JS Promise Integration (JSPI), " +
                  "which this runtime does not support",
              );
            },
      };
      const state = Object.fromEntries(
        SHARED_STATE_GLOBALS.map(name => [name.slice(1), this.global(name)]),
      );
      this.runtimeState.functionLabels ??= new Map();
      for (const [tag, label] of compiled.functionLabels) {
        this.runtimeState.functionLabels.set(tag, label);
      }
      const instantiated = await WebAssembly.instantiate(compiled.wasm, {
        ...createHostImports(this.memory, this.runtimeState, compiled.dataEnd, index =>
          hostrefDisplay(moduleContext, Number(index)),
        ),
        js: { memory: this.memory },
        modules: moduleImports,
        state: { ...state, apply_table: this.applyTable },
      });
      wasmExports = instantiated.instance.exports as WasmExports;
    } catch (error) {
      if (error instanceof Error) return createCompileFailureResult([error]);
      throw error;
    }

    const firstNewTag = this.build.tagBase;
    this.build = nextBuild;
    for (let tag = firstNewTag; tag < nextBuild.tagBase; tag++) {
      this.applyTable.set(tag, wasmExports.apply);
    }
    this.runtimeState.wasmExports = wasmExports;
    this.timers?.createTable(wasmExports);
    this.runtimeState.output = [];
    this.runtimeState.rawOutputs = [];

    const runMain: () => [number, bigint] | Promise<[number, bigint]> = callsModules
      ? jspi.promising(wasmExports.main)
      : wasmExports.main;

    try {
      const rawResult = await runMain();
      if (!interactive) {
        return {
          prints: this.runtimeState.output,
          rawOutputs: this.runtimeState.rawOutputs,
          errors: [],
          rawResult: null,
          renderedResult: null,
          debugFunctions: wasmExports,
        };
      }
      wasmExports.log(rawResult[0], rawResult[1]);
      const renderedResult = this.runtimeState.output.pop();
      if (renderedResult == null) throw new Error("Main function did not produce any output");
      return {
        prints: this.runtimeState.output,
        rawOutputs: this.runtimeState.rawOutputs,
        errors: [],
        rawResult,
        renderedResult,
        debugFunctions: wasmExports,
      };
    } catch (error) {
      if (interactive) {
        if (error instanceof Error) (error as WasmRuntimeError).prints = this.runtimeState.output;
        throw error;
      }
      return {
        prints: this.runtimeState.output,
        rawOutputs: this.runtimeState.rawOutputs,
        errors: [error instanceof Error ? error : new Error(String(error))],
        rawResult: null,
        renderedResult: null,
        debugFunctions: wasmExports,
      };
    } finally {
      const frame = this.globalFrame();
      this.global(SHADOW_STACK_PTR).value = this.memoryEnd - (this.timers?.reservedStackBytes ?? 0);
      this.global(CURR_ENV).value = frame;
    }
  }
}
