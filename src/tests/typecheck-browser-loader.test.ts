import { DEFAULT_TIMEOUT_MS, type WorkerLike } from "../typecheck/client";
import { LazyChecker, startBrowserChecker } from "../typecheck/loader";

function untilAbort(signal: AbortSignal | null | undefined, error?: DOMException): Promise<never> {
  if (!signal) throw new Error("The download must have a cancellation signal");
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(error ?? signal.reason), { once: true });
  });
}

class BrowserWorker implements WorkerLike {
  onmessage: WorkerLike["onmessage"] = null;
  onerror: WorkerLike["onerror"] = null;
  terminate = jest.fn();
  constructor(readonly url: string) {}
  postMessage = jest.fn((raw: unknown) => {
    const message = raw as { id?: number; method?: string };
    if (message.method === "initialize") this.emit({ id: message.id, result: {} });
  });
  emit(data: unknown): void {
    this.onmessage?.({ data });
  }
}

describe("browser checker download and worker ownership", () => {
  const originalWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  let created: BrowserWorker[];
  let construct: jest.Mock;
  let fetchScript: jest.SpyInstance;
  let createUrl: jest.SpyInstance;
  let revokeUrl: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    created = [];
    construct = jest.fn((url: string) => {
      const worker = new BrowserWorker(url);
      created.push(worker);
      return worker;
    });
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: construct });
    fetchScript = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response("checker script"));
    createUrl = jest
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:checker-${createUrl.mock.calls.length}`);
    revokeUrl = jest.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalWorker) Object.defineProperty(globalThis, "Worker", originalWorker);
    else Reflect.deleteProperty(globalThis, "Worker");
    jest.useRealTimers();
  });

  test.each(["network", "HTTP", "body"])(
    "a %s failure creates no worker or blob URL",
    async failure => {
      if (failure === "network") fetchScript.mockRejectedValueOnce(new Error("network failed"));
      if (failure === "HTTP")
        fetchScript.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
      if (failure === "body") {
        const response = new Response("unused");
        jest.spyOn(response, "text").mockRejectedValueOnce(new Error("body failed"));
        fetchScript.mockResolvedValueOnce(response);
      }
      await expect(startBrowserChecker()).rejects.toThrow(
        failure === "HTTP" ? "HTTP 503" : `${failure} failed`,
      );
      expect(fetchScript.mock.calls[0][1].signal.aborted).toBe(true);
      expect(construct).not.toHaveBeenCalled();
      expect(createUrl).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  test.each(["headers", "body"])("the download deadline cancels stalled %s", async stage => {
    fetchScript.mockImplementationOnce((_url, options?: RequestInit) => {
      if (stage === "headers") return untilAbort(options?.signal);
      const response = new Response("unused");
      jest
        .spyOn(response, "text")
        .mockImplementation(() =>
          untilAbort(options?.signal, new DOMException("Aborted", "AbortError")),
        );
      return Promise.resolve(response);
    });
    const startup = startBrowserChecker();
    const rejected = expect(startup).rejects.toThrow(
      `did not load within ${DEFAULT_TIMEOUT_MS} ms`,
    );
    await jest.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    await rejected;
    expect(fetchScript.mock.calls[0][1].signal.aborted).toBe(true);
    expect(createUrl).not.toHaveBeenCalled();
    expect(construct).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  test("a constructor failure releases its URL", async () => {
    construct.mockImplementationOnce(() => {
      throw new Error("construction failed");
    });
    await expect(startBrowserChecker()).rejects.toThrow("construction failed");
    expect(revokeUrl.mock.calls).toEqual([["blob:checker-1"]]);
    expect(jest.getTimerCount()).toBe(0);
  });

  test.each(["boot", "initialize", "error"])(
    "a %s failure terminates the worker and releases its URL once",
    async stage => {
      construct.mockImplementationOnce((url: string) => {
        const worker = new BrowserWorker(url);
        created.push(worker);
        worker.postMessage.mockImplementation(raw => {
          const message = raw as { id?: number; method?: string };
          if (stage === "boot") throw new Error("boot failed");
          if (message.method !== "initialize") return;
          if (stage === "error") worker.onerror?.(new Error("worker failed"));
          else
            worker.emit({ id: message.id, error: { code: -1, message: "initialization failed" } });
        });
        return worker;
      });
      await expect(startBrowserChecker()).rejects.toThrow(/failed/);
      expect(created[0].terminate).toHaveBeenCalledTimes(1);
      expect(created[0].onmessage).toBeNull();
      expect(created[0].onerror).toBeNull();
      expect(revokeUrl.mock.calls).toEqual([["blob:checker-1"]]);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  test("silent initialization releases its URL at the initialization deadline", async () => {
    construct.mockImplementationOnce((url: string) => {
      const worker = new BrowserWorker(url);
      worker.postMessage.mockImplementation(() => undefined);
      created.push(worker);
      return worker;
    });
    const startup = startBrowserChecker();
    const rejected = expect(startup).rejects.toThrow(
      `did not initialize within ${DEFAULT_TIMEOUT_MS} ms`,
    );
    await jest.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    await rejected;
    expect(created[0].terminate).toHaveBeenCalledTimes(1);
    expect(revokeUrl.mock.calls).toEqual([["blob:checker-1"]]);
    expect(jest.getTimerCount()).toBe(0);
  });

  test.each(["ready", "silent"])(
    "a %s background worker gets a fresh URL after foreground release",
    async state => {
      const checker = await startBrowserChecker();
      expect(revokeUrl.mock.calls).toEqual([["blob:checker-1"]]);
      const port = { postMessage: jest.fn() };
      created[0].emit({ type: "browser/newWorker", port, initialData: null });
      expect(created.map(worker => worker.url)).toEqual(["blob:checker-1", "blob:checker-2"]);
      expect(createUrl.mock.calls[0][0]).toBe(createUrl.mock.calls[1][0]);
      expect(created[1].postMessage).toHaveBeenCalledWith(
        { type: "browser/boot", mode: "background", port, initialData: null },
        [port],
      );
      if (state === "ready") created[1].emit({ ready: true });
      checker.dispose();
      checker.dispose();
      expect(created.every(worker => worker.terminate.mock.calls.length === 1)).toBe(true);
      expect(revokeUrl.mock.calls).toEqual([["blob:checker-1"], ["blob:checker-2"]]);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  test("LazyChecker drops a failed download and can start a fresh checker", async () => {
    fetchScript.mockRejectedValueOnce(new Error("offline"));
    const started: Awaited<ReturnType<typeof startBrowserChecker>>[] = [];
    const start = jest.fn(async () => {
      const checker = await startBrowserChecker();
      started.push(checker);
      jest.spyOn(checker, "proposeChunk").mockResolvedValue({ diagnostics: [], accept: jest.fn() });
      return checker;
    });
    const lazy = new LazyChecker(start);
    await expect(lazy.proposeChunk("x: int = 1\n")).rejects.toMatchObject({
      name: "TypeCheckerUnavailableError",
    });
    await expect(lazy.proposeChunk("x: int = 1\n")).resolves.toMatchObject({ diagnostics: [] });
    expect(start).toHaveBeenCalledTimes(2);
    expect(fetchScript).toHaveBeenCalledTimes(2);
    expect(started).toHaveLength(1);
    started[0].dispose();
    expect(jest.getTimerCount()).toBe(0);
  });
});
