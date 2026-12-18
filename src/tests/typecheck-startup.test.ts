import { PyrightClient, type WorkerLike } from "../typecheck/client";

function worker(onSend: (message: unknown, emit: (message: unknown) => void) => void): WorkerLike {
  const result: WorkerLike = {
    onmessage: null,
    onerror: null,
    terminate: jest.fn(),
    postMessage: message => onSend(message, response => result.onmessage?.({ data: response })),
  };
  return result;
}

describe("checker startup ownership", () => {
  afterEach(() => jest.useRealTimers());

  test("terminates the worker when initialization is rejected", async () => {
    const server = worker((raw, emit) => {
      const message = raw as { id?: number; method?: string };
      if (message.method === "initialize") {
        emit({ id: message.id, error: { code: -1, message: "initialization failed" } });
      }
    });
    await expect(PyrightClient.start(() => server)).rejects.toThrow("initialization failed");
    expect(server.terminate).toHaveBeenCalledTimes(1);
    expect(server.onmessage).toBeNull();
    expect(server.onerror).toBeNull();
  });

  test("terminates the worker when boot throws", async () => {
    const server = worker(() => {
      throw new Error("boot failed");
    });
    await expect(PyrightClient.start(() => server)).rejects.toThrow("boot failed");
    expect(server.terminate).toHaveBeenCalledTimes(1);
  });

  test("bounds silent initialization and allows a fresh attempt", async () => {
    jest.useFakeTimers();
    const silent = worker(() => undefined);
    const startup = PyrightClient.start(() => silent, {}, 50);
    const rejected = expect(startup).rejects.toThrow("did not initialize within 50 ms");
    await jest.advanceTimersByTimeAsync(50);
    await rejected;
    expect(silent.terminate).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);

    const responsive = worker((raw, emit) => {
      const message = raw as { id?: number; method?: string };
      if (message.method === "initialize") emit({ id: message.id, result: {} });
    });
    const client = await PyrightClient.start(() => responsive, {}, 50);
    expect(jest.getTimerCount()).toBe(0);
    client.dispose();
    client.dispose();
    expect(responsive.terminate).toHaveBeenCalledTimes(1);
  });

  test("terminates background workers created before initialization fails", async () => {
    const background = worker(() => undefined);
    const foreground = worker((raw, emit) => {
      const message = raw as { id?: number; method?: string };
      if (message.method === "initialize") {
        emit({ type: "browser/newWorker", port: { postMessage() {} }, initialData: null });
        emit({ id: message.id, error: { code: -1, message: "failed" } });
      }
    });
    const factory = jest.fn().mockReturnValueOnce(foreground).mockReturnValueOnce(background);
    await expect(PyrightClient.start(factory)).rejects.toThrow("failed");
    expect(foreground.terminate).toHaveBeenCalledTimes(1);
    expect(background.terminate).toHaveBeenCalledTimes(1);
  });
});
