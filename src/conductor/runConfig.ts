import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";
import { z } from "zod";

/** Optional settings supplied through the host's virtual configuration file. */
export type RunConfig = z.infer<typeof runConfigSchema>;

const runConfigSchema = z.object({
  stepLimit: z.number().int().nonnegative().optional().catch(undefined),
  breakpointLines: z.array(z.number().int().positive()).optional().catch(undefined),
});

// Trace size grows with both step count and program size; each tool needs a memory cap.
export const STEPPER_STEP_CAP = 3000;

export const E_STEPPER_STEP_CAP = 2000;

export const CSE_STEP_CAP = 2500;

const RUN_CONFIG_FILE = "/__run_config__";
const LEGACY_RUN_CONFIG_FILE = "/__cse_config__";

/** Loads current or legacy settings, falling back to defaults for invalid fields or unavailable files. */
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
