import nodeResolve from "@rollup/plugin-node-resolve";
import terser from "@rollup/plugin-terser";
import typescript from "@rollup/plugin-typescript";
import json from "@rollup/plugin-json";
import commonjs from "@rollup/plugin-commonjs";
import nodePolyfills from "rollup-plugin-polyfill-node";
import replace from "@rollup/plugin-replace";
import { inlineBrowserWasm } from "./scripts/inline-browser-wasm.mjs";
import { pynterBrowser } from "./scripts/pynter-browser.mjs";
import { readFileSync } from "node:fs";

// Env EVALUATOR is set by scripts/build.ts.
const EVALUATOR = process.env.EVALUATOR;
if (!EVALUATOR) {
  throw new Error("EVALUATOR env var must be set. Use scripts/build.ts.");
}

// The Python bridge of @sourceacademy/torch has to run inside pyodide, so the single-file bundle
// carries its text; a worker has no file system to read it from at run time.
function rawPy() {
  return {
    name: "raw-py",
    load(id) {
      if (id.endsWith(".py")) return `export default ${JSON.stringify(readFileSync(id, "utf-8"))};`;
    },
  };
}

// Pyodide 314 imports "ws" on its Node-only path. The bundled package runs at
// load and throws in a worker, because the util polyfill has no `types`.
function stubWs() {
  return {
    name: "stub-ws",
    resolveId(id) {
      if (id === "ws") return "\0stub-ws";
    },
    load(id) {
      if (id === "\0stub-ws") return "export default {};";
    },
  };
}

function plugins() {
  return [
    rawPy(),
    stubWs(),
    replace({
      preventAssignment: true,
      values: { __EVALUATOR__: EVALUATOR },
    }),
    pynterBrowser(),
    commonjs({ include: ["node_modules/**"] }),
    json(),
    ...inlineBrowserWasm(),
    typescript(),
    nodeResolve(),
    nodePolyfills(),
    terser({
      compress: { dead_code: true, passes: 3 },
    }),
  ];
}

/**
 * @type {import('rollup').RollupOptions}
 */
const config = {
  treeshake: {
    moduleSideEffects: false,
  },
  input: "src/conductor/initialise.ts",
  output: {
    file: `dist/${EVALUATOR}.js`,
    format: "iife",
    name: "PySlangWorker",
    sourcemap: true,
    // pyodide's own loader uses a dynamic import() for a Node-only path;
    // a single-file iife bundle can't code-split it out, so inline it.
    inlineDynamicImports: true,
  },
  plugins: plugins(),
};

export default config;
