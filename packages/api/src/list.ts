import * as Model from "@manotes/model";
import { Schema } from "effect";
import { DisplayValue, PropGroups } from "./props";

export const ListOpts = Schema.Struct({
  filter: Schema.optionalKey(Model.Filter),
  sort: Schema.optionalKey(Schema.Literals(["date", "updated"])),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});

export type ListOpts = typeof ListOpts.Type;

const commonFields = {
  id: Model.RecordId,
  title: Schema.NullOr(Schema.String),
  text: Schema.String,
  date: Model.PlainDateString,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  markdown: Schema.String,
  snippets: Schema.Array(Schema.String),
  props: PropGroups,
};

export const Record = Schema.TaggedUnion({
  note: commonFields,
  file: commonFields,
  prop: {
    ...commonFields,
    prop_type: Schema.NullOr(Model.PropType),
    prop_default: DisplayValue,
    prop_targets: Schema.NullOr(Model.TargetFilter),
  },
  owned: {
    ...commonFields,
    owned_type: Schema.NullOr(Schema.Literal("enum_option")),
    owned_parent: Schema.NullOr(Model.RecordId),
  },
  rule: {
    ...commonFields,
    rule_storage: Schema.NullOr(Model.RuleStorage),
    rule_targets: Schema.NullOr(Model.TargetFilter),
    rule_expects: Schema.Record(Model.RecordId, Model.RuleExpectation),
  },
  preset: {
    ...commonFields,
    preset_filter: Schema.NullOr(Model.Filter),
    preset_default: Schema.Boolean,
  },
  client: commonFields,
} satisfies { [Tag in Model.RecordTag]: Schema.Struct.Fields });

export type Record = typeof Record.Type;

export const ListFormat = Schema.Literals(["oneline", "short", "full"]);

export type ListFormat = typeof ListFormat.Type;
