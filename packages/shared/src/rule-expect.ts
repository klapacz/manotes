import * as Model from "@manotes/model";
import { Array, Predicate, Record, Reducer } from "effect";

export type Expect = {
  readonly propId: Model.RecordId;
  readonly ruleId: Model.RecordId;
  readonly expectation: Model.RuleExpectation;
};

export function reduceExpects(
  expects: readonly Expect[],
): Readonly<Record<Model.RecordId, Model.RuleExpectation>> {
  return createReducer().combineAll(
    Array.map(expects, (expect) => Record.singleton(expect.propId, expect.expectation)),
  );
}

// Optional is neutral; one required expectation wins regardless of rule order.
const ExpectationReducer = Reducer.make<Model.RuleExpectation>((left, right) => {
  if (Predicate.isTagged(left, "required")) return left;

  return right;
}, Model.RuleExpectation.cases.optional.make({}));

export function createReducer() {
  // Each reduction owns its empty record, which may later be adopted by a mutable UI store.
  return Record.makeReducerUnion<Model.RecordId, Model.RuleExpectation>(ExpectationReducer);
}

export * as RuleExpect from "./rule-expect";
