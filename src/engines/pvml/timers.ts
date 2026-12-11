/**
 * What a host gives a PVMLInterpreter so that set_timeout callbacks can run: the timers of the
 * session (shared by the interpreters of its chunks, so a later chunk can cancel an earlier
 * chunk's timers) and where the host wants to hear about them.
 */
export interface PVMLTimers {
  readonly pending: Set<ReturnType<typeof setTimeout>>;
  /** Callbacks run one at a time: each waits for the one before it. */
  chain: Promise<unknown>;
  // Raised by clear_all_timeout so that callbacks whose timer has fired but that wait in `chain`
  // are cancelled too.
  generation: number;
  // The number of chunks that are running. A callback waits until there is none, because it runs
  // on an interpreter whose driver loop may be suspended on input() or a module call, and two
  // flows of control must not share one stack.
  running: number;
  idleWaiters: (() => void)[];
  /** A callback was scheduled (+1) or has finished or been cancelled (-1). */
  onPendingWorkChange?: (delta: 1 | -1) => void;
  /** An error raised by a callback, which no chunk is left to receive. */
  onError: (error: unknown) => void;
}

export function createPVMLTimers(
  onError: (error: unknown) => void,
  onPendingWorkChange?: (delta: 1 | -1) => void,
): PVMLTimers {
  return {
    pending: new Set(),
    chain: Promise.resolve(),
    generation: 0,
    running: 0,
    idleWaiters: [],
    onPendingWorkChange,
    onError,
  };
}

export function chunkStarted(timers: PVMLTimers): void {
  timers.running += 1;
}

export function chunkFinished(timers: PVMLTimers): void {
  timers.running -= 1;
  if (timers.running === 0) {
    for (const wake of timers.idleWaiters.splice(0)) wake();
  }
}

export function whenNoChunkRuns(timers: PVMLTimers): Promise<void> {
  if (timers.running === 0) return Promise.resolve();
  return new Promise(resolve => timers.idleWaiters.push(resolve));
}
