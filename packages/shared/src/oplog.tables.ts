import { Column, Index, PrimaryKey, Query, Table, Type } from "effect-qb";
import { Schema } from "effect";
import * as Sqlite from "effect-qb/sqlite";
import { RecordSchema } from "./record.schema";

export const MAIN_BRANCH = "main";

export const OpTag = Schema.Literals(["event", "merge", "abandon"]);

export type OpTag = typeof OpTag.Type;

export const ops = Table.make("ops", {
  // SQLite allocates a monotonic row ID when omitted.
  localSeq: Column.int().pipe(Column.primaryKey, Sqlite.Column.autoIncrement),
  id: Column.text().pipe(Column.schema(Schema.NonEmptyString), Column.unique),
  commitSeq: Column.int().pipe(Column.nullable, Column.unique),
  branchId: Column.text().pipe(Column.schema(Schema.NonEmptyString)),
  _tag: Column.custom(OpTag, Type.text()),
  recordId: Column.text().pipe(Column.schema(RecordSchema.Id), Column.nullable),
  payload: Column.blob().pipe(Column.nullable),
  createdAt: Column.text().pipe(Column.schema(Schema.DateTimeUtcFromString)),
})
  .pipe(
    Index.make((table) => [table.recordId, table.localSeq]).pipe(
      Index.named("ops_record_id_local_seq_idx"),
    ),
  )
  .pipe(
    Index.make((table) => [table.branchId, table.localSeq]).pipe(
      Index.named("ops_branch_id_local_seq_idx"),
    ),
  );

export type Op = Table.SelectOf<typeof ops>;

export const opParents = Table.make("op_parents", {
  opId: Column.text().pipe(Column.schema(Schema.NonEmptyString)),
  parentId: Column.text().pipe(Column.schema(Schema.NonEmptyString)),
})
  .pipe(PrimaryKey.make((table) => [table.opId, table.parentId]))
  .pipe(Index.make((table) => [table.parentId]).pipe(Index.named("op_parents_parent_idx")));

export type OpParent = Table.SelectOf<typeof opParents>;

export const branchHeads = Table.make("branch_heads", {
  branchId: Column.text().pipe(Column.schema(Schema.NonEmptyString)),
  opId: Column.text().pipe(Column.schema(Schema.NonEmptyString)),
  abandoned: Column.custom(Schema.BooleanFromBit, Type.int()).pipe(
    Column.default(Query.literal(0)),
  ),
}).pipe(PrimaryKey.make((table) => [table.branchId, table.opId]));

export type BranchHead = Table.SelectOf<typeof branchHeads>;

export * as OplogTables from "./oplog.tables";
