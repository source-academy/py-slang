import { TypedPythonChecker, type ProposedChunk } from "./checker";
import { DEFAULT_TIMEOUT_MS, type WorkerLike } from "./client";
import type { TypeDiagnostic } from "./diagnostics";
import { TypeCheckerUnavailableError } from "./errors";
import { opaqueTypeNames } from "./module-description";
import { temporaryDescriptions, type DescriptionSource } from "./modules";
import type { ChunkChecker } from "./typed-chunk";

/** Where the worker of the Python §4 Typed checker is published: next to the evaluators. */
export const TYPED_PY4_CHECKER_URL = "https://source-academy.github.io/py-slang/TypedPy4Checker.js";

/** Starts the browser checker. Download and worker initialization each have a 30-second deadline; startup failure releases worker resources. */
export async function startBrowserChecker(
  url: string = TYPED_PY4_CHECKER_URL,
): Promise<TypedPythonChecker> {
  const script = new Blob([await downloadChecker(url)], { type: "text/javascript" });
  return TypedPythonChecker.start(() => createBrowserWorker(script));
}

async function downloadChecker(url: string): Promise<string> {
  const controller = new AbortController();
  const timeoutError = new Error(
    `the type checker script did not load within ${DEFAULT_TIMEOUT_MS} ms`,
  );
  const deadline = setTimeout(() => controller.abort(timeoutError), DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return await response.text();
  } catch (error) {
    if (controller.signal.aborted) throw timeoutError;
    throw error;
  } finally {
    clearTimeout(deadline);
    // An HTTP failure can leave a response body unread.
    controller.abort();
  }
}

function createBrowserWorker(script: Blob): WorkerLike {
  const url = URL.createObjectURL(script);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    URL.revokeObjectURL(url);
  };
  let worker: Worker;
  try {
    worker = new Worker(url);
  } catch (error) {
    release();
    throw error;
  }
  const adapter: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(message, transfer) {
      worker.postMessage(message, transfer ?? []);
    },
    terminate() {
      worker.onmessage = null;
      worker.onerror = null;
      try {
        worker.terminate();
      } finally {
        release();
      }
    },
  };
  // The first event ends use of this URL; later workers get fresh URLs.
  worker.onmessage = event => {
    release();
    adapter.onmessage?.(event);
  };
  worker.onerror = event => {
    release();
    adapter.onerror?.(event);
  };
  return adapter;
}

/**
 * The checker, started when it is first needed (or when {@link preload} says so). A checker that
 * cannot be started, or that fails while it is in use (its worker died, or a check timed out), is an
 * error ({@link TypeCheckerUnavailableError}) and the program is not run unchecked; it is dropped, and
 * the next run starts another. That one is told the chunks of the session that were accepted, so
 * that a chunk can still use the names of the earlier ones.
 */
export class LazyChecker implements ChunkChecker {
  private checker?: Promise<TypedPythonChecker>;
  /** The chunks of the session that were accepted, in order. */
  private readonly accepted: string[] = [];

  /**
   * `descriptions` is what the checker that `start` makes uses to know the types of modules (the same
   * source, so that the names that are only types are the same).
   */
  constructor(
    private readonly start: () => Promise<TypedPythonChecker> = startBrowserChecker,
    private readonly descriptions: DescriptionSource = temporaryDescriptions,
  ) {}

  /** The names that accepted chunks bound only as types: kept here, so that a new checker is told nothing of them. */
  private readonly typeBindingNames = new Set<string>();

  typeBindings(): ReadonlySet<string> {
    return this.typeBindingNames;
  }

  rememberTypeBindings(types: ReadonlySet<string>, rebound: ReadonlySet<string>): void {
    for (const name of rebound) this.typeBindingNames.delete(name);
    for (const name of types) this.typeBindingNames.add(name);
  }

  /** The names that a module defines only as types: known without waiting for the checker to load. */
  typeNames(module: string): ReadonlySet<string> | undefined {
    const description = this.descriptions(module);
    return description && description.module === module ? opaqueTypeNames(description) : undefined;
  }

  /** Starts loading now, so that the checker is ready when the first program is run. */
  preload(): void {
    this.get().catch(() => undefined);
  }

  proposeChunk(source: string): Promise<ProposedChunk> {
    return this.guarded(async checker => {
      const proposed = await checker.proposeChunk(source);
      return {
        diagnostics: proposed.diagnostics,
        accept: () => {
          proposed.accept();
          this.accepted.push(source);
        },
      };
    });
  }

  check(source: string): Promise<TypeDiagnostic[]> {
    return this.guarded(checker => checker.check(source));
  }

  private async guarded<T>(use: (checker: TypedPythonChecker) => Promise<T>): Promise<T> {
    const promise = this.get();
    try {
      return await use(await promise);
    } catch (cause) {
      // Not the checker's findings (those are diagnostics): it does not work. Do not keep it.
      if (this.checker === promise) this.drop();
      throw cause instanceof TypeCheckerUnavailableError
        ? cause
        : new TypeCheckerUnavailableError(cause);
    }
  }

  private get(): Promise<TypedPythonChecker> {
    this.checker ??= this.start().then(async checker => {
      try {
        // A new checker has seen none of the session: tell it what was accepted.
        for (const source of this.accepted) (await checker.proposeChunk(source)).accept();
      } catch (cause) {
        checker.dispose();
        throw cause;
      }
      return checker;
    });
    const promise = this.checker;
    promise.catch(() => {
      if (this.checker === promise) this.checker = undefined;
    });
    return promise;
  }

  private drop(): void {
    const dropped = this.checker;
    this.checker = undefined;
    dropped?.then(checker => checker.dispose()).catch(() => undefined);
  }
}
