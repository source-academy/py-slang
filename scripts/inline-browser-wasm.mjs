import wasm from "@rollup/plugin-wasm";

const INLINE_LIMIT = 512 * 1024;

/** Inlines WASM for blob workers and rejects assets that exceed the build budget. */
export function inlineBrowserWasm() {
  return [
    wasm({ maxFileSize: INLINE_LIMIT, targetEnv: "browser" }),
    {
      name: "inline-browser-wasm",
      generateBundle(_options, bundle) {
        for (const output of Object.values(bundle)) {
          if (output.type === "asset" && output.fileName.endsWith(".wasm")) {
            this.error(
              `${output.fileName}: WASM exceeds the ${INLINE_LIMIT}-byte inline limit. ` +
                "Review the blob-worker asset policy before increasing the limit.",
            );
          }
        }
      },
    },
  ];
}
