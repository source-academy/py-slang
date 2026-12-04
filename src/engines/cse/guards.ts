import type { ControlItem } from "./control";
import type { Instr, Node, StatementSequence } from "./types";

export const isInstr = (item: ControlItem): item is Instr & { isEnvDependent?: boolean } =>
  "instrType" in item;

export const isNode = (item: ControlItem): item is Node => !isInstr(item);

export const isStatementSequence = (item: ControlItem): item is StatementSequence =>
  isNode(item) && item.kind === "StatementSequence";
