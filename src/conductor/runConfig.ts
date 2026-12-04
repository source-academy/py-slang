import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { z } from "zod";

/**
 * Per-run configuration the host serves via a virtual `/__run_config__` file (fetched through
 * {@link IRunnerPlugin.requestFile}, the only generic inbound channel Conductor offers — there is
 * no dedicated message type for either of these in `@sourceacademy/conductor`).
 */
export type RunConfig = z.infer<typeof runConfigSchema>;

const runConfigSchema = z.object({
  stepLimit: z.number().int().nonnegative().optional().catch(undefined),
  breakpointLines: z.array(z.number().int().positive()).optional().catch(undefined),
});

/**
 * The most steps that the Stepper records in a run, as a safety net and not a setting: the trace is
 * held in memory by the worker and then by the host, and its size grows faster than the number of
 * steps for a recursive program, whose expression grows with the recursion (measured for
 * `def f(n): return 0 if n == 0 else 1 + f(n - 1)` called with 100000: 1000 steps are 11 MB once
 * serialised, 2500 are 62 MB, 5000 are 239 MB and take four seconds). A student who wants to see less
 * presses Stop, and the steps so far are kept. The host's `stepLimit`, while it still sends one, is
 * a lower cap.
 */
export const STEPPER_STEP_CAP = 3000;

/**
 * The most steps that the E-Stepper records in a run, as a safety net and not a setting. Its steps
 * hold the store (frames and heap) besides the program, so they are larger than the Stepper's, and
 * their size grows faster than their number for a recursive program or one that builds a long list
 * (measured for `def f(n): return 0 if n == 0 else 1 + f(n - 1)` called with 100000: 1000 steps are
 * 26 MB once serialised, 2500 are 156 MB, and 5000 do not fit in a worker). A run is also ended by
 * the memory guard of `estepper/getSteps.ts` before that, where the host reports the heap. The
 * host's `stepLimit`, while it still sends one, is a lower cap.
 */
export const E_STEPPER_STEP_CAP = 2000;

/**
 * The most steps that the CSE machine records in a run, as a safety net and not a setting: a
 * snapshot holds the control, the stash and the environments, which grow with the recursion or the
 * data, so the size of a run grows faster than its number of steps (measured for
 * `def f(n): return 0 if n == 0 else 1 + f(n - 1)` called with 100000: 1000 snapshots are 11 MB once
 * serialised, 2500 are 68 MB, 5000 are 268 MB; a loop of constant size is under 4 MB at 5000). A
 * student who wants to see less presses Stop, and the snapshots so far are kept. The host's
 * `stepLimit`, while it still sends one, is a lower cap.
 */
export const CSE_STEP_CAP = 2500;

/** The file of the per-run settings. Hosts served it as `/__cse_config__` before the rename. */
const RUN_CONFIG_FILE = "/__run_config__";
const LEGACY_RUN_CONFIG_FILE = "/__cse_config__";

/** Fetches and parses `/__run_config__`, or `/__cse_config__` from a host that has not been renamed
 * yet. Malformed JSON or a missing file both fall back to `{}` (every field optional, so callers
 * apply their own defaults) rather than failing the run. */
export async function fetchRunConfig(conductor: IRunnerPlugin): Promise<RunConfig> {
  try {
    const raw =
      (await conductor.requestFile(RUN_CONFIG_FILE)) ||
      (await conductor.requestFile(LEGACY_RUN_CONFIG_FILE));
    return raw ? runConfigSchema.parse(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}
