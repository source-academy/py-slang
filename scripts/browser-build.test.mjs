import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { test } from "node:test";
import { rollup } from "rollup";
import { Conduit } from "@sourceacademy/conductor/conduit";
import { BasicHostPlugin } from "@sourceacademy/conductor/host";
import { RunnerStatus } from "@sourceacademy/conductor/types";
import { inlineBrowserWasm } from "./inline-browser-wasm.mjs";

test("small WASM stays inline without Node decoding helpers", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "py-slang-inline-"));
  let bundle;
  try {
    const entry = path.join(directory, "entry.js");
    await writeFile(entry, 'export { default } from "./module.wasm";');
    await writeFile(
      path.join(directory, "module.wasm"),
      Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]),
    );
    bundle = await rollup({ input: entry, plugins: inlineBrowserWasm() });
    const result = await bundle.generate({ format: "es" });
    assert.equal(result.output.length, 1);
    assert.equal(result.output[0].type, "chunk");
    assert.doesNotMatch(result.output[0].code, /require\(|Buffer\.from/);
  } finally {
    await bundle?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a WASM asset above the inline budget fails instead of emitting a relative fetch", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "py-slang-oversize-"));
  let bundle;
  try {
    const entry = path.join(directory, "entry.js");
    await writeFile(entry, 'export { default } from "./module.wasm";');
    await writeFile(path.join(directory, "module.wasm"), Buffer.alloc(512 * 1024 + 1));
    bundle = await rollup({ input: entry, plugins: inlineBrowserWasm() });
    await assert.rejects(bundle.generate({ format: "es" }), /exceeds the 524288-byte inline limit/);
  } finally {
    await bundle?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function runWorker(file, signal, scenario = {}) {
  const worker = new Worker(new URL("./browser-worker-smoke.mjs", import.meta.url), {
    workerData: { file },
  });
  const outputs = [];
  const errors = [];
  let probe;
  let evaluated = false;
  const complete = () => {
    if (probe && (scenario.error ? errors.length > 0 : evaluated)) finish();
  };
  let finish;
  let fail;
  const done = new Promise((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const deadline = setTimeout(
    () => fail(new Error("Evaluator worker smoke test timed out")),
    15_000,
  );
  worker.on("error", fail);
  const aborted = () => fail(signal.reason);
  signal.addEventListener("abort", aborted, { once: true });
  worker.on("message", message => {
    if (message.browserFailure) fail(new Error(message.browserFailure));
    if (message.browserProbe) {
      probe = message;
      complete();
    }
  });
  const conduit = new Conduit(
    {
      postMessage: (message, transfer) => worker.postMessage(message, transfer),
      addEventListener(type, listener) {
        if (type === "message")
          worker.on("message", data => {
            if (Array.isArray(data)) listener({ data });
          });
      },
    },
    true,
  );
  class Host extends BasicHostPlugin {
    async requestFile(fileName) {
      return scenario.files ? scenario.files[fileName] : "print(6 * 7)\n";
    }
    async requestLoadPlugin() {}
    queryPluginResolutions() {
      return {};
    }
    receiveOutput(message) {
      outputs.push(message);
    }
    receiveError(error) {
      if (!scenario.error) fail(new Error(error.message ?? String(error)));
      errors.push(error);
      complete();
    }
    receiveStatusUpdate(status) {
      if (status === RunnerStatus.ERROR && !scenario.error)
        fail(new Error("Evaluator reported an error status"));
      if (status === RunnerStatus.EVAL_READY) {
        evaluated = true;
        complete();
      }
    }
  }
  try {
    conduit.registerPlugin(Host).startEvaluator("/main.py");
    await done;
    if (scenario.error) {
      assert.equal(errors.length, 1);
      scenario.error(errors[0]);
    } else assert.match(outputs.join(""), /^42\n?$/);
    assert.deepEqual(probe, {
      browserProbe: true,
      document: "undefined",
      process: "undefined",
      require: "undefined",
      node_module: "undefined",
    });
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", aborted);
    conduit.terminate();
    await worker.terminate();
  }
}

for (const target of ["PyPvmlPynterEvaluator", "Py2JsEvaluator2", "PyCseEvaluator3"]) {
  test(
    `${target} runs in a worker without DOM or Node globals`,
    { timeout: 20_000 },
    async context => {
      await runWorker(path.resolve("dist", `${target}.js`), context.signal);
    },
  );
}

test(
  "py2js imported-file diagnostics survive the Conductor worker boundary",
  { timeout: 20_000 },
  async context => {
    await runWorker(path.resolve("dist", "Py2JsEvaluator2.js"), context.signal, {
      files: {
        "/main.py": "from .helpers import broken\nbroken()\n",
        "/helpers.py": "def broken():\n    return head(None)\n",
      },
      error(error) {
        assert.equal(error.fileName, "/helpers.py");
        assert.equal(error.originalLine, 2);
        assert.equal(error.originalColumn, 11);
        assert.equal(error.line, undefined);
        assert.equal(error.column, undefined);
        assert.match(error.message, /File "\/helpers.py", line 2, column 12/);
        assert.equal(typeof error.name, "string");
        assert.equal(typeof error.errorType, "string");
      },
    });
  },
);
