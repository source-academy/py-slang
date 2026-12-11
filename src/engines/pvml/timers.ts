/**
 * What a host gives a PVMLInterpreter so that set_timeout callbacks can run: the timers of the
 * session (shared by the interpreters of its chunks, so a later chunk can cancel an earlier
 * chunk's timers) and where the host wants to hear about them.
 */
export interface PVMLTimers {
  readonly pending: Set<ReturnType<typeof setTimeout>>;
  /** Callbacks run one at a time: each waits for the one before it. */
  chain: Promise<unknown>;
  /** A callback was scheduled (+1) or has finished or been cancelled (-1). */
  onPendingWorkChange?: (delta: 1 | -1) => void;
  /** An error raised by a callback, which no chunk is left to receive. */
  onError: (error: unknown) => void;
}

export function createPVMLTimers(
  onError: (error: unknown) => void,
  onPendingWorkChange?: (delta: 1 | -1) => void,
): PVMLTimers {
  return { pending: new Set(), chain: Promise.resolve(), onPendingWorkChange, onError };
}
