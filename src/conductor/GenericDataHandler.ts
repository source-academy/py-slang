import type { IEvaluator, IInterfacableEvaluator } from "@sourceacademy/conductor/runner";
import type { IDataHandler } from "@sourceacademy/conductor/types";

export { GenericDataHandler } from "../modules/dataHandler";

/** Combines evaluation and data handling while preserving each object's method receiver. */
export function asInterfacableEvaluator(
  evaluator: IEvaluator,
  dataHandler: IDataHandler,
): IInterfacableEvaluator {
  return new Proxy(evaluator, {
    get(target, prop, receiver) {
      if (prop in dataHandler) {
        // Stateful data methods must retain their own receiver.

        const value = Reflect.get(dataHandler, prop, dataHandler);
        return typeof value === "function" ? value.bind(dataHandler) : value;
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as unknown as IInterfacableEvaluator;
}
