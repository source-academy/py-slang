import { ForRangeOnlyValidator } from "./features/for-range-only";
import { createBreakContinueValidator } from "./features/loop-break-continue-only";
import { NoAnnAssignValidator } from "./features/no-ann-assign";
import { NoBreakContinueValidator } from "./features/no-break-continue";
import { NoIsOperatorValidator } from "./features/no-is-operator";
import { NoListsValidator } from "./features/no-lists";
import { NoLoopsValidator } from "./features/no-loops";
import { NoGlobalValidator } from "./features/no-global";
import { NoNonlocalValidator } from "./features/no-nonlocal";
import { NoPassValidator } from "./features/no-pass";
import { NoRangeRedeclarationValidator } from "./features/no-range-redeclaration";
import { createNoReassignmentValidator } from "./features/no-reassignment";
import { createRangeOnlyInForHeaderValidator } from "./features/range-only-in-for-header";
import { NoRestParamsValidator } from "./features/no-rest-params";
import { NoSpreadValidator } from "./features/no-spread";
import { NoDefaultValuesValidator } from "./features/no-default-values";
import { NoFullPythonExpressionsValidator } from "./features/no-full-python-expressions";
import { NoFullPythonStatementsValidator } from "./features/no-full-python-statements";
import { NoDeclarationWithoutValueValidator } from "./features/no-declaration-without-value";
import { NoDictsValidator } from "./features/no-dicts";
import { NoKeywordArgsValidator } from "./features/no-keyword-args";
import { NoTuplesValidator } from "./features/no-tuples";
import { NoTypingImportsValidator } from "./features/no-typing-imports";
import { NoTypeAnnotationsValidator } from "./features/no-type-annotations";
import { RequireTypeAnnotationsValidator } from "./features/require-type-annotations";
import { FeatureValidator } from "./types";

const beyondPython4Validators: FeatureValidator[] = [
  NoTuplesValidator,
  NoDictsValidator,
  NoKeywordArgsValidator,
  NoDefaultValuesValidator,
  NoFullPythonStatementsValidator,
  NoFullPythonExpressionsValidator,
  NoTypeAnnotationsValidator,
];

/** Creates fresh validators for chapter 1. */
export function makeChapter1Validators(): FeatureValidator[] {
  return [
    ...beyondPython4Validators,
    NoListsValidator,
    NoLoopsValidator,
    createNoReassignmentValidator(),
    NoBreakContinueValidator,
    NoGlobalValidator,
    NoNonlocalValidator,
    NoPassValidator,
    NoRestParamsValidator,
    NoSpreadValidator,
    NoAnnAssignValidator,
    NoIsOperatorValidator,
    createRangeOnlyInForHeaderValidator(false),
  ];
}

/** Creates fresh validators for chapter 2. */
export function makeChapter2Validators(): FeatureValidator[] {
  return makeChapter1Validators();
}

/** Creates fresh validators for chapter 3. */
export function makeChapter3Validators(): FeatureValidator[] {
  return [
    ...beyondPython4Validators,
    ForRangeOnlyValidator,
    NoRangeRedeclarationValidator,
    createRangeOnlyInForHeaderValidator(true),
    createBreakContinueValidator(),
    NoAnnAssignValidator,
  ];
}

/** Creates fresh validators for chapter 4. */
export function makeChapter4Validators(): FeatureValidator[] {
  return makeChapter3Validators();
}

export function makeTypedChapter4Validators(): FeatureValidator[] {
  return [
    RequireTypeAnnotationsValidator,
    NoDeclarationWithoutValueValidator,
    NoTypingImportsValidator,
  ];
}

export function makeValidatorsForChapter(chapter: number): FeatureValidator[] {
  switch (chapter) {
    case 1:
      return makeChapter1Validators();
    case 2:
      return makeChapter2Validators();
    case 3:
      return makeChapter3Validators();
    case 4:
      return makeChapter4Validators();
    default:
      return makeChapter4Validators();
  }
}
