import { Schema } from "effect";
import {
  Filter,
  PropType,
  PropValue,
  RecordId,
  RuleExpectation,
  RuleStorage,
  TargetFilter,
} from "./attrs";

export const SetPropOp = Schema.Struct({
  kind: Schema.Literal("prop.set"),
  propId: RecordId,
  ruleId: Schema.optionalKey(RecordId),
  value: PropValue,
});

export type SetPropOp = typeof SetPropOp.Type;

export const ClearPropOp = Schema.Struct({
  kind: Schema.Literal("prop.clear"),
  propId: RecordId,
  ruleId: Schema.optionalKey(RecordId),
});

export type ClearPropOp = typeof ClearPropOp.Type;

export const PropOp = Schema.Union([SetPropOp, ClearPropOp]);

export type PropOp = typeof PropOp.Type;

const CreateNoteInit = Schema.TaggedStruct("note", {
  id: Schema.optionalKey(RecordId),
});

const CreatePresetInit = Schema.TaggedStruct("preset", {
  id: Schema.optionalKey(RecordId),
  preset_filter: Filter,
  preset_default: Schema.optionalKey(Schema.Boolean),
});

const CreatePropInit = Schema.Union([
  createPropInit(PropValue.cases.text),
  createPropInit(PropValue.cases.number),
  createPropInit(PropValue.cases.bool),
  createPropInit(PropValue.cases.date),
  createPropInit(PropValue.cases.enum),
  createPropInit(PropValue.cases.link).mapFields((fields) => ({
    ...fields,
    prop_targets: Schema.optionalKey(TargetFilter),
  })),
]).pipe(Schema.toTaggedUnion("prop_type"));

const CreateRuleInit = Schema.TaggedStruct("rule", {
  id: Schema.optionalKey(RecordId),
  rule_targets: TargetFilter,
  rule_storage: Schema.optionalKey(RuleStorage),
  rule_expects: Schema.optionalKey(Schema.Record(RecordId, RuleExpectation)),
});

const CreateOwnedInit = Schema.TaggedStruct("owned", {
  id: Schema.optionalKey(RecordId),
  owned_type: Schema.Literal("enum_option"),
  owned_parent: RecordId,
});

export const CreateInit = Schema.Union([
  CreateNoteInit,
  CreatePresetInit,
  CreatePropInit,
  CreateRuleInit,
  CreateOwnedInit,
]);

export type CreateInit = typeof CreateInit.Type;

const AppendOp = Schema.Struct({
  kind: Schema.Literal("body.append"),
  markdown: Schema.String,
});

const ReplaceOp = Schema.Struct({
  kind: Schema.Literal("body.replace"),
  text: Schema.String,
  with: Schema.String,
  occurrence: Schema.optionalKey(
    Schema.Union([Schema.Literal("all"), Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))]),
  ),
});

const PresetFilterSetOp = Schema.Struct({
  kind: Schema.Literal("preset_filter.set"),
  value: Filter,
});

const PresetDefaultSetOp = Schema.Struct({
  kind: Schema.Literal("preset_default.set"),
  value: Schema.Boolean,
});

const PropTypeSetOp = Schema.Struct({
  kind: Schema.Literal("prop_type.set"),
  value: PropType,
});

const PropDefaultSetOp = Schema.Struct({
  kind: Schema.Literal("prop_default.set"),
  value: PropValue,
});

const PropDefaultClearOp = Schema.Struct({
  kind: Schema.Literal("prop_default.clear"),
});

const PropTargetsSetOp = Schema.Struct({
  kind: Schema.Literal("prop_targets.set"),
  value: TargetFilter,
});

const PropTargetsClearOp = Schema.Struct({
  kind: Schema.Literal("prop_targets.clear"),
});

const RuleStorageSetOp = Schema.Struct({
  kind: Schema.Literal("rule_storage.set"),
  value: RuleStorage,
});

const RuleTargetsSetOp = Schema.Struct({
  kind: Schema.Literal("rule_targets.set"),
  value: TargetFilter,
});

const RuleExpectsSetOp = Schema.Struct({
  kind: Schema.Literal("rule_expects.set"),
  propId: RecordId,
  value: RuleExpectation,
});

const RuleExpectsClearOp = Schema.Struct({
  kind: Schema.Literal("rule_expects.clear"),
  propId: RecordId,
});

const AttrEditOp = Schema.Union([
  PresetFilterSetOp,
  PresetDefaultSetOp,
  PropTypeSetOp,
  PropDefaultSetOp,
  PropDefaultClearOp,
  PropTargetsSetOp,
  PropTargetsClearOp,
  RuleStorageSetOp,
  RuleTargetsSetOp,
  RuleExpectsSetOp,
  RuleExpectsClearOp,
]);

export type AttrOp = PropOp | typeof AttrEditOp.Type;

export const CreateOp = Schema.Union([AppendOp, SetPropOp]);

export type CreateOp = typeof CreateOp.Type;

export const UpdateOp = Schema.Union([CreateOp, ReplaceOp, ClearPropOp, AttrEditOp]);

export type UpdateOp = typeof UpdateOp.Type;

function createPropInit<const Tag extends PropType, const Value extends Schema.Constraint>(
  value: Schema.TaggedStruct<Tag, { readonly val: Value }>,
) {
  return Schema.TaggedStruct("prop", {
    id: Schema.optionalKey(RecordId),
    prop_type: value.fields._tag,
    prop_default: Schema.optionalKey(value),
    prop_targets: Schema.optionalKey(Schema.Never),
  });
}
