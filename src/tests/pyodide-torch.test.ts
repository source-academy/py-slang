// `import torch` in the pyodide evaluator, against the real @sourceacademy/torch. It loads a real
// pyodide runtime, so it runs in `yarn test:pyodide`, not in `yarn test`.
import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { PyodideEvaluatorFull } from "../conductor/PyodideEvaluator";

const TIMEOUT = 120_000;

function makeConductor() {
  const outputs: string[] = [];
  const errors: string[] = [];
  const conductor = {
    sendOutput: (m: string) => outputs.push(m),
    sendError: (e: { message?: string }) => errors.push(String(e?.message ?? e)),
    sendResult: () => {},
    registerPlugin: () => undefined,
    hostLoadPlugin: () => Promise.resolve(),
  } as unknown as IRunnerPlugin;
  return { conductor, outputs, errors };
}

async function run(...chunks: string[]) {
  const { conductor, outputs, errors } = makeConductor();
  const evaluator = new PyodideEvaluatorFull(conductor);
  for (const chunk of chunks) await evaluator.evaluateChunk(chunk);
  return { out: outputs.join("\n"), errors };
}

describe("import torch in pyodide", () => {
  test(
    "import torch, tensors and arithmetic",
    async () => {
      const { out, errors } = await run(
        "import torch\na = torch.tensor([1, 2, 3])\nb = torch.tensor([4, 5, 6])\nprint((a + b).tolist())\n",
      );
      expect(errors).toEqual([]);
      expect(out.trim()).toBe("[5, 7, 9]");
    },
    TIMEOUT,
  );

  test(
    "from torch import, with an alias",
    async () => {
      const { out, errors } = await run("from torch import zeros as z\nprint(z(3).tolist())\n");
      expect(errors).toEqual([]);
      expect(out.trim()).toBe("[0, 0, 0]");
    },
    TIMEOUT,
  );

  test(
    "submodules: import torch.nn as nn, from torch.nn import Linear, from torch.optim import ...",
    async () => {
      const { out, errors } = await run(
        "import torch\nimport torch.nn as nn\nfrom torch.nn import Linear\nimport torch.nn.functional as F\nimport torch.optim as optim\nlayer = Linear(2, 3)\nprint(layer(torch.zeros(2)).shape)\nprint(F.relu(torch.tensor([-1.0, 2.0])).tolist())\nprint(type(nn.Linear(1, 1)).__name__)\n",
      );
      expect(errors).toEqual([]);
      expect(out.split("\n")).toEqual(["(3,)", "[0, 2]", "_NNModule"]);
    },
    TIMEOUT,
  );

  test(
    "autograd",
    async () => {
      const { out, errors } = await run(
        "import torch\nx = torch.tensor([2.0], True)\ny = x * x\ny.backward()\nprint(x.grad.tolist())\n",
      );
      expect(errors).toEqual([]);
      expect(out.trim()).toBe("[4]");
    },
    TIMEOUT,
  );

  test(
    "torch stays imported in a later chunk",
    async () => {
      const { out, errors } = await run("import torch\n", "print(torch.tensor([1, 2]).tolist())\n");
      expect(errors).toEqual([]);
      expect(out.trim()).toBe("[1, 2]");
    },
    TIMEOUT,
  );

  test(
    "torch.cat with dim=1",
    async () => {
      const { out, errors } = await run(
        "import torch\na = torch.tensor([[1, 2], [3, 4]])\nprint(torch.cat([a, a], 1).tolist())\nprint(torch.cat([a, a]).tolist())\n",
      );
      expect(errors).toEqual([]);
      expect(out.trim().split("\n")).toEqual([
        "[[1, 2, 1, 2], [3, 4, 3, 4]]",
        "[[1, 2], [3, 4], [1, 2], [3, 4]]",
      ]);
    },
    TIMEOUT,
  );
});
