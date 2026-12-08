import { Column, Index, Table } from "effect-qb";
import { Schema } from "effect";
import * as Sqlite from "effect-qb/sqlite";
import { RecordSchema } from "./record.schema";

export const events = Table.make("events", {
  // SQLite allocates a monotonic row ID when omitted.
  localSeq: Column.int().pipe(Column.primaryKey, Sqlite.Column.autoIncrement),
  recordId: Column.text().pipe(Column.schema(RecordSchema.Id)),
  payload: Column.blob(),
  createdAt: Column.text().pipe(Column.schema(Schema.DateTimeUtcFromString)),
  id: Column.text().pipe(Column.schema(Schema.NonEmptyString), Column.unique),
  commitSeq: Column.int().pipe(Column.nullable, Column.unique),
}).pipe(
  Index.make((table) => [table.recordId, table.localSeq]).pipe(
    Index.named("events_record_id_local_seq_idx"),
  ),
);

export type Event = Table.SelectOf<typeof events>;

export * as OplogTables from "./oplog.tables";
