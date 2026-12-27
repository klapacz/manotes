import { Schema } from "effect";
import {
  Filter,
  PlainDateString,
  PropType,
  RecordId,
  type RecordTag,
  RuleExpectation,
  RuleStorage,
  TargetFilter,
} from "./attrs";
import { DisplayValue, PropGroups } from "./props";

export const ListOpts = Schema.Struct({
  filter: Schema.optionalKey(Filter),
  sort: Schema.optionalKey(Schema.Literals(["date", "updated"])),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});

export type ListOpts = typeof ListOpts.Type;

const commonFields = {
  id: RecordId,
  title: Schema.NullOr(Schema.String),
  text: Schema.String,
  date: PlainDateString,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  markdown: Schema.String,
  snippets: Schema.Array(Schema.String),
  props: PropGroups,
};

export const Record = Schema.TaggedUnion({
  note: commonFields,
  prop: {
    ...commonFields,
    prop_type: Schema.NullOr(PropType),
    prop_default: DisplayValue,
    prop_targets: Schema.NullOr(TargetFilter),
  },
  owned: {
    ...commonFields,
    owned_type: Schema.NullOr(Schema.Literal("enum_option")),
    owned_parent: Schema.NullOr(RecordId),
  },
  rule: {
    ...commonFields,
    rule_storage: Schema.NullOr(RuleStorage),
    rule_targets: Schema.NullOr(TargetFilter),
    rule_expects: Schema.Record(RecordId, RuleExpectation),
  },
  preset: {
    ...commonFields,
    preset_filter: Schema.NullOr(Filter),
    preset_default: Schema.Boolean,
  },
  client: commonFields,
} satisfies { [Tag in RecordTag]: Schema.Struct.Fields });

export type Record = typeof Record.Type;

export const ListFormat = Schema.Literals(["oneline", "short", "full"]);

export type ListFormat = typeof ListFormat.Type;
