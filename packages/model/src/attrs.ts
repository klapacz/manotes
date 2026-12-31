import { Data, Record, Schema } from "effect";

/*
 * Record identities
 *
 * Links, enum options and property assignments all refer to records by this ID.
 */
export const RecordId = Schema.NonEmptyString.pipe(Schema.brand("RecordId"));

export type RecordId = typeof RecordId.Type;

/*
 * Record categories
 *
 * Filters, list results and stored records share the same set of tags.
 */
export const RecordTag = Schema.Literals([
  "note",
  "file",
  "prop",
  "owned",
  "rule",
  "preset",
  "client",
]);

export type RecordTag = typeof RecordTag.Type;

/*
 * Property values
 *
 * Definitions, assignments and comparisons all use these value cases.
 */
export const PlainDateString = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((value) => {
      if (!isPlainDate(value)) return "Expected a valid ISO date string (YYYY-MM-DD)";
    }),
  ),
);

export const PropValue = Schema.TaggedUnion({
  text: { val: Schema.String },
  number: { val: Schema.Finite },
  bool: { val: Schema.Boolean },
  date: { val: PlainDateString },
  enum: { val: RecordId },
  link: { val: RecordId },
});

export type PropValue = typeof PropValue.Type;

export const PropType = Schema.Literals(Record.keys(PropValue.cases));

export type PropType = PropValue["_tag"];

/*
 * Filter expressions
 *
 * Filters compare IDs, property values and record tags. Link definitions and rules
 * use target filters to select eligible records.
 */
const PropTarget = Schema.Tuple([Schema.Literal("prop"), RecordId]);

const RuleTarget = Schema.Tuple([Schema.Literal("rule"), RecordId]);

export const LinkTarget = Schema.Tuple([
  Schema.Literal("link"),
  Schema.Literals(["->", "<-"]),
  RecordId,
]);

export const NodePattern = Schema.Struct({
  type: Schema.String,
  attrs: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
    ),
  ),
});

export const TargetFilterCmp = Schema.Union([
  Schema.Tuple([Schema.Literal("id"), Schema.Literal("="), RecordId]),
  Schema.Tuple([Schema.Literal("_tag"), Schema.Literal("="), RecordTag]),
  Schema.Tuple([Schema.Literal("prop_type"), Schema.Literal("="), PropType]),
  Schema.Tuple([Schema.Literal("owned_type"), Schema.Literal("="), Schema.Literal("enum_option")]),
  Schema.Tuple([Schema.Literal("owned_parent"), Schema.Literal("="), RecordId]),
  Schema.Tuple([Schema.Literal("title"), Schema.Literal("exists"), Schema.Boolean]),
  Schema.Tuple([Schema.Literal("title"), Schema.Literal("="), Schema.String]),
  Schema.Tuple([Schema.Literal("title"), Schema.Literal("contains"), Schema.String]),
  Schema.Tuple([Schema.Literal("body"), Schema.Literal("contains"), Schema.String]),
  Schema.Tuple([Schema.Literal("body"), Schema.Literal("hasNode"), NodePattern]),
  Schema.Tuple([LinkTarget, Schema.Literal("exists"), Schema.Literal(true)]),
  Schema.Tuple([PropTarget, Schema.Literal("="), PropValue]),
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
  | { readonly _tag: "not"; readonly val: FilterExpr<Cmp> }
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

export function filterExpr<
  const Members extends readonly Schema.ConstraintCodec<unknown, unknown, never, never>[],
>(cmp: Schema.Union<Members>) {
  type Cmp = Schema.Union<Members>;

  const expr: Schema.Codec<
    FilterExpr<Cmp["Type"]>,
    FilterExpr<Cmp["Encoded"]>
  > = Schema.TaggedUnion({
    and: { val: Schema.Array(Schema.suspend(() => expr)) },
    or: { val: Schema.Array(Schema.suspend(() => expr)) },
    not: { val: Schema.suspend(() => expr) },
    cmp: { val: cmp },
  });

  return expr;
}

/*
 * Rule expectations and storage
 *
 * A rule specifies which properties are required or optional and whether their
 * values belong at the top level or in the rule's group.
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

function isPlainDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;

  const date = new Date(value);

  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
