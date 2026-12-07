import { Data, Effect, Record, Schema } from "effect";
import { RecordSchema } from "./record.schema";
import { PlainDateString } from "./temporal.schema";
import { YSchema } from "./y-schema";

/*
 * Record identities
 *
 * Reuse the shared record ID before defining values that refer to records.
 */
export const RecordId = RecordSchema.Id;

export type RecordId = typeof RecordId.Type;

/*
 * Property values
 *
 * Definitions, assignments and comparisons all use these value cases.
 */
export const PropVal = Schema.TaggedUnion({
  text: { val: Schema.String },
  number: { val: Schema.Finite },
  bool: { val: Schema.Boolean },
  date: { val: PlainDateString },
  enum: { val: RecordId },
  link: { val: RecordId },
});

export type PropVal = typeof PropVal.Type;

export const PropValTag = Schema.Literals(Record.keys(PropVal.cases));

export type PropValTag = PropVal["_tag"];

/*
 * Record categories
 *
 * Shared fields and record tags must exist before filters can compare them.
 */
export const PropValues = YSchema.Map({ schema: Schema.Record(RecordId, PropVal), key: "propId" });

export const PropGroup = YSchema.Map(
  Schema.TaggedStruct("group", {
    props: PropValues,
  }),
);

export type PropGroup = typeof PropGroup.Type;

// Scalar entries use property IDs; groups use rule IDs. Groups contain scalar values only.
export const Props = YSchema.Map({
  schema: Schema.Record(RecordId, Schema.Union([PropVal, PropGroup])),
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
});

export const RecordTag = Schema.Literals(Record.keys(records.cases));

export type RecordTag = typeof RecordTag.Type;

/*
 * Filter expressions
 *
 * Filters depend on IDs, value cases and record tags. Definitions and rules use them below.
 */
const PropTarget = Schema.Tuple([Schema.Literal("prop"), RecordId]);

const RuleTarget = Schema.Tuple([Schema.Literal("rule"), RecordId]);

export const LinkTarget = Schema.Tuple([
  Schema.Literal("link"),
  Schema.Literals(["->", "<-"]),
  RecordId,
]);

export const TargetFilterCmp = Schema.Union([
  Schema.Tuple([Schema.Literal("id"), Schema.Literal("="), RecordId]),
  Schema.Tuple([Schema.Literal("_tag"), Schema.Literal("="), RecordTag]),
  Schema.Tuple([Schema.Literal("prop_type"), Schema.Literal("="), PropValTag]),
  Schema.Tuple([Schema.Literal("owned_type"), Schema.Literal("="), Schema.Literal("enum_option")]),
  Schema.Tuple([Schema.Literal("owned_parent"), Schema.Literal("="), RecordId]),
  Schema.Tuple([Schema.Literal("title"), Schema.Literal("exists"), Schema.Boolean]),
  Schema.Tuple([Schema.Literal("body"), Schema.Literal("contains"), Schema.String]),
  Schema.Tuple([Schema.Literal("date"), Schema.Literal("="), PlainDateString]),
  Schema.Tuple([LinkTarget, Schema.Literal("exists"), Schema.Literal(true)]),
  Schema.Tuple([PropTarget, Schema.Literal("="), PropVal]),
  Schema.Tuple([PropTarget, Schema.Literal("exists"), Schema.Boolean]),
]);

export type TargetFilterCmp = typeof TargetFilterCmp.Type;

// Only general stream filters can depend on validation; target filters cannot.
export const FilterCmp = Schema.Union([
  ...TargetFilterCmp.members,
  Schema.Tuple([PropTarget, Schema.Literal("violation"), Schema.Boolean]),
  Schema.Tuple([RuleTarget, Schema.Literal("violation"), Schema.Literal(true)]),
  Schema.Tuple([
    Schema.Literals(["rules", "props"]),
    Schema.Literal("violation"),
    Schema.Literal(true),
  ]),
]);

export type FilterCmp = typeof FilterCmp.Type;

export type FilterExpr<Cmp = FilterCmp> =
  | { readonly _tag: "and"; readonly val: readonly FilterExpr<Cmp>[] }
  | { readonly _tag: "or"; readonly val: readonly FilterExpr<Cmp>[] }
  | { readonly _tag: "cmp"; readonly val: Cmp };

export const FilterExpr = filterExpr(FilterCmp);

export const TargetFilterExpr = filterExpr(TargetFilterCmp);

export type TargetFilterExpr = typeof TargetFilterExpr.Type;

export const Filter = Schema.Array(FilterExpr);

export type Filter = typeof Filter.Type;

export const makeFilterExpr = Data.taggedEnum<FilterExpr>();

export const makeTargetFilterExpr = Data.taggedEnum<TargetFilterExpr>();

export const TargetFilter = Schema.Array(TargetFilterExpr);

export type TargetFilter = typeof TargetFilter.Type;

function filterExpr<
  const Members extends readonly Schema.ConstraintCodec<unknown, unknown, never, never>[],
>(cmp: Schema.Union<Members>) {
  type Cmp = Schema.Union<Members>;

  const expr: Schema.Codec<
    FilterExpr<Cmp["Type"]>,
    FilterExpr<Cmp["Encoded"]>
  > = Schema.TaggedUnion({
    and: { val: Schema.Array(Schema.suspend(() => expr)) },
    or: { val: Schema.Array(Schema.suspend(() => expr)) },
    cmp: { val: cmp },
  });

  return expr;
}

/*
 * Expectations and property definitions
 *
 * Combine the value cases with filters before composing the complete record union.
 */
export const RuleExpectation = Schema.TaggedUnion({
  required: {},
  optional: {},
});

export type RuleExpectation = typeof RuleExpectation.Type;

export const RuleStorage = Schema.TaggedUnion({
  top: {},
  group: {},
});

export type RuleStorage = typeof RuleStorage.Type;

export const PropAttrs = Schema.Union([
  propAttrs(PropVal.cases.text),
  propAttrs(PropVal.cases.number),
  propAttrs(PropVal.cases.bool),
  propAttrs(PropVal.cases.date),
  propAttrs(PropVal.cases.enum),
  propAttrs(PropVal.cases.link).mapFields((fields) => ({
    ...fields,
    prop_targets: Schema.optionalKey(TargetFilter),
  })),
]).pipe(Schema.toTaggedUnion("prop_type"));

function propAttrs<const Tag extends PropValTag, const Value extends Schema.Constraint>(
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
    owned_parent: RecordId,
  }),
  Schema.Struct({
    ...records.cases.rule.fields,
    rule_storage: RuleStorage,
    rule_targets: TargetFilter,
    rule_expects: YSchema.Map({ schema: Schema.Record(RecordId, RuleExpectation), key: "propId" }),
  }),
  Schema.Struct({
    ...records.cases.preset.fields,
    preset_filter: Filter,
    preset_default: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    ...records.cases.client.fields,
    client_key: Schema.Uint8ArrayFromBase64,
  }),
]);

export type Attrs = typeof Attrs.Type;

export * as AttrsSchema from "./attrs.schema";
