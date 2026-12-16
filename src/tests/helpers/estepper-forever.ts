import { runEStepper } from "../../conductor/estepper/getSteps";
import { parse } from "../../parser";

const code = "def f(n):\n    return 1 + f(n + 1)\nprint(f(0))\n";

async function main() {
  const run = await runEStepper(parse(code), code, 3, 100000, undefined, {
    heap: null,
    maxSize: Infinity,
  });
  const explanations = run.steps.slice(-2).map(s => s.markers?.[0]?.explanation);
  console.log(
    JSON.stringify({
      steps: run.steps.length,
      truncated: run.truncated,
      error: run.error,
      explanations,
      indexed: run.steps.every((s, i) => s.cse?.stepIndex === i),
    }),
  );
}
void main();
