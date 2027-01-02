import type { ExprNS } from "../ast-types";
import type { Context } from "../engines/cse/context";
import { handleRuntimeError } from "../engines/cse/error";
import { appInstr, endAtomicInstr } from "../engines/cse/instrCreator";
import type { Scheduler } from "../engines/cse/scheduler";
import type {
  BigIntValue,
  BoolValue,
  BuiltinValue,
  NoneValue,
  StringValue,
  Value,
} from "../engines/cse/stash";
import { TypeError, UserError } from "../errors";
import { GroupName, minArgMap, Validate } from "./utils";

function schedulerOf(context: Context, command: ExprNS.Call): Scheduler {
  return (
    context.scheduler ??
    handleRuntimeError(context, new UserError("Threads are not available here", command))
  );
}

function checkFunction(value: Value, source: string, command: ExprNS.Call, context: Context): void {
  if (value.type !== "closure" && value.type !== "builtin") {
    handleRuntimeError(context, new TypeError(source, command, context, value.type));
  }
}

class ConcurrencyBuiltins {
  @Validate(null, null, "concurrent_execute", false)
  static concurrent_execute(
    args: Value[],
    source: string,
    command: ExprNS.Call,
    context: Context,
  ): StringValue {
    const scheduler = schedulerOf(context, command);
    args.forEach(arg => checkFunction(arg, source, command, context));
    if (scheduler.isAtomic) {
      handleRuntimeError(
        context,
        new UserError("concurrent_execute cannot be used inside without_interrupts", command),
      );
    }
    scheduler.spawn(context, args, command);
    return { type: "string", value: "all threads terminated" };
  }

  @Validate(1, 1, "without_interrupts", true)
  static without_interrupts(
    args: Value[],
    source: string,
    command: ExprNS.Call,
    context: Context,
  ): undefined {
    checkFunction(args[0], source, command, context);
    schedulerOf(context, command).beginAtomic();
    context.control.push(endAtomicInstr(command), appInstr(0, command));
    context.stash.push(args[0]);
  }

  @Validate(1, 1, "test_and_set", true)
  static test_and_set(
    args: Value[],
    source: string,
    command: ExprNS.Call,
    context: Context,
  ): BoolValue {
    const cell = args[0];
    if (cell.type !== "list" || cell.value.length !== 2) {
      handleRuntimeError(context, new TypeError(source, command, context, cell.type));
    }
    const isSet = cell.value[0];
    if (isSet.type !== "bool") {
      handleRuntimeError(context, new TypeError(source, command, context, isSet.type));
    }
    cell.value[0] = { type: "bool", value: true };
    return isSet;
  }

  @Validate(0, 0, "yield_current_thread", true)
  static yield_current_thread(
    _args: Value[],
    _source: string,
    command: ExprNS.Call,
    context: Context,
  ): NoneValue {
    schedulerOf(context, command).yieldTurn();
    return { type: "none" };
  }

  @Validate(0, 0, "schedule_seed", true)
  static schedule_seed(
    _args: Value[],
    _source: string,
    command: ExprNS.Call,
    context: Context,
  ): BigIntValue {
    return { type: "bigint", value: schedulerOf(context, command).seed };
  }

  @Validate(1, 1, "set_schedule_seed", true)
  static set_schedule_seed(
    args: Value[],
    source: string,
    command: ExprNS.Call,
    context: Context,
  ): NoneValue {
    const seed = args[0];
    if (seed.type !== "bigint") {
      handleRuntimeError(context, new TypeError(source, command, context, seed.type));
    }
    schedulerOf(context, command).seed = seed.value;
    return { type: "none" };
  }
}

const builtins = new Map<string, BuiltinValue>(
  (
    [
      "concurrent_execute",
      "without_interrupts",
      "test_and_set",
      "yield_current_thread",
      "schedule_seed",
      "set_schedule_seed",
    ] as const
  ).map(name => [
    name,
    {
      type: "builtin",
      name,
      func: ConcurrencyBuiltins[name],
      minArgs: minArgMap.get(name) ?? 0,
    },
  ]),
);

export default { name: GroupName.CONCURRENCY, prelude: "", builtins };
