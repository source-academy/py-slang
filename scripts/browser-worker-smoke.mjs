import { readFileSync } from "node:fs";
import { MessageChannel, MessagePort, parentPort, workerData } from "node:worker_threads";
import vm from "node:vm";

class WorkerGlobalScope {}
const scope = Object.assign(new WorkerGlobalScope(), {
  WorkerGlobalScope,
  ReadableStream,
  WritableStream,
  TransformStream,
  TextEncoderStream,
  TextDecoderStream,
  DOMException,
  Event,
  MessageEvent,
  structuredClone,
  MessageChannel,
  MessagePort,
  TextEncoder,
  TextDecoder,
  URL,
  Blob,
  AbortController,
  WebAssembly,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  atob,
  btoa,
  performance,
  console: {
    ...console,
    error(...messages) {
      parentPort.postMessage({ browserFailure: messages.map(String).join(" ") });
    },
  },
  location: { href: "blob:https://sourceacademy.test/evaluator" },
  fetch() {
    throw new Error("The evaluator tried to fetch an external asset");
  },
  addEventListener(type, listener) {
    if (type === "message") parentPort.on("message", data => listener({ data }));
  },
  postMessage(message, transfer) {
    parentPort.postMessage(message, transfer);
  },
});
scope.self = scope;
vm.runInContext(readFileSync(workerData.file, "utf8"), vm.createContext(scope), {
  filename: workerData.file,
});
parentPort.postMessage({
  browserProbe: true,
  document: typeof scope.document,
  process: typeof scope.process,
  require: typeof scope.require,
  node_module: typeof scope.node_module,
});
