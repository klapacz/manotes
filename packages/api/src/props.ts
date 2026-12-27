import * as Model from "@manotes/model";
import { Schema } from "effect";

export const ValueState = Schema.TaggedUnion({
  Unset: {},
  Valid: { value: Model.PropValue },
  Invalid: { value: Schema.optionalKey(Model.PropValue) },
});

export type ValueState = typeof ValueState.Type;

export const DisplayValue = Schema.Struct({
  state: ValueState,
  label: Schema.NullOr(Schema.String),
});

export type DisplayValue = typeof DisplayValue.Type;

export const PropEntry = Schema.Struct({
  propId: Model.RecordId,
  label: Schema.String,
  def: Schema.NullOr(Model.PropDef),
  expectation: Schema.NullOr(Model.RuleExpectation),
  value: DisplayValue,
});

export type PropEntry = typeof PropEntry.Type;

export const RuleGroup = Schema.Struct({
  ruleId: Model.RecordId,
  label: Schema.String,
  status: Schema.Literals(["Matching", "Unmatched", "Unavailable"]),
  props: Schema.Array(PropEntry),
});

export type RuleGroup = typeof RuleGroup.Type;

export const PropGroups = Schema.Struct({
  top: Schema.Array(PropEntry),
  groups: Schema.Array(RuleGroup),
});

export type PropGroups = typeof PropGroups.Type;
