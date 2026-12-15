import { Boolean } from "effect";
import { Query } from "effect-qb";
import { Filters } from "../db.filters";
import type { DBPredicates } from "../db.predicates.internal";
import { OplogTables } from "../oplog.tables";

export type Filter = Filters.Make<
  typeof OplogTables.op,
  "branchId" | "recordId",
  {
    opId: OplogTables.OpId;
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

export * as OpFilter from "./op.filter";
