import * as ManotesApi from "@manotes/api";
import { Effect, Schema } from "effect";
import { YSchema } from "./y-schema";

export {
  Filter,
  FilterCmp,
  FilterExpr,
  LinkTarget,
  PropValue as PropVal,
  PropType as PropValTag,
  RecordId,
  RecordTag,
  RuleExpectation,
  RuleStorage,
  TargetFilter,
  TargetFilterCmp,
  TargetFilterExpr,
  filterExpr,
  makeFilterExpr,
  makeTargetFilterExpr,
} from "@manotes/api";

export const PropValues = YSchema.Map({
  schema: Schema.Record(ManotesApi.RecordId, ManotesApi.PropValue),
  key: "propId",
});

export const PropGroup = YSchema.Map(
  Schema.TaggedStruct("group", {
    props: PropValues,
  }),
);

export type PropGroup = typeof PropGroup.Type;

// Scalar entries use property IDs; groups use rule IDs. Groups contain scalar values only.
export const Props = YSchema.Map({
  schema: Schema.Record(ManotesApi.RecordId, Schema.Union([ManotesApi.PropValue, PropGroup])),
  key: "id",
});

export type Props = typeof Props.Type;

const common = {
  props: Props.pipe(
    Schema.withDecodingDefault(Effect.sync(() => ({}))),
    Schema.withConstructorDefault(Effect.sync(() => ({}))),
  ),
};

const records = Schema.TaggedUnion({
  note: common,
  prop: common,
  owned: common,
  rule: common,
  preset: common,
  client: common,
} satisfies Record<ManotesApi.RecordTag, typeof common>);

/*
 * Property definitions
 *
 * Combine the value cases with filters before composing the complete record union.
 */
export const PropAttrs = Schema.Union([
  propAttrs(ManotesApi.PropValue.cases.text),
  propAttrs(ManotesApi.PropValue.cases.number),
  propAttrs(ManotesApi.PropValue.cases.bool),
  propAttrs(ManotesApi.PropValue.cases.date),
  propAttrs(ManotesApi.PropValue.cases.enum),
  propAttrs(ManotesApi.PropValue.cases.link).mapFields((fields) => ({
    ...fields,
    prop_targets: Schema.optionalKey(ManotesApi.TargetFilter),
  })),
]).pipe(Schema.toTaggedUnion("prop_type"));

function propAttrs<const Tag extends ManotesApi.PropType, const Value extends Schema.Constraint>(
  value: Schema.TaggedStruct<Tag, { readonly val: Value }>,
) {
  return Schema.Struct({
    ...records.cases.prop.fields,
    prop_type: value.fields._tag,
    prop_default: Schema.optionalKey(value),
  });
}

