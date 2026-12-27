import * as Model from "@manotes/model";
import { Column, Index, PrimaryKey, Table, Type } from "effect-qb";
import { Effect, Record, Schema } from "effect";
import { nanoid } from "nanoid";
import * as Sqlite from "effect-qb/sqlite";
import { RecordSchema } from "./record.schema";

export const OpId = Schema.NonEmptyString.pipe(Schema.brand("OpId"));

export type OpId = typeof OpId.Type;

export const BranchId = Schema.NonEmptyString.pipe(Schema.brand("BranchId"));

export type BranchId = typeof BranchId.Type;

const common = {
  localSeq: Schema.Number,
  id: OpId,
  commitSeq: Schema.NullOr(Schema.Number),
  branchId: BranchId,
  createdAt: Schema.DateTimeUtc,
};

export const Op = Schema.TaggedUnion({
  edit: { ...common, recordId: Model.RecordId, payload: Schema.Uint8Array },
  merge: { ...common, recordId: Schema.Null, payload: Schema.Null },
});

export type Op = typeof Op.Type;

export type EditOp = typeof Op.cases.edit.Type;

export type MergeOp = typeof Op.cases.merge.Type;

const defaultNull = Schema.Null.pipe(Schema.withConstructorDefault(Effect.succeed(null)));

const newOp = {
  id: OpId.pipe(Schema.withConstructorDefault(Effect.sync(() => OpId.make(nanoid())))),
  commitSeq: defaultNull,
  branchId: BranchId,
  createdAt: Schema.DateTimeUtc,
};

export const NewEdit = Schema.TaggedStruct("edit", {
  ...newOp,
  recordId: RecordSchema.CreateId,
  payload: Schema.Uint8Array,
});

export type NewEditInput = Omit<Schema.Struct.MakeIn<typeof NewEdit.fields>, "_tag" | "commitSeq">;

export const NewMerge = Schema.TaggedStruct("merge", {
  ...newOp,
  recordId: defaultNull,
  payload: defaultNull,
});

export const OpTag = Schema.Literals(Record.keys(Op.cases));

export type OpTag = typeof OpTag.Type;

export const op = Table.make("op", {
  localSeq: Column.int().pipe(Column.primaryKey, Sqlite.Column.autoIncrement),
  id: Column.text().pipe(Column.schema(OpId), Column.unique),
  commitSeq: Column.int().pipe(Column.nullable, Column.unique),
  branchId: Column.text().pipe(Column.schema(BranchId)),
  _tag: Column.custom(OpTag, Type.text()),
  recordId: Column.text().pipe(Column.schema(Model.RecordId), Column.nullable),
  payload: Column.blob().pipe(Column.nullable),
  createdAt: Column.text().pipe(Column.schema(Schema.DateTimeUtcFromString)),
})
  .pipe(Index.make((t) => [t.recordId, t.localSeq]).pipe(Index.named("op_record_id_local_seq_idx")))
  .pipe(
    Index.make((t) => [t.branchId, t.localSeq]).pipe(Index.named("op_branch_id_local_seq_idx")),
  );

export type OpRow = Table.SelectOf<typeof op>;

const fromRow = Schema.toType(Table.selectSchema(op)).pipe(Schema.decodeTo(Op));

export const decodeOp = Schema.decodeEffect(fromRow);

export const decodeOps = Schema.decodeEffect(Schema.Array(fromRow));

export const opParent = Table.make("op_parent", {
  opId: Column.text().pipe(Column.schema(OpId)),
  parentId: Column.text().pipe(Column.schema(OpId)),
})
  .pipe(PrimaryKey.make((t) => [t.opId, t.parentId]))
  .pipe(
    Table.foreignKey(
      (t) => [t.opId],
      () => [op.id],
    ),
  )
  .pipe(
    Table.foreignKey(
      (t) => [t.parentId],
      () => [op.id],
    ),
  )
  .pipe(Index.make((t) => [t.parentId]).pipe(Index.named("op_parent_parent_id_idx")));

export type OpParent = Table.SelectOf<typeof opParent>;

export * as OplogTables from "./oplog.tables";
