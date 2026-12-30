import * as Model from "@manotes/model";
import { Schema } from "effect";

export const maxFileSize = 50_000_000;

export const SetPropOp = Schema.Struct({
  kind: Schema.Literal("prop.set"),
  propId: Model.RecordId,
  ruleId: Schema.optionalKey(Model.RecordId),
  value: Model.PropValue,
});

export type SetPropOp = typeof SetPropOp.Type;

export const ClearPropOp = Schema.Struct({
  kind: Schema.Literal("prop.clear"),
  propId: Model.RecordId,
  ruleId: Schema.optionalKey(Model.RecordId),
});

export type ClearPropOp = typeof ClearPropOp.Type;

export const PropOp = Schema.Union([SetPropOp, ClearPropOp]);

export type PropOp = typeof PropOp.Type;

export const CreateNoteInit = Schema.TaggedStruct("note", {
  id: Schema.optionalKey(Model.RecordId),
});

export const CreatePresetInit = Schema.TaggedStruct("preset", {
  id: Schema.optionalKey(Model.RecordId),
  preset_filter: Model.Filter,
  preset_default: Schema.optionalKey(Schema.Boolean),
});

export const CreatePropInit = Schema.Union([
  createPropInit(Model.PropValue.cases.text),
  createPropInit(Model.PropValue.cases.number),
  createPropInit(Model.PropValue.cases.bool),
  createPropInit(Model.PropValue.cases.date),
  createPropInit(Model.PropValue.cases.enum),
  createPropInit(Model.PropValue.cases.link).mapFields((fields) => ({
    ...fields,
    prop_targets: Schema.optionalKey(Model.TargetFilter),
  })),
]).pipe(Schema.toTaggedUnion("prop_type"));

export const CreateRuleInit = Schema.TaggedStruct("rule", {
  id: Schema.optionalKey(Model.RecordId),
  rule_targets: Model.TargetFilter,
  rule_storage: Schema.optionalKey(Model.RuleStorage),
  rule_expects: Schema.optionalKey(Schema.Record(Model.RecordId, Model.RuleExpectation)),
});

export const CreateOwnedInit = Schema.TaggedStruct("owned", {
  id: Schema.optionalKey(Model.RecordId),
  owned_type: Schema.Literal("enum_option"),
  owned_parent: Model.RecordId,
});

export const CreateFileInit = Schema.TaggedStruct("file", { upload: Schema.NonEmptyString });

export const CreateInit = Schema.Union([
  CreateNoteInit,
  CreatePresetInit,
  CreatePropInit,
  CreateRuleInit,
  CreateOwnedInit,
  CreateFileInit,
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
  value: Model.Filter,
});

const PresetDefaultSetOp = Schema.Struct({
  kind: Schema.Literal("preset_default.set"),
  value: Schema.Boolean,
});

const PropTypeSetOp = Schema.Struct({
  kind: Schema.Literal("prop_type.set"),
  value: Model.PropType,
});

const PropDefaultSetOp = Schema.Struct({
  kind: Schema.Literal("prop_default.set"),
  value: Model.PropValue,
});

const PropDefaultClearOp = Schema.Struct({
  kind: Schema.Literal("prop_default.clear"),
});

const PropTargetsSetOp = Schema.Struct({
  kind: Schema.Literal("prop_targets.set"),
  value: Model.TargetFilter,
});

const PropTargetsClearOp = Schema.Struct({
  kind: Schema.Literal("prop_targets.clear"),
});

const RuleStorageSetOp = Schema.Struct({
  kind: Schema.Literal("rule_storage.set"),
  value: Model.RuleStorage,
});

const RuleTargetsSetOp = Schema.Struct({
  kind: Schema.Literal("rule_targets.set"),
  value: Model.TargetFilter,
});

const RuleExpectsSetOp = Schema.Struct({
  kind: Schema.Literal("rule_expects.set"),
  propId: Model.RecordId,
  value: Model.RuleExpectation,
});

const RuleExpectsClearOp = Schema.Struct({
  kind: Schema.Literal("rule_expects.clear"),
  propId: Model.RecordId,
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

function createPropInit<const Tag extends Model.PropType, const Value extends Schema.Constraint>(
  value: Schema.TaggedStruct<Tag, { readonly val: Value }>,
) {
  return Schema.TaggedStruct("prop", {
    id: Schema.optionalKey(Model.RecordId),
    prop_type: value.fields._tag,
    prop_default: Schema.optionalKey(value),
  });
}