/**
 * Record schema
 *
 * Compose the complete record schema after all field schemas have been defined.
 *
 * Resolved decoded schema. Missing shared fields default to record and an empty
 * props map during decoding only; malformed fields remain invalid and Yjs is untouched.
 *
 * ```ts
 * type PropVal =
 *   | { readonly _tag: "text"; readonly val: string }
 *   | { readonly _tag: "number"; readonly val: number }
 *   | { readonly _tag: "bool"; readonly val: boolean }
 *   | { readonly _tag: "date"; readonly val: string }
 *   | { readonly _tag: "enum"; readonly val: RecordId }
 *   | { readonly _tag: "link"; readonly val: RecordId };
 *
 * type PropGroup = {
 *   readonly _tag: "group";
 *   readonly props: Readonly<Record<RecordId, PropVal>>; // Y.Map in live Yjs.
 * };
 * type Props = Readonly<Record<RecordId, PropVal | PropGroup>>;
 *
 * type Attrs =
 *   | {
 *       readonly _tag: "note";
 *       // Shared
 *       readonly props: Props; // Y.Map; scalar entries are atomic JSON, groups are nested Y.Maps.
 *     }
 *   | {
 *       readonly _tag: "prop";
 *       readonly prop_type: "text";
 *       readonly prop_default?: { readonly _tag: "text"; readonly val: string };
 *       // Shared
 *       readonly props: Props; // Y.Map; scalar entries are atomic JSON, groups are nested Y.Maps.
 *     }
 *   | {
 *       readonly _tag: "prop";
 *       readonly prop_type: "number";
 *       readonly prop_default?: { readonly _tag: "number"; readonly val: number };
 *       // Shared
 *       readonly props: Props; // Y.Map; scalar entries are atomic JSON, groups are nested Y.Maps.
 *     }
 *   | {
 *       readonly _tag: "prop";
 *       readonly prop_type: "bool";
 *       readonly prop_default?: { readonly _tag: "bool"; readonly val: boolean };
 *       // Shared
 *       readonly props: Props; // Y.Map; scalar entries are atomic JSON, groups are nested Y.Maps.
 *     }
 *   | {
 *       readonly _tag: "prop";
 *       readonly prop_type: "date";
 *       readonly prop_default?: { readonly _tag: "date"; readonly val: string };
 *       // Shared
 *       readonly props: Props; // Y.Map; scalar entries are atomic JSON, groups are nested Y.Maps.
 *     }
 *   | {
 *       readonly _tag: "prop";
 *       readonly prop_type: "enum";
 *       readonly prop_default?: { readonly _tag: "enum"; readonly val: RecordId };
 *       // Shared
 *       readonly props: Props; // Y.Map; scalar entries are atomic JSON, groups are nested Y.Maps.
 *     }
 *   | {
 *       readonly _tag: "prop";
 *       readonly prop_type: "link";
 *       readonly prop_default?: { readonly _tag: "link"; readonly val: RecordId };
 *       readonly prop_targets?: TargetFilter; // Atomic JSON; violation predicates are forbidden.
 *       // Shared
 *       readonly props: Props; // Y.Map; scalar entries are atomic JSON, groups are nested Y.Maps.
 *     }
 *   | {
 *       readonly _tag: "owned";
 *       readonly owned_type: "enum_option";
 *       readonly owned_parent: RecordId;
 *       // Shared
 *       readonly props: Props; // Y.Map; scalar entries are atomic JSON, groups are nested Y.Maps.
 *     }
 *   | {
 *       readonly _tag: "rule";
 *       readonly rule_storage: { readonly _tag: "top" } | { readonly _tag: "group" }; // Atomic JSON.
 *       readonly rule_targets: TargetFilter; // Atomic JSON; violation predicates are forbidden.
 *       readonly rule_expects: Readonly<Record<RecordId, // Y.Map in live Yjs; each entry is atomic JSON.
 *         { readonly _tag: "required" } | { readonly _tag: "optional" }
 *       >>;
 *       // Shared
 *       readonly props: Props; // Y.Map; scalar entries are atomic JSON, groups are nested Y.Maps.
 *     };
 * ```
 *
 * RecordId is the shared branded record ID; numeric values must be finite. Dates use
 * PlainDateString. Target filters reject violation predicates at every nesting level.
 */
export const Attrs = Schema.Union([
  records.cases.note.mapFields((fields) => ({
    ...fields,
    _tag: fields._tag.pipe(Schema.withDecodingDefault(Effect.succeed("note" as const))),
  })),
  PropAttrs,
  Schema.Struct({
    ...records.cases.owned.fields,
    owned_type: Schema.Literal("enum_option"),
    owned_parent: ManotesApi.RecordId,
  }),
  Schema.Struct({
    ...records.cases.rule.fields,
    rule_storage: ManotesApi.RuleStorage,
    rule_targets: ManotesApi.TargetFilter,
    rule_expects: YSchema.Map({
      schema: Schema.Record(ManotesApi.RecordId, ManotesApi.RuleExpectation),
      key: "propId",
    }),
  }),
  Schema.Struct({
    ...records.cases.preset.fields,
    preset_filter: ManotesApi.Filter,
    preset_default: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    ...records.cases.client.fields,
    client_key: Schema.Uint8ArrayFromBase64,
  }),
]);

export type Attrs = typeof Attrs.Type;

export * as AttrsSchema from "./attrs.schema";
