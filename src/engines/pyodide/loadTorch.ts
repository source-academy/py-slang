import type { PyodideInterface } from "pyodide";
import type { PyProxy } from "pyodide/ffi";
import bridgeCode from "../../../node_modules/@sourceacademy/torch/pyodide_bridge.py";

// The bridge builds one `torch` object whose `nn`, `nn.functional` and `optim` are attributes.
// Registering each of them as a module lets Python's own import statement resolve `import torch.nn
// as nn` and `from torch.nn import Linear`, which an attribute alone does not.
const REGISTER_MODULES = `
import sys
sys.modules["torch"] = torch
sys.modules["torch.nn"] = torch.nn
sys.modules["torch.nn.functional"] = torch.nn.functional
sys.modules["torch.optim"] = torch.optim
`;

/**
 * Makes `import torch` work in `pyodide`: runs the PyTorch-shaped Python bridge shipped with
 * `@sourceacademy/torch` over its JavaScript implementation, in `namespace` (not the user's
 * globals), and registers the result in `sys.modules`.
 */
export async function loadTorch(pyodide: PyodideInterface, namespace: PyProxy): Promise<void> {
  const jsTorch = await import("@sourceacademy/torch");
  namespace.set("js_torch", jsTorch);
  await pyodide.runPythonAsync(bridgeCode, { globals: namespace });
  await pyodide.runPythonAsync(REGISTER_MODULES, { globals: namespace });
}
