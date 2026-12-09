import type {
  DataType,
  ExternCallable,
  IDataHandler,
  IFunctionSignature,
  TypedValue,
} from "@sourceacademy/conductor/types";
import type { ExprNS } from "../ast-types";

export interface ModuleDataHandler extends IDataHandler {
  setCurrentCall(call: ExprNS.Call | undefined): void;
  setCurrentCallLocation(start: number, end: number): void;
  setCurrentSource(source: string | undefined): void;
  closure_make<const Args extends readonly DataType[], const Result extends DataType>(
    signature: IFunctionSignature<Args, Result>,
    callable: ExternCallable<Args, Result>,
    dependsOn?: (TypedValue<DataType> | null)[],
    isVararg?: boolean,
  ): Promise<TypedValue<DataType.CLOSURE, Result>>;
  closure_call_sync?<T extends DataType>(
    closure: TypedValue<DataType.CLOSURE, T>,
    args: TypedValue<DataType>[],
  ): TypedValue<NoInfer<T>> | undefined;
}
