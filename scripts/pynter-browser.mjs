const FILESYSTEM = "\0pynter-browser-filesystem";

/** Isolates Pynter's Node-only filesystem import from browser bundles. */
export function pynterBrowser() {
  return {
    name: "pynter-browser",
    resolveId(source, importer) {
      if (
        source === "node:fs" &&
        importer?.replaceAll("\\", "/").endsWith("/@sourceacademy/pynter-wasm/pynterwasm.js")
      ) {
        return FILESYSTEM;
      }
    },
    load(id) {
      if (id === FILESYSTEM) {
        return 'export function readFileSync() { throw new Error("Pynter browser builds cannot read Node files"); }';
      }
    },
  };
}
