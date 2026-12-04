import { DataType, type IDataHandler, type TypedValue } from "@sourceacademy/conductor/types";

/** Reads a pair as two fields, including dotted pairs, without following its tail. */
export async function readCompoundElements(
  handler: IDataHandler,
  value: TypedValue<DataType.ARRAY> | TypedValue<DataType.PAIR>,
): Promise<TypedValue<DataType>[]> {
  if (value.type === DataType.PAIR) {
    return [await handler.pair_head(value), await handler.pair_tail(value)];
  }
  const length = await handler.array_length(value);
  return Promise.all(Array.from({ length }, (_, index) => handler.array_get(value, index)));
}
