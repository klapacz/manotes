import * as Model from "@manotes/model";
import { Column, Table, Type } from "effect-qb";
import { Schema } from "effect";

export { op, opParent } from "@manotes/shared/oplog.tables";

export const recordings = Table.make("recordings", {
  path: Column.text().pipe(Column.primaryKey),
  recordedAt: Column.text(),
  mimeType: Column.text(),
  durationMs: Column.int().pipe(Column.nullable),
  state: Column.custom(Schema.Literals(["pending", "completed", "error"]), Type.text()),
  recordId: Column.text().pipe(Column.schema(Model.RecordId)),
  intent: Column.text(),
});

export type Recording = Table.SelectOf<typeof recordings>;

export * as OplogTables from "./oplog.tables";
