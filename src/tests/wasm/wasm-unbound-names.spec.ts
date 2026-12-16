import { compileToWasmAndRun } from "../../engines/wasm";

const cases = [
  [
    "explicit global read before assignment",
    "def reader():\n    global fresh\n    return fresh\nreader()\n",
    "NameError",
  ],
  [
    "implicit module read reserved by another function",
    "def setter():\n    global fresh\n    fresh = 1\ndef reader():\n    return fresh\nreader()\n",
    "NameError",
  ],
  [
    "a nested lambda inherits an enclosing global declaration",
    "def outer():\n    fresh = 7\n    def middle():\n        global fresh\n        return lambda: fresh\n    return middle()\nreader = outer()\nreader()\n",
    "NameError",
  ],
  [
    "an unassigned top-level conditional declaration",
    "if False:\n    fresh = 1\nfresh\n",
    "NameError",
  ],
  [
    "ordinary unassigned locals retain their diagnostic",
    "def reader():\n    if False:\n        fresh = 1\n    return fresh\nreader()\n",
    "UnassignedLocalError",
  ],
  [
    "a local shadows an assigned module name",
    "fresh = 9\ndef reader():\n    if False:\n        fresh = 1\n    return fresh\nreader()\n",
    "UnassignedLocalError",
  ],
  [
    "captured locals retain their existing diagnostic",
    "def outer():\n    if False:\n        fresh = 1\n    def inner():\n        return fresh\n    return inner()\nouter()\n",
    "UnassignedLocalError",
  ],
] as const;

describe("WASM unbound name diagnostics", () => {
  test.each(cases)("%s", async (_name, code, errorName) => {
    await expect(compileToWasmAndRun(code, true)).rejects.toThrow(new RegExp(`^${errorName}:`));
  });
});
