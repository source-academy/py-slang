/** What the evaluator that owns a Context provides so that set_timeout callbacks can run. */
export interface TimeoutHost {
  /**
   * Runs `body` as the callback of a timer, once no chunk is running and with the output
   * streams attached; an error `body` throws is reported to the user.
   */
  runCallback(body: () => Promise<void>): Promise<void>;
  /** A callback was scheduled (+1) or has finished or been cancelled (-1). */
  pendingWorkChanged(delta: 1 | -1): void;
}

/** The set_timeout timers of a Context. */
export class Timeouts {
  host: TimeoutHost | null = null;
  // Raised by clear_all_timeout so that callbacks whose timer has fired but that still wait in
  // the evaluator's queue are cancelled too.
  generation = 0;
  readonly pending = new Set<ReturnType<typeof setTimeout>>();
}
