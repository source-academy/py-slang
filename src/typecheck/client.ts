import { WORKSPACE_ROOT } from "./constants";
import {
  configurationSchema,
  messageSchema,
  publicationSchema,
  workerRequestSchema,
  type LspDiagnostic,
  type Message,
  type PublishDiagnostics,
} from "./protocol";

export type { LspDiagnostic } from "./protocol";

/** The worker capabilities required by the language-server client. */
export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  terminate(): void;
}

export type WorkerFactory = () => WorkerLike;

interface PendingCheck {
  version: number;
  latest?: LspDiagnostic[];
  flushing: boolean;
  resolve(diagnostics: LspDiagnostic[]): void;
  reject(error: Error): void;
}

export const DEFAULT_TIMEOUT_MS = 30_000;

export function fileUri(name: string): string {
  return `file://${WORKSPACE_ROOT}/${name}`;
}

/** Queues checks against a browser or Node worker running the language server. */
export class PyrightClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve(v: unknown): void; reject(e: Error): void }
  >();
  private readonly versions = new Map<string, number>();

  private readonly waiting = new Map<string, PendingCheck>();

  private analyzing = false;
  private readonly workers: WorkerLike[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;

  private constructor(
    private readonly worker: WorkerLike,
    private readonly createWorker: WorkerFactory,
  ) {
    this.workers.push(worker);
    worker.onmessage = event => this.receive(event.data);
    worker.onerror = event =>
      this.fail(new Error(`the type checker's worker failed: ${String(event)}`));
  }

  /** Starts the server within timeoutMs; a failed start terminates all workers it created. */
  static async start(
    createWorker: WorkerFactory,
    files: Record<string, string> = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<PyrightClient> {
    const client = new PyrightClient(createWorker(), createWorker);
    const deadline = setTimeout(
      () => client.fail(new Error(`the type checker did not initialize within ${timeoutMs} ms`)),
      timeoutMs,
    );
    try {
      client.worker.postMessage({ type: "browser/boot", mode: "foreground" });
      const embedded = Object.fromEntries(
        Object.entries(files).map(([name, text]) => [`${WORKSPACE_ROOT}/${name}`, text]),
      );
      await client.request("initialize", {
        processId: null,
        rootUri: `file://${WORKSPACE_ROOT}`,
        workspaceFolders: [{ uri: `file://${WORKSPACE_ROOT}`, name: "workspace" }],
        capabilities: { textDocument: { publishDiagnostics: {} } },
        initializationOptions: { files: embedded },
      });
      client.notify("initialized", {});
      return client;
    } catch (error) {
      client.dispose();
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  }

  /** Checks a new version of a file and returns its diagnostics, including warnings and hints. */
  check(name: string, text: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<LspDiagnostic[]> {
    const result = this.queue.then(() => this.checkNow(name, text, timeoutMs));
    this.queue = result.catch(() => undefined);
    return result;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.fail(new Error("the type checker was disposed"));
    for (const worker of this.workers) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
    this.workers.length = 0;
  }

  private checkNow(name: string, text: string, timeoutMs: number): Promise<LspDiagnostic[]> {
    if (this.disposed) return Promise.reject(new Error("the type checker was disposed"));
    const uri = fileUri(name);
    const version = (this.versions.get(uri) ?? 0) + 1;
    this.versions.set(uri, version);

    const answer = this.waitForDiagnostics(uri, version, timeoutMs);
    this.openDocument(uri, version, text);
    return answer;
  }

  private waitForDiagnostics(
    uri: string,
    version: number,
    timeoutMs: number,
  ): Promise<LspDiagnostic[]> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(uri);
        reject(new Error(`the type checker did not answer within ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiting.set(uri, {
        version,
        flushing: false,
        resolve: diagnostics => {
          clearTimeout(timer);
          this.waiting.delete(uri);
          resolve(diagnostics);
        },
        reject: error => {
          clearTimeout(timer);
          this.waiting.delete(uri);
          reject(error);
        },
      });
    });
  }

  private openDocument(uri: string, version: number, text: string): void {
    if (version === 1) {
      this.notify("pyright/createFile", { uri });
    } else {
      // Reopening avoids the language server's debounce on changes.
      this.notify("textDocument/didClose", { textDocument: { uri } });
    }
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "python", version, text },
    });
  }

  private send(message: Message): void {
    this.worker.postMessage({ jsonrpc: "2.0", ...message });
  }

  private request(method: string, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    this.send({ method, params });
  }

  private receive(raw: unknown): void {
    const parsed = messageSchema.safeParse(raw);
    if (!parsed.success) {
      this.fail(new Error("the type checker sent an invalid message"));
      return;
    }
    const message = parsed.data;
    this.dispatch(message);
  }

  private dispatch(message: Message): void {
    if (message.type === "browser/newWorker") {
      return this.startBackgroundWorker(message);
    }
    switch (message.method) {
      case "pyright/beginProgress":
        return this.updateProgress(true);
      case "pyright/endProgress":
        return this.updateProgress(false);
      case "textDocument/publishDiagnostics":
        return this.receiveDiagnostics(message.params);
    }
    if (message.id === undefined) return;
    if (message.method === undefined) this.completeRequest(message);
    else this.answerRequest(message);
  }

  private startBackgroundWorker(message: Message): void {
    const request = workerRequestSchema.safeParse(message);
    if (!request.success) {
      this.fail(new Error("the type checker sent an invalid worker request"));
      return;
    }
    const background = this.createWorker();
    background.onerror = event =>
      this.fail(new Error(`the type checker's background worker failed: ${String(event)}`));
    this.workers.push(background);
    background.postMessage(
      {
        type: "browser/boot",
        mode: "background",
        port: request.data.port,
        initialData: request.data.initialData,
      },
      [request.data.port],
    );
  }

  private updateProgress(analyzing: boolean): void {
    this.analyzing = analyzing;
    if (!analyzing) {
      for (const waiting of [...this.waiting.entries()]) this.flush(...waiting);
    }
  }

  private receiveDiagnostics(params: unknown): void {
    const publication = publicationSchema.safeParse(params);
    if (!publication.success) {
      this.fail(new Error("the type checker sent invalid diagnostics"));
      return;
    }
    this.published(publication.data);
  }

  private completeRequest(message: Message): void {
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    this.pending.delete(message.id);
    if (message.error) pending?.reject(new Error(JSON.stringify(message.error)));
    else pending?.resolve(message.result);
  }

  private answerRequest(message: Message): void {
    if (message.method !== "workspace/configuration") {
      this.send({ id: message.id, result: null });
      return;
    }
    const configuration = configurationSchema.safeParse(message.params);
    if (!configuration.success) {
      this.send({
        id: message.id,
        error: { code: -32602, message: "Invalid workspace/configuration parameters" },
      });
      return;
    }
    this.send({ id: message.id, result: (configuration.data?.items ?? []).map(() => ({})) });
  }

  // Publications can repeat per version; accept the latest after progress ends and a response barrier.
  private published({ uri, version, diagnostics }: PublishDiagnostics): void {
    const waiting = this.waiting.get(uri);
    if (!waiting || version !== waiting.version) return;
    waiting.latest = diagnostics;
    this.flush(uri, waiting);
  }

  private flush(uri: string, waiting: PendingCheck): void {
    if (this.analyzing || waiting.latest === undefined || waiting.flushing) return;
    waiting.flushing = true;
    const answered = () => {
      waiting.flushing = false;

      if (this.analyzing || waiting.latest === undefined) return;
      if (this.waiting.get(uri) === waiting) waiting.resolve(waiting.latest);
    };
    // Even an unknown-command response orders earlier diagnostics before this result.
    this.request("workspace/executeCommand", { command: "py-slang.barrier", arguments: [] }).then(
      answered,
      answered,
    );
  }

  private fail(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const waiting of [...this.waiting.values()]) waiting.reject(error);
  }
}
