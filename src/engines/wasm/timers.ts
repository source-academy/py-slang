import { GC_OBJECT_HEADER_SIZE, SHADOW_STACK_SLOT_SIZE, TYPE_TAG } from "./runtime";
import { toRunError } from "./types";
import type { WasmExports } from "./types";

const TABLE_CAPACITY = 256;
const SLOT_SIZE = 12;

/** What the owner of a WasmSession wants to hear about its timers. */
export interface WasmTimerHooks {
  /** A line printed by a callback, which no chunk is left to collect. */
  onOutput(print: string): void;
  /** An error raised by a callback. */
  onError(error: Error): void;
  /** A callback was scheduled (+1) or has finished or been cancelled (-1). */
  onPendingWorkChange?(delta: 1 | -1): void;
}

/** What the timers need from the WasmSession that owns them. */
export interface WasmTimerSession {
  getExports(): WasmExports | null;
  /** Runs `task` once no chunk is running. */
  exclusive(task: () => Promise<void>): Promise<void>;
  /** Wraps a call into the instance that may wait for an imported module function. */
  enter<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R | Promise<R>;
  /**
   * Remembers the stack pointer; the function returned puts it back and recovers the global
   * environment, which a collection during the call may have moved.
   */
  saveState(): () => void;
  /** Starts collecting what the code prints, apart from what earlier runs printed. */
  startOutput(): void;
  /** What the code printed since startOutput. */
  takeOutput(): string[];
  /** Gives an error of running code the line that was being run. */
  placeError(error: Error): Error;
}

/**
 * The set_timeout timers of a WasmSession.
 *
 * The heap is a moving collector, so the host cannot hold the address of a callback until its
 * timer fires. The pending closures sit in a list that is the bottommost entry of the shadow
 * stack, which every collection treats as a root and updates; the session keeps that entry in
 * place when it resets the stack between chunks.
 */
export class WasmTimers {
  private tableCreated = false;
  private readonly freeSlots: number[] = [];
  private readonly pending = new Map<number, ReturnType<typeof setTimeout>>();
  // Slots whose timer has fired but whose callback waits for the session; clearAll cancels them
  // too. The ticket tells a cancelled wait from a later one that reused the slot.
  private readonly queued = new Map<number, object>();

  constructor(
    private readonly memory: WebAssembly.Memory,
    private readonly memoryEnd: number,
    private readonly session: WasmTimerSession,
    private readonly hooks: WasmTimerHooks,
  ) {
    for (let slot = TABLE_CAPACITY - 1; slot >= 0; slot--) this.freeSlots.push(slot);
  }

  /** The bytes the shadow stack keeps for the table at its bottom. */
  get reservedStackBytes(): number {
    return this.tableCreated ? SHADOW_STACK_SLOT_SIZE : 0;
  }

  /** Creates the table; call once, while the shadow stack is empty. */
  createTable(exports: WasmExports): void {
    if (this.tableCreated) return;
    const pointer = exports.malloc(GC_OBJECT_HEADER_SIZE + TABLE_CAPACITY * SLOT_SIZE);
    const view = new DataView(this.memory.buffer);
    for (let i = 0; i < GC_OBJECT_HEADER_SIZE; i++) view.setUint8(pointer + i, 0);
    for (let slot = 0; slot < TABLE_CAPACITY; slot++) {
      const at = pointer + GC_OBJECT_HEADER_SIZE + slot * SLOT_SIZE;
      view.setUint32(at, TYPE_TAG.NONE, true);
      view.setBigUint64(at + 4, 0n, true);
    }
    exports.makeList(pointer, TABLE_CAPACITY);
    this.tableCreated = true;
  }

  private slotAddress(slot: number): number {
    const view = new DataView(this.memory.buffer);
    const entry = this.memoryEnd - SHADOW_STACK_SLOT_SIZE;
    const list = view.getBigUint64(entry + 4, true);
    return Number(list >> 32n) + GC_OBJECT_HEADER_SIZE + slot * SLOT_SIZE;
  }

  schedule(tag: number, value: bigint, delayMs: number): void {
    if (!this.tableCreated) throw new Error("RuntimeError: set_timeout() is not available here");
    const slot = this.freeSlots.pop();
    if (slot === undefined) {
      throw new Error(
        `RuntimeError: set_timeout() has ${TABLE_CAPACITY} callbacks pending already`,
      );
    }
    const view = new DataView(this.memory.buffer);
    const at = this.slotAddress(slot);
    view.setUint32(at, tag, true);
    view.setBigUint64(at + 4, value, true);
    const id = setTimeout(() => {
      this.pending.delete(slot);
      const ticket = {};
      this.queued.set(slot, ticket);
      void this.session
        .exclusive(() => this.fire(slot, ticket))
        .catch(error => this.hooks.onError(this.session.placeError(toRunError(error))))
        .finally(() => this.hooks.onPendingWorkChange?.(-1));
    }, delayMs);
    this.pending.set(slot, id);
    this.hooks.onPendingWorkChange?.(1);
  }

  clearAll(): void {
    const view = new DataView(this.memory.buffer);
    for (const [slot, id] of this.pending) {
      clearTimeout(id);
      this.release(view, slot);
      this.hooks.onPendingWorkChange?.(-1);
    }
    this.pending.clear();
    for (const slot of this.queued.keys()) this.release(view, slot);
    this.queued.clear();
  }

  private release(view: DataView, slot: number): void {
    const at = this.slotAddress(slot);
    view.setUint32(at, TYPE_TAG.NONE, true);
    view.setBigUint64(at + 4, 0n, true);
    this.freeSlots.push(slot);
  }

  private async fire(slot: number, ticket: object): Promise<void> {
    if (this.queued.get(slot) !== ticket) return;
    this.queued.delete(slot);
    const exports = this.session.getExports();
    if (!exports) throw new Error("WASM exports not initialised");
    const view = new DataView(this.memory.buffer);
    const at = this.slotAddress(slot);
    const tag = view.getUint32(at, true);
    const value = view.getBigUint64(at + 4, true);
    this.release(view, slot);

    const restore = this.session.saveState();
    this.session.startOutput();
    try {
      exports.applyClosureBegin(tag, value, 0);
      await this.session.enter(exports.applyClosureFinish)(0);
    } finally {
      restore();
      for (const print of this.session.takeOutput()) this.hooks.onOutput(print);
    }
  }
}
