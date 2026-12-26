import { Boolean, Schema } from "effect";
import { Fragment, Query, Type } from "effect-qb";
import { Filters } from "../db.filters";
import type { DBPredicates } from "../db.predicates.internal";
import type { RecordSchema } from "../record.schema";
import { OplogTables } from "../oplog.tables";

export type Filter = Filters.Make<
  typeof OplogTables.op,
  "branchId" | "recordId",
  {
    opId: OplogTables.OpId;
    opIds: ReadonlyArray<OplogTables.OpId>;
    recordIds: ReadonlyArray<RecordSchema.Id>;
    tag: OplogTables.OpTag;
    pending: boolean;
    afterLocalSeq: number;
    upToLocalSeq: number;
  }
>;

export function filter(filter: Filters.Optional<Filter>): DBPredicates.Predicate<"op"> {
  const { op } = OplogTables;

  return Query.andAll(
    Filters.whenDefined(filter, {
      opId: (id) => Query.eq(op.id, id),
      opIds: (ids) => inIds(op.id, ids),
      recordIds: (ids) => inIds(op.recordId, ids),
      branchId: (id) => Query.eq(op.branchId, id),
      tag: (tag) => Query.eq(op._tag, tag),
      recordId: (id) => Query.eq(op.recordId, id),
      pending: Boolean.match({
        onTrue: () => Query.isNull(op.commitSeq),
        onFalse: () => Query.isNotNull(op.commitSeq),
      }),
      afterLocalSeq: (seq) => Query.gt(op.localSeq, seq),
      upToLocalSeq: (seq) => Query.lte(op.localSeq, seq),
    }),
  );
}

// Bind a single array so a large merge cannot exceed SQLite's parameter limit.
function inIds(
  column: typeof OplogTables.op.id | typeof OplogTables.op.recordId,
  ids: ReadonlyArray<string>,
): DBPredicates.Predicate<"op"> {
  const json = Query.literal(JSON.stringify(ids));

  return Fragment.expression({
    dbType: Type.boolean(),
    schema: Schema.Boolean,
    nullability: "maybe",
  })`${column} IN (SELECT value FROM json_each(${json}))`;
}

export * as OpFilter from "./op.filter";
